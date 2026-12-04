"""Tests for Alembic migration correctness."""

import importlib.util
import logging
import re
import threading
from pathlib import Path
from typing import TYPE_CHECKING

import pytest
from alembic import command
from psycopg.errors import InsufficientPrivilege
from sqlalchemy import inspect, select, text
from sqlalchemy.dialects import postgresql
from sqlalchemy.exc import DBAPIError, ProgrammingError
from sqlalchemy.schema import CreateIndex

from app.api.common.crud.filtering import apply_filter
from app.api.common.models.base import Base
from app.api.data_collection.filters import ProductFilter
from app.api.data_collection.models.product import Product
from app.core.model_registry import load_models

if TYPE_CHECKING:
    from alembic.config import Config

    from tests.fixtures.migrations import MigrationHelper

logger = logging.getLogger(__name__)

# All tables expected to exist after upgrade head.
# Table names are the lowercase class names defined on each model.
EXPECTED_TABLES = {
    # Auth
    "user",
    "oauthaccount",
    # Reference data
    "taxonomy",
    "category",
    "material",
    "producttype",
    "categorymateriallink",
    "categoryproducttypelink",
    # Data collection
    "product",
    "materialproductlink",
    "product_revision",
    # File storage
    "file",
    "image",
    "video",
}


@pytest.mark.migration
def test_all_expected_tables_exist(migration_helper: MigrationHelper) -> None:
    """Every domain table must be present after upgrade head.

    This catches migrations that were written but never applied, or table
    renames that were not reflected in a new migration.
    """
    for table in EXPECTED_TABLES:
        assert migration_helper.table_exists(table), f"Expected table '{table}' not found in schema"


@pytest.mark.migration
def test_user_table_has_required_columns(migration_helper: MigrationHelper) -> None:
    """Core user columns must be present; guards against accidental column drops."""
    columns = set(migration_helper.get_table_columns("user"))
    required = {
        "id",
        "email",
        "email_canonical",
        "hashed_password",
        "is_active",
        "is_superuser",
        "created_at",
        "updated_at",
        "profile_stats",
        "profile_stats_computed_at",
        "upload_file_count",
        "upload_total_bytes",
        "role",
    }
    missing = required - columns
    assert not missing, f"user table is missing columns: {missing}"
    assert "last_login_ip" not in columns


@pytest.mark.migration
def test_user_table_has_upload_quota_constraints(migration_helper: MigrationHelper) -> None:
    """Upload quota ledger counters must not be allowed to go negative."""
    constraints = migration_helper.get_table_constraints("user")
    check_names = {constraint["name"] for constraint in constraints["checks"]}
    assert "ck_user_upload_file_count_non_negative" in check_names
    assert "ck_user_upload_total_bytes_non_negative" in check_names


@pytest.mark.migration
def test_media_tables_have_upload_size_constraints(migration_helper: MigrationHelper) -> None:
    """Persisted upload sizes must not be allowed to go negative."""
    file_constraints = migration_helper.get_table_constraints("file")
    image_constraints = migration_helper.get_table_constraints("image")
    file_check_names = {constraint["name"] for constraint in file_constraints["checks"]}
    image_check_names = {constraint["name"] for constraint in image_constraints["checks"]}
    assert "ck_file_upload_size_bytes_non_negative" in file_check_names
    assert "ck_image_upload_size_bytes_non_negative" in image_check_names


@pytest.mark.migration
def test_product_role_invariants_check_requires_positive_amount(migration_helper: MigrationHelper) -> None:
    """A component's amount_in_parent must be present and strictly positive."""
    constraints = migration_helper.get_table_constraints("product")
    check = next(c for c in constraints["checks"] if c["name"] == "product_role_invariants")
    assert "amount_in_parent > 0" in check["sqltext"]


@pytest.mark.migration
def test_materialproductlink_quantity_check(migration_helper: MigrationHelper) -> None:
    """Material quantities linked to a product must be strictly positive."""
    constraints = migration_helper.get_table_constraints("materialproductlink")
    check_names = {constraint["name"] for constraint in constraints["checks"]}
    assert "ck_materialproductlink_quantity_positive" in check_names


@pytest.mark.migration
def test_materialproductlink_redundant_material_id_index_dropped(migration_helper: MigrationHelper) -> None:
    """The PK's leading column already covers material_id; the extra index is dropped."""
    with migration_helper.sync_engine.connect() as connection:
        indexes = inspect(connection).get_indexes("materialproductlink")
    index_names = {index["name"] for index in indexes}
    assert "ix_materialproductlink_material_id" not in index_names


@pytest.mark.migration
def test_oauthaccount_foreign_key_to_user(migration_helper: MigrationHelper) -> None:
    """Oauthaccount must have a FK back to the user table."""
    constraints = migration_helper.get_table_constraints("oauthaccount")
    fk_tables = {fk["referred_table"] for fk in constraints["fk"]}
    assert "user" in fk_tables, "oauthaccount is missing its FK to the user table"


@pytest.mark.migration
def test_category_foreign_key_to_taxonomy(migration_helper: MigrationHelper) -> None:
    """Category must have a FK back to the taxonomy table."""
    constraints = migration_helper.get_table_constraints("category")
    fk_tables = {fk["referred_table"] for fk in constraints["fk"]}
    assert "taxonomy" in fk_tables, "category is missing its FK to the taxonomy table"


@pytest.mark.migration
def test_alembic_version_at_head(migration_helper: MigrationHelper) -> None:
    """alembic_version table must exist and hold a revision (i.e. head was reached)."""
    revision = migration_helper.current_revision()
    assert revision is not None, "No revision recorded; migrations may not have run"


@pytest.mark.migration
def test_migrations_downgrade_upgrade(relab_alembic_config: Config, migration_helper: MigrationHelper) -> None:
    """Downgrading one step then upgrading must round-trip back to head.

    Asserts by revision rather than a specific column so it stays valid as new
    migrations are added on top of the previous head.
    """
    head = migration_helper.current_revision()

    command.downgrade(relab_alembic_config, "-1")
    assert migration_helper.current_revision() != head, "downgrade did not move off head"

    command.upgrade(relab_alembic_config, "+1")
    assert migration_helper.current_revision() == head, "upgrade did not restore head"


@pytest.mark.migration
def test_downgrade_refuses_to_drop_recorded_edit_history(
    relab_alembic_config: Config, migration_helper: MigrationHelper
) -> None:
    """With revisions recorded, stepping below the history table raises and keeps them."""
    head = migration_helper.current_revision()
    migration_helper.execute_sql(
        'INSERT INTO "user" (id, email, email_canonical, hashed_password, is_active, is_superuser, is_verified,'
        " mfa_enabled) VALUES ('00000000-0000-4000-8000-0000000b0001', 'history@example.com',"
        " 'history@example.com', 'x', true, false, true, false)"
    )
    migration_helper.execute_sql(
        "WITH p AS (INSERT INTO product (name, owner_id) VALUES ('history-kettle',"
        " '00000000-0000-4000-8000-0000000b0001') RETURNING id)"
        " INSERT INTO product_revision (product_id, version, changed_fields, snapshot)"
        " SELECT id, 2, '[\"name\"]', '{}' FROM p"
    )
    try:
        with pytest.raises(DBAPIError, match="edit history"):
            command.downgrade(relab_alembic_config, "d8b3a6f0e1c5")
        assert migration_helper.table_exists("product_revision")
    finally:
        migration_helper.execute_sql("DELETE FROM product WHERE name = 'history-kettle'")
        migration_helper.execute_sql("DELETE FROM \"user\" WHERE email = 'history@example.com'")
        command.upgrade(relab_alembic_config, "head")

    assert migration_helper.current_revision() == head


@pytest.mark.migration
def test_offline_downgrade_sql_keeps_the_edit_history_guard(
    relab_alembic_config: Config, capsys: pytest.CaptureFixture[str]
) -> None:
    """A downgrade rendered as SQL cannot count rows up front, so the script carries the check."""
    command.downgrade(relab_alembic_config, "d7fb0e59e51f:d8b3a6f0e1c5", sql=True)

    script = capsys.readouterr().out
    assert script.index("RAISE EXCEPTION") < script.index("DROP TABLE product_revision")


@pytest.mark.migration
def test_cpv_divisions_are_lifted_to_the_top_level(
    relab_alembic_config: Config, migration_helper: MigrationHelper
) -> None:
    """Divisions 31 sat under 30 in CPV; only that taxonomy's division-under-division links clear."""
    command.downgrade(relab_alembic_config, "d7fb0e59e51f")
    names = ("Common Procurement Vocabulary (CPV)", "nested-on-purpose")
    try:
        for name in names:
            migration_helper.execute_sql(
                f"WITH t AS (INSERT INTO taxonomy (name, domains) VALUES ('{name}', '{{PRODUCTS}}') RETURNING id),"  # noqa: S608
                " d30 AS (INSERT INTO category (name, external_id, taxonomy_id) SELECT 'd30', '30000000', id FROM t"
                " RETURNING id, taxonomy_id),"
                " d31 AS (INSERT INTO category (name, external_id, taxonomy_id, supercategory_id)"
                " SELECT 'd31', '31000000', taxonomy_id, id FROM d30 RETURNING id),"
                " g30 AS (INSERT INTO category (name, external_id, taxonomy_id, supercategory_id)"
                " SELECT 'g30', '30100000', taxonomy_id, id FROM d30 RETURNING id)"
                " INSERT INTO category (name, external_id, taxonomy_id, supercategory_id)"
                " SELECT 'g31', '31100000', d30.taxonomy_id, d31.id FROM d30, d31"
            )
        command.upgrade(relab_alembic_config, "6e2b9d4a1c83")

        def parents(name: str) -> dict[str, str | None]:
            return dict(
                migration_helper.execute_sql(
                    "SELECT c.external_id, p.external_id FROM category c"  # noqa: S608
                    " LEFT JOIN category p ON p.id = c.supercategory_id"
                    f" JOIN taxonomy t ON t.id = c.taxonomy_id WHERE t.name = '{name}'"
                )
            )

        assert parents(names[0]) == {
            "30000000": None,
            "31000000": None,
            "30100000": "30000000",
            "31100000": "31000000",
        }
        # Another taxonomy may nest codes of the same shape; the migration leaves it alone.
        assert parents(names[1])["31000000"] == "30000000"
    finally:
        for name in names:
            migration_helper.execute_sql(
                f"DELETE FROM category WHERE taxonomy_id IN (SELECT id FROM taxonomy WHERE name = '{name}')"  # noqa: S608
            )
            migration_helper.execute_sql(f"DELETE FROM taxonomy WHERE name = '{name}'")  # noqa: S608
        command.upgrade(relab_alembic_config, "head")


def _index_is_valid(migration_helper: MigrationHelper, name: str) -> bool | None:
    # name is always an index-name literal from this module.
    rows = migration_helper.execute_sql(f"SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('{name}')")  # noqa: S608
    return rows[0][0] if rows else None


def _pending_thumbnail_index_is_valid(migration_helper: MigrationHelper) -> bool | None:
    return _index_is_valid(migration_helper, "ix_image_thumbnails_pending")


@pytest.mark.migration
def test_thumbnail_stamp_and_index_each_live_in_a_revision_of_their_own(
    relab_alembic_config: Config, migration_helper: MigrationHelper
) -> None:
    """The concurrent index must not share a revision with the column it indexes.

    ``autocommit_block()`` commits whatever the revision did before it, so a column added
    or dropped in the same function is committed while the revision is still unstamped: a
    concurrent build or drop that loses its race for the lock then leaves the column
    change applied and the revision not recorded, and every later run dies repeating it.
    Stepping down one revision at a time pins the split in both directions, and the round
    trip back to head covers every revision involved.
    """
    assert not migration_helper.column_exists("image", "thumbnails_generated_at")
    assert _pending_thumbnail_index_is_valid(migration_helper) is None

    try:
        command.downgrade(relab_alembic_config, "5bdd691b0cca")
        assert migration_helper.column_exists("image", "thumbnails_generated_at")
        assert _pending_thumbnail_index_is_valid(migration_helper) is None

        command.downgrade(relab_alembic_config, "e2a7c4d1b930")
        # An INVALID index is never used by the planner while every write maintains it.
        assert _pending_thumbnail_index_is_valid(migration_helper) is True

        command.downgrade(relab_alembic_config, "b3f1c07d5e94")
        assert _pending_thumbnail_index_is_valid(migration_helper) is None, (
            "the index revision must own the index, and nothing else"
        )
        assert migration_helper.column_exists("image", "thumbnails_generated_at")

        command.downgrade(relab_alembic_config, "4a672549f270")
        assert not migration_helper.column_exists("image", "thumbnails_generated_at")
    finally:
        command.upgrade(relab_alembic_config, "head")

    assert not migration_helper.column_exists("image", "thumbnails_generated_at")
    assert _pending_thumbnail_index_is_valid(migration_helper) is None


@pytest.mark.migration
def test_pending_thumbnail_index_survives_a_lost_revision_stamp(
    relab_alembic_config: Config, migration_helper: MigrationHelper
) -> None:
    """A built index with the revision unstamped must re-run, not fail forever.

    ``CREATE INDEX CONCURRENTLY`` commits inside ``autocommit_block()``, before the
    revision is stamped. A process that dies in that window leaves the index VALID and
    the revision unrecorded: the migrator then fails with ``relation ... already exists``
    on every re-run, leaving the stack on the older schema. ``stamp`` reproduces exactly
    that state -- the index is left alone, only the version moves.

    The INVALID case must keep raising, so this asserts adoption only for a valid index.
    """
    try:
        command.downgrade(relab_alembic_config, "e2a7c4d1b930")
        assert _pending_thumbnail_index_is_valid(migration_helper) is True, "precondition: a valid index"

        command.stamp(relab_alembic_config, "b3f1c07d5e94")
        command.upgrade(relab_alembic_config, "e2a7c4d1b930")

        assert migration_helper.current_revision() == "e2a7c4d1b930", (
            "the revision must stamp over an index it had already built"
        )
        assert _pending_thumbnail_index_is_valid(migration_helper) is True, "the adopted index must be left intact"
    finally:
        command.upgrade(relab_alembic_config, "head")


@pytest.mark.migration
def test_recommended_rank_index_survives_a_lost_revision_stamp(
    relab_alembic_config: Config, migration_helper: MigrationHelper
) -> None:
    """The concurrent recommended_rank index re-runs over a build whose stamp was lost."""
    try:
        assert _index_is_valid(migration_helper, "ix_product_recommended_rank") is True, "precondition"
        command.stamp(relab_alembic_config, "c4f1e8a2b7d3")
        command.upgrade(relab_alembic_config, "d8b3a6f0e1c5")

        assert migration_helper.current_revision() == "d8b3a6f0e1c5"
        assert _index_is_valid(migration_helper, "ix_product_recommended_rank") is True
    finally:
        # Only the stamp moved down; the schema above it is still at head.
        command.stamp(relab_alembic_config, "head")


@pytest.mark.migration
def test_recommended_rank_index_rebuilds_over_a_failed_build(
    relab_alembic_config: Config, migration_helper: MigrationHelper
) -> None:
    """A build that failed (lock_timeout) leaves an INVALID index; the re-run replaces it."""
    try:
        command.stamp(relab_alembic_config, "c4f1e8a2b7d3")
        # Marks the index the way a failed CREATE INDEX CONCURRENTLY leaves it.
        with migration_helper.sync_engine.begin() as connection:
            connection.execute(
                text(
                    "UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'ix_product_recommended_rank'::regclass"
                )
            )
        assert _index_is_valid(migration_helper, "ix_product_recommended_rank") is False, "precondition"

        command.upgrade(relab_alembic_config, "d8b3a6f0e1c5")

        assert _index_is_valid(migration_helper, "ix_product_recommended_rank") is True
    finally:
        # Only the stamp moved down; the schema above it is still at head.
        command.stamp(relab_alembic_config, "head")


@pytest.mark.migration
def test_downgrade_lands_on_the_lengths_the_previous_revision_declares(
    relab_alembic_config: Config, migration_helper: MigrationHelper
) -> None:
    """A downgrade must restore column *types*, not just drop what it added.

    The round-trip test above compares head to head, so it passes even when downgrade()
    widens a column it should have restored. That leaves the database on a schema a fresh
    build never produces, and the next upgrade then fails on data written in between.
    """
    # Named explicitly, not "-1": this pins one revision's downgrade, and a revision
    # added on top would otherwise silently retarget the assertion.
    try:
        command.downgrade(relab_alembic_config, "a9c2e4f60b18")
        lengths = migration_helper.text_column_lengths()
        # a9c2e4f60b18 declares these; 4a672549f270 narrows/widens them on the way up.
        assert lengths[("video", "title")] == 100
        assert lengths[("user", "username")] is None
    finally:
        command.upgrade(relab_alembic_config, "head")

    assert migration_helper.text_column_lengths()[("video", "title")] == 200


@pytest.mark.migration
def test_alembic_autogenerate_is_clean(relab_alembic_config: Config) -> None:
    """Alembic autogenerate should detect no pending schema changes after head.

    This is the test-suite equivalent of `alembic check`: if ORM metadata has
    drifted from the migration history, this assertion fails.
    """
    command.check(relab_alembic_config)


@pytest.mark.migration
def test_partial_index_predicates_match_the_models(migration_helper: MigrationHelper) -> None:
    """Every partial index's predicate must match the one the models declare.

    ``alembic check`` compares an index's columns but not its ``postgresql_where``,
    so editing a predicate without writing a migration passes the autogenerate test
    while production keeps indexing a different subset of rows. Postgres normalizes
    a predicate when it stores it, so the model's version is compared after the same
    round trip rather than as a string.
    """
    load_models()
    partial_indexes = [
        index
        for table in Base.metadata.tables.values()
        for index in table.indexes
        if index.dialect_options["postgresql"].get("where") is not None
    ]
    assert partial_indexes, "found no partial indexes; this test is discovering nothing"

    probes = {}
    for index in partial_indexes:
        assert index.name is not None, "index must be named to build its probe copy"
        ddl = str(CreateIndex(index).compile(dialect=postgresql.dialect())).strip()
        probes[index.name] = f"{index.name}_predicate_probe"
        migration_helper.execute_sql(ddl.replace(index.name, probes[index.name], 1))

    try:
        predicates = dict(
            migration_helper.execute_sql(
                "SELECT c.relname, pg_get_expr(i.indpred, i.indrelid) "
                "FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid "
                "WHERE i.indpred IS NOT NULL"
            )
        )
    finally:
        for probe in probes.values():
            migration_helper.execute_sql(f"DROP INDEX {probe}")

    for name, probe in probes.items():
        assert predicates[name] == predicates[probe], (
            f"{name} predicate drifted: database has {predicates[name]}, models declare {predicates[probe]}"
        )


@pytest.mark.migration
def test_high_churn_tables_declare_autovacuum_reloptions(migration_helper: MigrationHelper) -> None:
    """The models own the reloptions the database has, so a flatten cannot lose them."""
    load_models()
    rows = dict(
        migration_helper.execute_sql(
            "SELECT relname, reloptions::text FROM pg_class WHERE relname IN ('product', 'image', 'file')"
        )
    )
    for table in ("product", "image", "file"):
        declared = Base.metadata.tables[table].dialect_options["postgresql"]["with"]
        assert declared, f"{table} declares no reloptions"
        for key, value in declared.items():
            assert f"{key}={value}" in (rows[table] or ""), (table, key, rows[table])


@pytest.mark.migration
def test_text_length_and_extension_placement(migration_helper: MigrationHelper) -> None:
    """Revision 4a672549f270 moved pg_trgm, renamed the legacy constraint, and bounded two columns."""
    schemas = dict(
        migration_helper.execute_sql(
            "SELECT e.extname, n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace"
        )
    )
    assert schemas["pg_trgm"] == "extensions"

    constraints = {
        name
        for (name,) in migration_helper.execute_sql(
            "SELECT conname FROM pg_constraint WHERE conrelid = 'user'::regclass"
        )
    }
    assert "user_profile_stats_not_null" in constraints
    assert "user_stats_cache_not_null" not in constraints

    lengths = dict(
        migration_helper.execute_sql(
            "SELECT table_name || '.' || column_name, character_maximum_length "
            "FROM information_schema.columns "
            "WHERE (table_name, column_name) IN (('video', 'title'), ('user', 'username'))"
        )
    )
    assert lengths["video.title"] == 200
    assert lengths["user.username"] == 50


@pytest.mark.migration
def test_trigram_indexes_are_search_only_and_schema_qualified(migration_helper: MigrationHelper) -> None:
    """The seven search trigram indexes moved schema; the four admin-list ones are gone."""
    definitions = dict(
        migration_helper.execute_sql("SELECT indexname, indexdef FROM pg_indexes WHERE indexname LIKE '%_trgm_idx'")
    )
    expected = {
        "category_name_trgm_idx",
        "material_name_trgm_idx",
        "producttype_name_trgm_idx",
        "producttype_description_trgm_idx",
        "product_name_trgm_idx",
        "product_brand_trgm_idx",
        "product_model_trgm_idx",
    }
    assert set(definitions) == expected
    for name, definition in definitions.items():
        assert "extensions.gin_trgm_ops" in definition, (name, definition)


@pytest.mark.migration
def test_dropping_pg_trgm_unowned_raises_what_the_revision_translates(migration_helper: MigrationHelper) -> None:
    """A non-owner's DROP EXTENSION must raise the error `_move_pg_trgm` turns into advice.

    The revision no longer predicts ownership from `pg_has_role`, which passes on mere
    role membership and let a migrator reach a DDL Postgres then refused. It attempts the
    drop and translates the refusal, so what this pins is the refusal's shape: if psycopg
    ever stopped raising InsufficientPrivilege here, the revision would re-raise a bare
    ProgrammingError instead of naming the superuser statement an operator has to run.

    The suite runs as the superuser, which owns everything; a throwaway role stands in for
    a migrator on a host provisioned before that role existed.
    """
    versions = Path(__file__).resolve().parents[3] / "alembic" / "versions"
    spec = importlib.util.spec_from_file_location(
        "revision_4a672549f270", versions / "4a672549f270_tighten_text_lengths_and_move_pg_trgm.py"
    )
    assert spec is not None
    assert spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    migration_helper.execute_sql("CREATE ROLE trgm_probe")
    try:
        with migration_helper.sync_engine.connect() as connection:
            assert module.pg_trgm_schema(connection) == "extensions"
            connection.execute(text("SET ROLE trgm_probe"))
            try:
                # The refused statement changes nothing, so the extension outlives the
                # probe even on this autocommit connection.
                with pytest.raises(ProgrammingError) as excinfo:
                    connection.execute(text("DROP EXTENSION pg_trgm"))
                assert isinstance(excinfo.value.orig, InsufficientPrivilege)
            finally:
                connection.execute(text("RESET ROLE"))  # the autocommit engine pools this connection
            assert module.pg_trgm_schema(connection) == "extensions"
    finally:
        migration_helper.execute_sql("DROP ROLE trgm_probe")

    # The instruction names the schema the move is heading for, not a hardcoded one:
    # the downgrade direction moves pg_trgm back to `public`.
    assert "ALTER EXTENSION pg_trgm SET SCHEMA extensions" in module.SUPERUSER_INSTRUCTION.format(schema="extensions")
    assert "ALTER EXTENSION pg_trgm SET SCHEMA public" in module.SUPERUSER_INSTRUCTION.format(schema="public")


# Longer than the 5s `lock_timeout` env.py sets once it holds the lock: a migrator that
# aborts instead of queueing gives up at 5s, so a shorter wait here would not tell the
# two apart.
_LOCK_WAIT_SECONDS = 8


@pytest.mark.migration
def test_a_second_migrator_queues_behind_the_advisory_lock(
    relab_alembic_config: Config, migration_helper: MigrationHelper
) -> None:
    """A migrator started while another holds the lock must wait, not fail.

    ``lock_timeout`` applies to ``pg_advisory_lock`` as well as to table locks, so
    setting it before taking the lock made a queued deploy an aborted one: a container
    started while a migration was already running died instead of running after it.

    Nothing else in the suite runs two migrators at once, so without this the lock could
    be removed and every other migration test would still pass.
    """
    # Read out of env.py rather than repeated here: a drift would make this take a
    # different lock, finish immediately, and pass silently.
    env_source = (Path(__file__).resolve().parents[3] / "alembic" / "env.py").read_text()
    match = re.search(r"^_MIGRATION_LOCK_ID = ([\d_]+)$", env_source, re.MULTILINE)
    assert match is not None, "env.py no longer defines _MIGRATION_LOCK_ID"
    lock_id = int(match.group(1).replace("_", ""))

    finished = threading.Event()
    failures: list[BaseException] = []

    def upgrade() -> None:
        try:
            # The database is already at head, so this applies no revision; what it
            # exercises is env.py's connection setup, which takes the lock first.
            command.upgrade(relab_alembic_config, "head")
        except Exception as exc:  # noqa: BLE001 # reported on the main thread
            failures.append(exc)
        finally:
            finished.set()

    with migration_helper.sync_engine.connect() as holder:
        holder.execute(text("SELECT pg_advisory_lock(:lock_id)"), {"lock_id": lock_id})
        queued = threading.Thread(target=upgrade, name="queued-migrator", daemon=True)
        queued.start()
        try:
            assert not finished.wait(_LOCK_WAIT_SECONDS), "the queued migrator did not wait for the lock"
        finally:
            holder.execute(text("SELECT pg_advisory_unlock(:lock_id)"), {"lock_id": lock_id})

    assert finished.wait(60), "the queued migrator did not run once the lock was released"
    queued.join(timeout=60)
    assert not failures, failures
    assert migration_helper.current_revision() is not None


@pytest.mark.migration
def test_legacy_usernames_are_lowercased_unless_taken(
    relab_alembic_config: Config, migration_helper: MigrationHelper
) -> None:
    """Every username lookup lowercases its input, so a mixed-case stored name is unreachable.

    A name whose lowercase form another account holds stays as is instead of failing the
    unique index and blocking the deploy.
    """
    try:
        command.downgrade(relab_alembic_config, "d7a3f9c1e2b4")
        migration_helper.execute_sql(
            'INSERT INTO "user" (id, email, email_canonical, hashed_password, is_active, is_superuser,'
            " is_verified, mfa_enabled, username)"
            " SELECT gen_random_uuid(), name || '@example.com', name || '@example.com', 'x', true, false, true,"
            " false, name FROM unnest(ARRAY['Legacy_Mixed', 'Taken_Name', 'taken_name']) AS name"
        )
        command.upgrade(relab_alembic_config, "f1b8d2a6c3e9")

        rows = migration_helper.execute_sql(
            "SELECT username FROM \"user\" WHERE email LIKE '%@example.com' AND lower(username) IN "
            "('legacy_mixed', 'taken_name')"
        )
        assert sorted(row[0] for row in rows) == ["Taken_Name", "legacy_mixed", "taken_name"]
    finally:
        migration_helper.execute_sql("DELETE FROM \"user\" WHERE lower(username) IN ('legacy_mixed', 'taken_name')")
        command.upgrade(relab_alembic_config, "head")


_OLD_ANONYMOUS_EMAIL = "anonymous@system.relab.internal"
_NEW_ANONYMOUS_EMAIL = "anonymous@system.r9lab.internal"
_OLD_ANONYMOUS_ID = "00000000-0000-4000-8000-00000000a001"


@pytest.mark.migration
def test_anonymous_account_rename_merges_a_duplicate_row_and_reverts(
    relab_alembic_config: Config, migration_helper: MigrationHelper
) -> None:
    """With both system rows present, one row survives under the new address and owns every product.

    Code that knows the new address may create its row before the migration runs; the
    unique email indexes would otherwise fail the deploy. Downgrade restores the old address.
    """
    anonymous_rows = (
        'SELECT id::text, email, email_canonical, upload_file_count, upload_total_bytes FROM "user"'
        " WHERE id IN ('00000000-0000-4000-8000-00000000a001', '00000000-0000-4000-8000-00000000a002')"
    )
    try:
        command.downgrade(relab_alembic_config, "f1b8d2a6c3e9")
        migration_helper.execute_sql(
            'INSERT INTO "user" (id, email, email_canonical, hashed_password, is_active, is_superuser,'
            " is_verified, mfa_enabled, upload_file_count, upload_total_bytes) VALUES"
            " ('00000000-0000-4000-8000-00000000a001',"
            " 'anonymous@system.relab.internal', 'anonymous@system.relab.internal',"
            " 'x', false, false, false, false, 1, 100),"
            " ('00000000-0000-4000-8000-00000000a002',"
            " 'anonymous@system.r9lab.internal', 'anonymous@system.r9lab.internal',"
            " 'x', false, false, false, false, 2, 200)"
        )
        migration_helper.execute_sql(
            "INSERT INTO product (name, owner_id) VALUES"
            " ('anon-old-owned', '00000000-0000-4000-8000-00000000a001'),"
            " ('anon-new-owned', '00000000-0000-4000-8000-00000000a002')"
        )

        command.upgrade(relab_alembic_config, "0b5e7c3a9d21")

        rows = [tuple(row) for row in migration_helper.execute_sql(anonymous_rows)]
        assert rows == [(_OLD_ANONYMOUS_ID, _NEW_ANONYMOUS_EMAIL, _NEW_ANONYMOUS_EMAIL, 3, 300)]
        owners = migration_helper.execute_sql(
            "SELECT DISTINCT owner_id::text FROM product WHERE name IN ('anon-old-owned', 'anon-new-owned')"
        )
        assert [row[0] for row in owners] == [_OLD_ANONYMOUS_ID]

        command.downgrade(relab_alembic_config, "f1b8d2a6c3e9")

        rows = [tuple(row) for row in migration_helper.execute_sql(anonymous_rows)]
        assert rows == [(_OLD_ANONYMOUS_ID, _OLD_ANONYMOUS_EMAIL, _OLD_ANONYMOUS_EMAIL, 3, 300)]
    finally:
        migration_helper.execute_sql("DELETE FROM product WHERE name IN ('anon-old-owned', 'anon-new-owned')")
        migration_helper.execute_sql(
            'DELETE FROM "user" WHERE id IN'
            " ('00000000-0000-4000-8000-00000000a001', '00000000-0000-4000-8000-00000000a002')"
        )
        command.upgrade(relab_alembic_config, "head")


@pytest.mark.migration
def test_anonymous_account_rename_renames_a_lone_old_row_and_reverts(
    relab_alembic_config: Config, migration_helper: MigrationHelper
) -> None:
    """The usual deploy: only the old row exists, so it is renamed in place and downgrade renames it back."""
    anonymous_row = (
        "SELECT id::text, email, email_canonical FROM \"user\" WHERE id = '00000000-0000-4000-8000-00000000a001'"
    )
    try:
        command.downgrade(relab_alembic_config, "f1b8d2a6c3e9")
        migration_helper.execute_sql(
            'INSERT INTO "user" (id, email, email_canonical, hashed_password, is_active, is_superuser,'
            " is_verified, mfa_enabled, upload_file_count, upload_total_bytes) VALUES"
            " ('00000000-0000-4000-8000-00000000a001',"
            " 'anonymous@system.relab.internal', 'anonymous@system.relab.internal',"
            " 'x', false, false, false, false, 0, 0)"
        )

        command.upgrade(relab_alembic_config, "0b5e7c3a9d21")

        rows = [tuple(row) for row in migration_helper.execute_sql(anonymous_row)]
        assert rows == [(_OLD_ANONYMOUS_ID, _NEW_ANONYMOUS_EMAIL, _NEW_ANONYMOUS_EMAIL)]

        command.downgrade(relab_alembic_config, "f1b8d2a6c3e9")

        rows = [tuple(row) for row in migration_helper.execute_sql(anonymous_row)]
        assert rows == [(_OLD_ANONYMOUS_ID, _OLD_ANONYMOUS_EMAIL, _OLD_ANONYMOUS_EMAIL)]
    finally:
        migration_helper.execute_sql("DELETE FROM \"user\" WHERE id = '00000000-0000-4000-8000-00000000a001'")
        command.upgrade(relab_alembic_config, "head")


@pytest.mark.migration
def test_product_lookup_keys_can_use_the_index_with_full_text_search(migration_helper: MigrationHelper) -> None:
    """The indexed exact lookup must not force a scan of all products in the OR."""
    statement = apply_filter(select(Product), ProductFilter().with_search("northstar vx430"))
    with migration_helper.sync_engine.connect() as connection:
        sql = statement.with_only_columns(Product.id).order_by(None).compile(dialect=connection.dialect)
        connection.exec_driver_sql("SET enable_seqscan = off")
        try:
            plan = connection.exec_driver_sql(f"EXPLAIN {sql}", dict(sql.params)).scalars().all()
        finally:
            connection.exec_driver_sql("RESET enable_seqscan")
    assert any("Bitmap Index Scan on product_lookup_keys_idx" in line for line in plan)
    assert any("Bitmap Index Scan on product_search_vector_idx" in line for line in plan)


@pytest.mark.migration
def test_product_lookup_index_recovers_after_a_concurrent_writer(
    relab_alembic_config: Config, migration_helper: MigrationHelper
) -> None:
    """A concurrent build may time out waiting for an existing writer and must be retryable."""
    try:
        command.downgrade(relab_alembic_config, "6e2b9d4a1c83")
        with (
            migration_helper.sync_engine.connect().execution_options(isolation_level="READ COMMITTED") as writer,
            writer.begin(),
        ):
            writer.exec_driver_sql("LOCK TABLE public.product IN ROW EXCLUSIVE MODE")
            with pytest.raises(DBAPIError, match="lock timeout"):
                command.upgrade(relab_alembic_config, "head")

        assert _index_is_valid(migration_helper, "public.product_lookup_keys_idx") is False
        assert migration_helper.current_revision() == "f02c6fbe82cb"

        command.upgrade(relab_alembic_config, "head")
        assert _index_is_valid(migration_helper, "public.product_lookup_keys_idx") is True
    finally:
        command.upgrade(relab_alembic_config, "head")


@pytest.mark.migration
def test_product_lookup_index_adopts_a_finished_build_without_its_stamp(
    relab_alembic_config: Config, migration_helper: MigrationHelper
) -> None:
    """A successful concurrent index build commits before the revision stamp."""
    try:
        command.downgrade(relab_alembic_config, "e76fa9b901dc")
        assert _index_is_valid(migration_helper, "public.product_lookup_keys_idx") is True
        command.stamp(relab_alembic_config, "f02c6fbe82cb")

        command.upgrade(relab_alembic_config, "e76fa9b901dc")
        assert migration_helper.current_revision() == "e76fa9b901dc"
        assert _index_is_valid(migration_helper, "public.product_lookup_keys_idx") is True
    finally:
        command.upgrade(relab_alembic_config, "head")


@pytest.mark.migration
def test_weight_confirmed_round_trips_and_existing_rows_read_false(
    relab_alembic_config: Config, migration_helper: MigrationHelper
) -> None:
    """The flag drops on downgrade without touching weights, and comes back false for rows written before it."""
    command.downgrade(relab_alembic_config, "e76fa9b901dc")
    migration_helper.execute_sql(
        'INSERT INTO "user" (id, email, email_canonical, hashed_password, is_active, is_superuser, is_verified,'
        " mfa_enabled) VALUES ('00000000-0000-4000-8000-0000000c0001', 'scales@example.com',"
        " 'scales@example.com', 'x', true, false, true, false)"
    )
    try:
        assert not migration_helper.column_exists("product", "weight_confirmed")
        migration_helper.execute_sql(
            "INSERT INTO product (name, owner_id, weight_g) VALUES ('scales-kettle',"
            " '00000000-0000-4000-8000-0000000c0001', 812.5)"
        )
        command.upgrade(relab_alembic_config, "e5c8a1f3b7d2")
        rows = migration_helper.execute_sql(
            "SELECT weight_g, weight_confirmed FROM product WHERE name = 'scales-kettle'"
        )
        assert [tuple(row) for row in rows] == [(812.5, False)]
    finally:
        migration_helper.execute_sql("DELETE FROM product WHERE name = 'scales-kettle'")
        migration_helper.execute_sql("DELETE FROM \"user\" WHERE email = 'scales@example.com'")
        command.upgrade(relab_alembic_config, "head")

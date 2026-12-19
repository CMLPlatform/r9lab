"""Unit tests for the pure logic of the dataset release builder."""

import asyncio
import hashlib
import json
import logging
import re
import tempfile
import zipfile
from collections import Counter
from contextlib import asynccontextmanager
from datetime import UTC, date, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock, MagicMock

import mlcroissant as mlc
import mlcroissant._src.operation_graph.operations.extract as mlc_extract
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
import yaml
from etils import epath
from hypothesis import HealthCheck, given, settings
from hypothesis import strategies as st
from PIL import Image as PILImage
from PIL.ExifTags import IFD

from app.api.auth import terms
from app.api.reference_data.models import TaxonomyDomain
from app.core.images.processing import process_image_for_storage
from scripts import build_dataset_release as release
from scripts.build_dataset_release import (
    CATEGORIES_SCHEMA,
    CATEGORY_MATERIAL_LINKS_SCHEMA,
    CATEGORY_PRODUCT_TYPE_LINKS_SCHEMA,
    CHECKSUM_FILE,
    CROISSANT_FILES,
    DEFAULT_EXCLUDED_NAME_WORDS,
    EXCLUSION_HEADER,
    IMAGES_ARCHIVE,
    INVENTORY_HEADER,
    MATERIALS_SCHEMA,
    MINIMUM_RELEASE_TERMS_VERSION,
    PRODUCT_TYPES_SCHEMA,
    RECORD_MATERIALS_SCHEMA,
    RECORDS_SCHEMA,
    RELEASE_TABLES,
    REVIEW_DIR,
    SHARED_ACCOUNTS,
    TAXONOMIES_SCHEMA,
    UNITS_SCHEMA,
    BuildStats,
    ReleaseMetadata,
    SelectionRules,
    build,
    check_owner_selection,
    check_salt_fingerprint,
    checksum_violations,
    exif_violations,
    file_sha256,
    forbidden_column_names,
    forbidden_values,
    has_release_consent,
    image_media_types,
    inventory,
    iter_archive_files,
    known_biases,
    log_exclusion_tally,
    matched_name_word,
    missing_references,
    parse_args,
    parse_checksums,
    product_type_label,
    provenance_flags,
    pseudonymise,
    read_csv,
    read_parquet,
    reject_shared_accounts,
    render_changelog,
    render_citation_cff,
    render_contributors,
    render_croissant,
    render_inventory_csv,
    render_readme,
    salt_fingerprint,
    select_records,
    selection_rules,
    summarise_owner,
    tally_product_classes,
    verify,
    write_artefacts,
    write_checksums,
    write_csv,
    write_parquet,
    write_review_extracts,
)

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator
    from typing import Any

# The first Parquet write in a process pays a one-off setup cost; one worker pays it once.
pytestmark = pytest.mark.xdist_group("dataset_release")

USER_ID = "3f7b2a4e-1c8d-4a3f-9b21-8e6d5c4b3a20"
OTHER_USER_ID = "9a1c2b3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d"


### Pseudonymisation ###
def test_pseudonym_is_stable_for_the_same_id_and_salt() -> None:
    """The same owner and salt must yield the same pseudonym on every run."""
    assert pseudonymise(USER_ID, "salt") == pseudonymise(USER_ID, "salt")


def test_pseudonym_differs_per_user() -> None:
    """Two owners must never collapse onto one pseudonym."""
    assert pseudonymise(USER_ID, "salt") != pseudonymise(OTHER_USER_ID, "salt")


def test_pseudonym_differs_per_salt() -> None:
    """Pseudonyms are keyed, so a different salt yields a different identifier."""
    assert pseudonymise(USER_ID, "salt-a") != pseudonymise(USER_ID, "salt-b")


def test_pseudonym_does_not_contain_the_source_id() -> None:
    """The user id must not survive into the published identifier."""
    pseudonym = pseudonymise(USER_ID, "salt")
    assert USER_ID not in pseudonym
    assert pseudonym.startswith("owner-")


### Verification predicates ###
@pytest.mark.parametrize(
    "column",
    ["email", "owner_id", "username", "is_superuser", "upload_total_bytes", "last_login_at", "mfa_totp_secret"],
)
def test_forbidden_column_names_flags_account_columns(column) -> None:
    """Account, auth and quota columns must never reach a published table."""
    assert forbidden_column_names(["id", "name", column]) == [column]


def test_forbidden_column_names_allows_the_published_schema() -> None:
    """The records schema itself must pass the structural leak check."""
    assert forbidden_column_names(RECORDS_SCHEMA.names) == []


def test_forbidden_values_finds_emails() -> None:
    """An email address anywhere in a text output is a leak."""
    assert forbidden_values("contact a.person@example.org please") == ["a.person@example.org"]


def test_forbidden_values_finds_ipv4_addresses() -> None:
    """An IPv4 address anywhere in a text output is a leak."""
    assert forbidden_values("seen from 192.168.10.4") == ["192.168.10.4"]


def test_forbidden_values_finds_ipv6_addresses() -> None:
    """An IPv6 address anywhere in a text output is a leak."""
    assert forbidden_values("seen from 2001:0db8:85a3:0000:0000:8a2e:0370:7334") == [
        "2001:0db8:85a3:0000:0000:8a2e:0370:7334"
    ]


def test_forbidden_values_ignores_timestamps_and_dois() -> None:
    """Record timestamps and DOIs must not be mistaken for network identifiers."""
    # The bare clock time is the discriminating case: it is two colon-separated hex-looking
    # groups, which a laxer IPv6 pattern would report on every timestamp column.
    text = "2026-08-13T12:34:56+00:00, taken at 12:34:56, 10.5281/zenodo.19703316, 1.5, 20.0"
    assert forbidden_values(text) == []


def test_missing_references_reports_unresolvable_keys() -> None:
    """A foreign key pointing outside the frozen reference tables fails the build."""
    rows = [{"product_type_id": "1"}, {"product_type_id": "99"}, {"product_type_id": ""}]
    assert missing_references(rows, "product_type_id", {"1"}, "records") == [
        "records: product_type_id='99' does not resolve"
    ]


def test_missing_references_accepts_a_fully_resolvable_table() -> None:
    """Empty keys are absent, not dangling."""
    rows = [{"parent_id": ""}, {"parent_id": "7"}]
    assert missing_references(rows, "parent_id", {"7"}, "records") == []


### EXIF backstop ###
def _write_jpeg(
    path: Path,
    exif_tags: dict[int, object] | None = None,
    size: tuple[int, int] = (64, 48),
    colour: tuple[int, int, int] = (120, 90, 60),
) -> Path:
    image = PILImage.new("RGB", size, colour)
    exif = PILImage.Exif()
    for tag, value in (exif_tags or {}).items():
        exif[tag] = value
    image.save(path, format="JPEG", exif=exif.tobytes() if exif_tags else b"")
    return path


def test_exif_violations_flags_a_tag_outside_the_allowlist(tmp_path) -> None:
    """Any tag outside PRESERVED_EXIF_TAGS is reported, whatever it holds."""
    # 0x013B is Artist: identifying, and deliberately absent from PRESERVED_EXIF_TAGS.
    path = _write_jpeg(tmp_path / "artist.jpg", {0x010F: "Canon", 0x013B: "A Person"})
    assert exif_violations(path) == [0x013B]


def test_exif_violations_accepts_allowlisted_capture_parameters(tmp_path) -> None:
    """Capture parameters are kept deliberately and must not trip the check."""
    path = _write_jpeg(tmp_path / "clean.jpg", {0x010F: "Canon", 0x0110: "EOS R"})
    assert exif_violations(path) == []


def test_exif_violations_accepts_an_image_with_no_exif(tmp_path) -> None:
    """An image with no metadata at all is clean."""
    assert exif_violations(_write_jpeg(tmp_path / "bare.jpg")) == []


def _write_photo(path: Path) -> Path:
    """Write a JPEG shaped like a real photograph: IFD0, an Exif sub-IFD, and GPS."""
    exif = PILImage.Exif()
    exif[0x010F] = "Canon"
    exif[0x0110] = "EOS R"
    exif[IFD.Exif] = {0x829D: 2.8, 0x9003: "2026:01:02 03:04:05"}
    exif[IFD.GPSInfo] = {1: "N", 2: (52.0, 9.0, 0.0)}
    PILImage.effect_noise((64, 48), 90).convert("RGB").save(path, format="JPEG", exif=exif.tobytes())
    return path


def test_exif_violations_accepts_a_processed_photograph(tmp_path) -> None:
    """A real photo that went through ingest must pass, or verify() aborts every build.

    Keeping one allowlisted capture parameter makes Pillow write the Exif sub-IFD pointer
    back, and that pointer is structure rather than payload.
    """
    path = _write_photo(tmp_path / "photo.jpg")
    with path.open("r+b") as image:
        process_image_for_storage(image)
    assert exif_violations(path) == []


def test_exif_violations_flags_a_gps_pointer(tmp_path) -> None:
    """The GPS pointer stays a violation: an image carrying one has coordinates in it."""
    assert 0x8825 in exif_violations(_write_photo(tmp_path / "located.jpg"))


### Checksums ###
def _build_dir(tmp_path: Path) -> Path:
    root = tmp_path / "release"
    (root / "images").mkdir(parents=True)
    (root / REVIEW_DIR).mkdir()
    (root / "records.csv").write_text("id\n1\n", encoding="utf-8")
    (root / "images" / "a.jpg").write_bytes(b"pixels")
    (root / REVIEW_DIR / "free-text-notes.tsv").write_text("secret note\n", encoding="utf-8")
    return root


def test_iter_archive_files_excludes_review_extracts(tmp_path) -> None:
    """The human-review extracts must never be checksummed or published."""
    root = _build_dir(tmp_path)
    write_checksums(root)
    names = sorted(path.relative_to(root).as_posix() for path in iter_archive_files(root))
    assert names == ["images/a.jpg", "records.csv"]


def test_write_checksums_round_trips(tmp_path) -> None:
    """A freshly built directory verifies against its own SHA256SUMS."""
    root = _build_dir(tmp_path)
    write_checksums(root)
    entries = parse_checksums((root / "SHA256SUMS").read_text(encoding="utf-8"))
    assert entries["images/a.jpg"] == file_sha256(root / "images" / "a.jpg")
    assert checksum_violations(root) == []


def test_checksum_violations_detects_a_changed_file(tmp_path) -> None:
    """A file edited after the build fails verification."""
    root = _build_dir(tmp_path)
    write_checksums(root)
    (root / "images" / "a.jpg").write_bytes(b"different pixels")
    assert checksum_violations(root) == ["checksum: images/a.jpg does not match"]


def test_checksum_violations_detects_an_unlisted_file(tmp_path) -> None:
    """A file added after the build fails verification."""
    root = _build_dir(tmp_path)
    write_checksums(root)
    (root / "images" / "b.jpg").write_bytes(b"extra")
    assert checksum_violations(root) == ["checksum: images/b.jpg is present but unlisted"]


def test_checksum_violations_detects_a_missing_file(tmp_path) -> None:
    """A file removed after the build fails verification."""
    root = _build_dir(tmp_path)
    write_checksums(root)
    (root / "images" / "a.jpg").unlink()
    assert checksum_violations(root) == ["checksum: images/a.jpg is listed but absent"]


def test_parse_checksums_rejects_a_malformed_line() -> None:
    """A checksum file that cannot be parsed is an error, not an empty result."""
    with pytest.raises(ValueError, match="Malformed checksum line"):
        parse_checksums("deadbeef images/a.jpg\n")


### Attribution and generated metadata ###
def test_attribution_string_is_verbatim() -> None:
    """The attribution string is fixed copy; it must render exactly as agreed."""
    assert ReleaseMetadata(released=date(2026, 5, 1)).attribution == (
        "R9lab Teardown Dataset v1.0 (2026). Van Lierde, S. & Donati, F. "
        "Institute of Environmental Sciences (CML), Leiden University. "
        "DOI: 10.5281/zenodo.XXXXXXX. Licensed under CC BY 4.0."
    )


def test_attribution_substitutes_a_real_doi() -> None:
    """The placeholder DOI is substitutable once the Zenodo record exists."""
    meta = ReleaseMetadata(doi="10.5281/zenodo.12345678")
    assert "DOI: 10.5281/zenodo.12345678." in meta.attribution
    assert "XXXXXXX" not in meta.attribution


def test_attribution_year_is_the_release_year() -> None:
    """A release built in a later year cites that year, not the year the script was written."""
    assert "v1.0 (2031)." in ReleaseMetadata(released=date(2031, 1, 15)).attribution


def test_changelog_names_its_version_and_keeps_the_pilot_dump_standing() -> None:
    """The pilot dump is a different release, not an older version of this one."""
    meta = ReleaseMetadata(version="2.1", released=date(2031, 1, 15))
    changelog = " ".join(render_changelog(meta, BuildStats(records=3, images=2)).split())
    assert "## v2.1: 2031-01-15" in changelog
    assert "a new, differently scoped release" in changelog
    assert "superseded" not in changelog


### Scope derived from the data ###
CLASSES = (("Power drills", 3), ("Vacuum cleaners", 2), ("Coffee machines", 1))


def _scoped(**overrides: Any) -> ReleaseMetadata:
    return ReleaseMetadata(product_classes=CLASSES, **overrides)


def test_cpv_product_types_read_as_their_label() -> None:
    """CPV seeds keep the code in the name; the label in the description is what a reader needs."""
    assert product_type_label("CPV: 4271", "Power drills") == "Power drills"
    assert product_type_label("CPV: 4271", None) == "CPV: 4271"
    assert product_type_label("Laptop", "Portable computers") == "Laptop"


def test_tally_counts_base_products_per_type_most_first() -> None:
    """Components do not make a product class; untyped base products are counted apart."""
    records = [
        _record(id=1, parent_id=None, product_type_id=5),
        _record(id=2, parent_id=None, product_type_id=5),
        _record(id=3, parent_id=None, product_type_id=6),
        _record(id=4, parent_id=None, product_type_id=None),
        _record(id=5, parent_id=1, product_type_id=7),
    ]
    classes, untyped = tally_product_classes(records, {5: "Power drills", 6: "Kettles", 7: "Motors"})
    assert classes == (("Power drills", 2), ("Kettles", 1))
    assert untyped == 1


def test_description_names_every_product_class_in_scope() -> None:
    """The DOI record must not claim a narrower or wider scope than the data holds."""
    description = _scoped().description
    for label, _ in CLASSES:
        assert label in description
    assert "3 product types" in description


def test_no_scope_text_hardcodes_power_tools() -> None:
    """A release without power tools must not say it holds only power tools."""
    meta = ReleaseMetadata(product_classes=(("Coffee machines", 4),))
    texts = [
        meta.description,
        " ".join(meta.keywords),
        render_readme(meta, BuildStats(records=4, images=1, owners=1)),
        render_citation_cff(meta),
    ]
    assert not any("power tool" in text.lower() for text in texts)


def test_keywords_add_the_most_frequent_product_types() -> None:
    """Keywords are for search: the fixed subjects plus the leading product types, capped."""
    many = tuple((f"Type {index:02d}", 100 - index) for index in range(15))
    keywords = ReleaseMetadata(product_classes=many).keywords
    assert keywords[:4] == ("circular economy", "computer vision", "life cycle assessment", "product teardown")
    assert keywords[4:] == tuple(f"Type {index:02d}" for index in range(10))


def test_readme_lists_each_product_type_with_its_count() -> None:
    """The README carries the full list that the keywords only sample."""
    readme = render_readme(_scoped(untyped_products=2), BuildStats(records=8, images=1, owners=1))
    assert "| Power drills | 3 |" in readme
    assert "| Coffee machines | 1 |" in readme
    assert "2 base product(s) carry no product type." in readme
    assert "Base products span 3 product types" in readme


def test_readme_scope_states_the_consent_rule_not_a_lab_only_claim() -> None:
    """Scope is decided by consent, so the README must not promise lab-authored records only."""
    readme = " ".join(render_readme(_scoped(), BuildStats(records=1, images=1, owners=1)).split())
    assert f"at version {MINIMUM_RELEASE_TERMS_VERSION} or later" in readme
    assert "lab-authored" not in readme


def test_citation_cff_stays_valid_yaml_with_a_quote_in_a_label() -> None:
    """Labels come from the database now, so they must not be able to break the file."""
    meta = ReleaseMetadata(product_classes=(('12" monitors', 1),))
    cff = yaml.safe_load(render_citation_cff(meta))
    assert '12" monitors' in cff["abstract"]
    assert '12" monitors' in cff["keywords"]


### Croissant ###
DIGESTS = dict.fromkeys(CROISSANT_FILES, "0" * 64)


def _croissant(**kwargs: Any) -> dict:
    return json.loads(
        render_croissant(ReleaseMetadata(**kwargs), BuildStats(records=3, images=9), DIGESTS, ["image/jpeg"])
    )


def test_croissant_is_a_dataset_carrying_the_licence() -> None:
    """Croissant must declare a dataset and carry the licence URL."""
    document = _croissant()
    assert document["@type"] == "sc:Dataset"
    assert document["license"] == "https://creativecommons.org/licenses/by/4.0/"


def test_croissant_cite_as_matches_the_attribution_string() -> None:
    """Croissant and the README cite the release identically."""
    assert _croissant()["citeAs"] == ReleaseMetadata().attribution


def test_croissant_fields_are_derived_from_the_parquet_schema() -> None:
    """The Croissant record set is generated from RECORDS_SCHEMA and cannot drift from it."""
    fields = _croissant()["recordSet"][0]["field"]
    assert [entry["name"] for entry in fields] == list(RECORDS_SCHEMA.names)
    by_name = {entry["name"]: entry["dataType"] for entry in fields}
    assert by_name["id"] == "sc:Integer"
    assert by_name["weight_g"] == "sc:Float"
    assert by_name["name"] == "sc:Text"
    assert by_name["created_at"] == "sc:Date"


def test_croissant_declares_parquet_distributions() -> None:
    """The published tables must be described as Parquet, not as CSV."""
    distribution = {entry["@id"]: entry for entry in _croissant()["distribution"]}
    for table in RELEASE_TABLES:
        assert "application/vnd.apache.parquet" in distribution[table.path]["encodingFormat"]
        # mlcroissant and Hugging Face only read Parquet under the unregistered name.
        assert "application/x-parquet" in distribution[table.path]["encodingFormat"]
    # manifest.csv stays text on purpose; it is an operational file, not a dataset table.
    assert distribution["manifest.csv"]["encodingFormat"] == "text/csv"


def test_croissant_conforms_to_1_1_with_the_rai_extension() -> None:
    """1.1 is the version mlcroissant 1.1 validates against; RAI is declared alongside it."""
    assert _croissant()["conformsTo"] == [
        "http://mlcommons.org/croissant/1.1",
        "http://mlcommons.org/croissant/RAI/1.0",
    ]


def test_croissant_carries_the_release_date() -> None:
    """DatePublished is required by Croissant 1.1 and matches CITATION.cff's date-released."""
    meta = ReleaseMetadata(released=date(2026, 11, 2))
    assert _croissant(released=date(2026, 11, 2))["datePublished"] == "2026-11-02"
    assert "date-released: 2026-11-02" in render_citation_cff(meta)


def test_croissant_describes_every_release_table() -> None:
    """The file list and record sets come from RELEASE_TABLES, so a new table cannot be missed."""
    document = _croissant()
    files = [entry["@id"] for entry in document["distribution"] if entry["@type"] == "cr:FileObject"]
    assert files == [table.path for table in RELEASE_TABLES] + ["manifest.csv", IMAGES_ARCHIVE]
    record_sets = {entry["@id"]: entry for entry in document["recordSet"]}
    for table in RELEASE_TABLES:
        fields = record_sets[Path(table.path).stem]["field"]
        assert [entry["name"] for entry in fields] == list(table.schema.names)
    assert {"manifest", "images"} <= record_sets.keys()


def test_croissant_marks_list_columns_as_arrays() -> None:
    """A list column is an array of its item type, not one text value."""
    record_sets = {entry["@id"]: entry for entry in _croissant()["recordSet"]}
    domains = next(entry for entry in record_sets["taxonomies"]["field"] if entry["name"] == "domains")
    assert domains["isArray"] is True
    assert domains["dataType"] == "sc:Text"


def test_croissant_file_objects_carry_the_files_sha256(tmp_path) -> None:
    """Each described file carries the checksum of the bytes actually in the release."""
    root = _minimal_release(tmp_path)
    document = json.loads((root / "croissant.json").read_text(encoding="utf-8"))
    for entry in document["distribution"]:
        if entry["@type"] == "cr:FileObject":
            assert entry["sha256"] == file_sha256(root / entry["contentUrl"])


def test_croissant_lists_the_image_formats_in_the_release() -> None:
    """Images keep their upload format, so the file set names each one present."""
    manifest = [{"format": "JPEG"}, {"format": "PNG"}, {"format": "JPEG"}]
    assert image_media_types(manifest) == ["image/jpeg", "image/png"]
    assert image_media_types([]) == ["image/jpeg"]


def test_croissant_rai_biases_repeat_the_readme() -> None:
    """Machine readers get the same bias notes the README gives people."""
    meta = ReleaseMetadata(product_classes=(("Kettles", 2),))
    document = json.loads(render_croissant(meta, BuildStats(), DIGESTS, ["image/jpeg"]))
    readme = render_readme(meta, BuildStats())
    for label, text in known_biases(meta):
        assert f"{label}: {text}" in document["rai:dataBiases"]
        assert f"**{label}.** {text}" in readme
    for key in ("rai:dataCollection", "rai:dataLimitations", "rai:personalSensitiveInformation", "rai:dataUseCases"):
        assert document[key]


def test_mlcroissant_accepts_the_generated_metadata(tmp_path) -> None:
    """The reference validator loads croissant.json with no error and no warning."""
    dataset = mlc.Dataset(jsonld=_minimal_release(tmp_path) / "croissant.json")
    assert dataset.metadata.ctx.issues.errors == set()
    assert dataset.metadata.ctx.issues.warnings == set()


def test_images_record_set_reads_each_photo_from_the_archive(tmp_path, monkeypatch) -> None:
    """Reading the images record set opens images.zip and joins each photograph to its record."""
    # mlcroissant extracts into a shared cache keyed by contentUrl and reuses what it finds
    # there, so every run would otherwise read the first run's images.
    monkeypatch.setattr(mlc_extract, "EXTRACT_PATH", epath.Path(tmp_path / "extract"))
    root = _minimal_release(tmp_path)
    assert not (root / "images").exists()
    dataset = mlc.Dataset(jsonld=root / "croissant.json")
    rows = list(dataset.records("images"))
    assert len(rows) == 1
    assert rows[0]["images/file"] == _member(tmp_path / "abc.jpg").encode()
    assert rows[0]["images/record_id"] == 1
    assert rows[0]["images/image"].size == (64, 48)
    assert dataset.metadata.ctx.issues.errors == set()
    assert dataset.metadata.ctx.issues.warnings == set()


def test_croissant_image_files_are_contained_in_the_archive() -> None:
    """Croissant 1.1 reads the image file set out of the zip that the archive file object names."""
    document = _croissant()
    archive = next(entry for entry in document["distribution"] if entry["@id"] == IMAGES_ARCHIVE)
    image_files = next(entry for entry in document["distribution"] if entry["@type"] == "cr:FileSet")
    assert archive["@type"] == "cr:FileObject"
    assert archive["encodingFormat"] == "application/zip"
    assert image_files["containedIn"] == {"@id": IMAGES_ARCHIVE}


def test_verify_rejects_a_croissant_checksum_that_no_longer_matches(tmp_path) -> None:
    """A table rewritten after croissant.json was rendered fails the build."""
    root = _minimal_release(tmp_path)
    write_parquet(root / "records.parquet", RECORDS_SCHEMA, [_record()])
    write_checksums(root)
    assert verify(root) == ["croissant.json: sha256 of records.parquet does not match the file"]


def test_verify_reports_what_mlcroissant_rejects(tmp_path) -> None:
    """A croissant.json the validator cannot load is a verification failure, not a warning."""
    root = _minimal_release(tmp_path)
    document = json.loads((root / "croissant.json").read_text(encoding="utf-8"))
    document["recordSet"][0]["field"][0]["source"]["fileObject"]["@id"] = "missing.parquet"
    (root / "croissant.json").write_text(json.dumps(document), encoding="utf-8")
    write_checksums(root)
    assert any(line.startswith("croissant.json: ") for line in verify(root))


def test_croissant_provenance_pins_the_software_version_doi() -> None:
    """A provenance link must name one frozen release, not a concept DOI that moves."""
    meta = ReleaseMetadata()
    assert _croissant()["isBasedOn"] == f"https://doi.org/{meta.software_version_doi}"
    assert meta.software_concept_doi not in _croissant()["isBasedOn"]


### Provenance heuristics ###
def test_provenance_flags_a_flat_stock_style_image(tmp_path) -> None:
    """A flat, metadata-free image is surfaced for a copyright read-through."""
    path = _write_jpeg(tmp_path / "stock.jpg", size=(100, 100))
    reasons = provenance_flags(path, 1000, 300)
    assert any("aspect ratio" in reason for reason in reasons)
    assert any("no camera make/model" in reason for reason in reasons)
    assert any("uniform background" in reason for reason in reasons)


def test_provenance_leaves_a_plausible_teardown_photo_alone(tmp_path) -> None:
    """A textured bench photo with camera EXIF is not flagged."""
    path = tmp_path / "bench.jpg"
    image = PILImage.effect_noise((640, 480), 90).convert("RGB")
    exif = PILImage.Exif()
    exif[0x010F] = "Canon"
    exif[0x0110] = "EOS R"
    image.save(path, format="JPEG", exif=exif.tobytes())
    assert provenance_flags(path, 640, 480) == []


### End-to-end verification over a synthetic release directory ###
def _record(**overrides: Any) -> dict[str, Any]:
    """Return one well-formed record row."""
    moment = datetime(2026, 1, 2, 3, 4, 5, tzinfo=UTC)
    return {
        "id": 1,
        "owner_pseudonym": "owner-abc123",
        "name": "Drill",
        "description": "A drill",
        "brand": "brandy",
        "model": "X1",
        "product_type_id": 5,
        "weight_g": 900.0,
        "height_cm": 20.0,
        "width_cm": 8.0,
        "depth_cm": 6.0,
        "volume_cm3": 960.0,
        "circularity_properties": "{}",
        "created_at": moment,
        "updated_at": moment,
    } | overrides


def _member(photo: Path) -> str:
    """Return the archive name the build gives *photo*: its digest under images/."""
    return f"images/{file_sha256(photo)}.jpg"


def _rezip(root: Path, members: dict[str, Path]) -> None:
    """Replace the release's images.zip with *members*, then re-render what records its digest."""
    with zipfile.ZipFile(root / IMAGES_ARCHIVE, "w") as bundle:
        for name, path in members.items():
            bundle.write(path, name)
    write_artefacts(root, ReleaseMetadata(), BuildStats(records=2, images=1, owners=1), {"owner-abc123": 2})
    write_checksums(root)


def _minimal_release(tmp_path: Path, image_exif: dict[int, object] | None = None) -> Path:
    """Build a small but complete release directory without touching a database."""
    root = tmp_path / "release"
    root.mkdir()
    # Two rows, the second a component of the first: an integer foreign key inside Parquet
    # has to resolve against ids that manifest.csv can only carry as text.
    write_parquet(
        root / "records.parquet",
        RECORDS_SCHEMA,
        [_record(), _record(id=2, name="Motor", parent_id=1, amount_in_parent=2)],
    )
    write_parquet(
        root / "record_materials.parquet",
        RECORD_MATERIALS_SCHEMA,
        [{"product_id": 1, "material_id": 3, "quantity": 0.5, "unit": "kg"}],
    )
    photo = _write_jpeg(tmp_path / "abc.jpg", image_exif or {0x010F: "Canon"})
    with zipfile.ZipFile(root / IMAGES_ARCHIVE, "w") as bundle:
        bundle.write(photo, _member(photo))
    write_csv(
        root / "manifest.csv",
        ["file", "record_id", "sha256", "width", "height", "bytes", "format"],
        [[_member(photo), 1, file_sha256(photo), 64, 48, 1, "JPEG"]],
    )
    reference = root / "reference"
    reference.mkdir()
    write_parquet(
        reference / "taxonomies.parquet", TAXONOMIES_SCHEMA, [{"id": 2, "name": "T", "domains": ["products"]}]
    )
    write_parquet(reference / "categories.parquet", CATEGORIES_SCHEMA, [{"id": 4, "name": "C", "taxonomy_id": 2}])
    write_parquet(reference / "materials.parquet", MATERIALS_SCHEMA, [{"id": 3, "name": "Steel"}])
    write_parquet(reference / "product_types.parquet", PRODUCT_TYPES_SCHEMA, [{"id": 5, "name": "Drill"}])
    write_parquet(reference / "units.parquet", UNITS_SCHEMA, [{"name": "kilogram", "symbol": "kg"}])
    write_parquet(
        reference / "category_material_links.parquet",
        CATEGORY_MATERIAL_LINKS_SCHEMA,
        [{"category_id": 4, "material_id": 3}],
    )
    write_parquet(
        reference / "category_product_type_links.parquet",
        CATEGORY_PRODUCT_TYPE_LINKS_SCHEMA,
        [{"category_id": 4, "product_type_id": 5}],
    )
    write_artefacts(root, ReleaseMetadata(), BuildStats(records=2, images=1, owners=1), {"owner-abc123": 2})
    write_checksums(root)
    return root


def test_verify_accepts_a_clean_release(tmp_path) -> None:
    """A well-formed release, artefacts included, must produce no violations."""
    assert verify(_minimal_release(tmp_path)) == []


def test_verify_rejects_a_dangling_manifest_reference(tmp_path) -> None:
    """A manifest row pointing at a record that is not exported fails the build."""
    root = _minimal_release(tmp_path)
    (root / "manifest.csv").write_text(
        (root / "manifest.csv").read_text(encoding="utf-8").replace(",1,", ",999,"), encoding="utf-8"
    )
    write_checksums(root)
    assert "manifest: record_id='999' does not resolve" in verify(root)


def test_verify_rejects_an_image_no_manifest_row_references(tmp_path) -> None:
    """An unreferenced image is an unattributed publication: nothing links it to a record."""
    root = _minimal_release(tmp_path)
    stray = _write_jpeg(tmp_path / "stray.jpg", {0x010F: "Canon"}, colour=(1, 2, 3))
    _rezip(root, {_member(tmp_path / "abc.jpg"): tmp_path / "abc.jpg", _member(stray): stray})
    assert verify(root) == [f"images: {_member(stray)} is not listed in manifest.csv"]


def test_verify_checks_the_header_of_a_table_with_no_rows(tmp_path) -> None:
    """A header-only CSV still publishes its column names, so it is still checked."""
    root = _minimal_release(tmp_path)
    (root / "empty.csv").write_text("id,email\n", encoding="utf-8")
    write_checksums(root)
    assert "empty.csv: forbidden column 'email'" in verify(root)


def test_verify_rejects_a_leaked_email(tmp_path) -> None:
    """An email address anywhere in a published text file fails the build."""
    root = _minimal_release(tmp_path)
    (root / "README.md").write_text("contact someone@example.org", encoding="utf-8")
    write_checksums(root)
    assert verify(root) == ["README.md: leaked value 'someone@example.org'"]


@pytest.mark.parametrize("suffix", [".csv", ".json", ".md", ".txt", ".cff"])
def test_verify_scans_every_text_format_for_leaks(tmp_path, suffix) -> None:
    """Each text format a release ships is scanned, not only the README."""
    root = _minimal_release(tmp_path)
    (root / f"notes{suffix}").write_text("contact someone@example.org", encoding="utf-8")
    write_checksums(root)
    assert verify(root) == [f"notes{suffix}: leaked value 'someone@example.org'"]


def _rewrite_table(root: Path, name: str, schema: pa.Schema, rows: list[dict[str, Any]]) -> Path:
    """Replace one table of a minimal release, then rebuild its digests so only the edit shows."""
    write_parquet(root / name, schema, rows)
    write_artefacts(root, ReleaseMetadata(), BuildStats(records=2, images=1, owners=1), {"owner-abc123": 2})
    write_checksums(root)
    return root


@pytest.mark.parametrize(
    ("name", "schema", "rows", "expected"),
    [
        (
            "records.parquet",
            RECORDS_SCHEMA,
            [_record(), _record(id=2, name="Motor", parent_id=99, amount_in_parent=2)],
            "records: parent_id='99' does not resolve",
        ),
        (
            "records.parquet",
            RECORDS_SCHEMA,
            [_record(), _record(id=2, name="Motor", parent_id=1, amount_in_parent=2, product_type_id=99)],
            "records: product_type_id='99' does not resolve",
        ),
        (
            "record_materials.parquet",
            RECORD_MATERIALS_SCHEMA,
            [{"product_id": 99, "material_id": 3, "quantity": 0.5, "unit": "kg"}],
            "record_materials: product_id='99' does not resolve",
        ),
        (
            "record_materials.parquet",
            RECORD_MATERIALS_SCHEMA,
            [{"product_id": 1, "material_id": 99, "quantity": 0.5, "unit": "kg"}],
            "record_materials: material_id='99' does not resolve",
        ),
        (
            "reference/categories.parquet",
            CATEGORIES_SCHEMA,
            [{"id": 4, "name": "C", "taxonomy_id": 99}],
            "categories: taxonomy_id='99' does not resolve",
        ),
        (
            "reference/categories.parquet",
            CATEGORIES_SCHEMA,
            [{"id": 4, "name": "C", "taxonomy_id": 2, "supercategory_id": 99}],
            "categories: supercategory_id='99' does not resolve",
        ),
    ],
)
def test_verify_rejects_each_dangling_foreign_key(tmp_path, name, schema, rows, expected) -> None:
    """Every foreign key a release publishes must resolve, and the message names which one."""
    assert verify(_rewrite_table(_minimal_release(tmp_path), name, schema, rows)) == [expected]


def test_verify_accepts_a_category_under_a_supercategory(tmp_path) -> None:
    """A supercategory that is in the table resolves."""
    rows = [{"id": 4, "name": "C", "taxonomy_id": 2}, {"id": 6, "name": "D", "taxonomy_id": 2, "supercategory_id": 4}]
    root = _rewrite_table(_minimal_release(tmp_path), "reference/categories.parquet", CATEGORIES_SCHEMA, rows)
    assert verify(root) == []


def test_verify_rejects_an_image_with_exif_outside_the_allowlist(tmp_path) -> None:
    """The EXIF backstop runs over the release images, not only in its own unit test."""
    root = _minimal_release(tmp_path, image_exif={0x010F: "Canon", 0x013B: "A Person"})
    assert verify(root) == [f"{file_sha256(tmp_path / 'abc.jpg')}.jpg: EXIF tag 0x013B outside the allowlist"]


def test_verify_rejects_a_manifest_row_whose_image_is_missing(tmp_path) -> None:
    """A manifest row must point at an image the release actually ships."""
    root = _minimal_release(tmp_path)
    _rezip(root, {})
    assert verify(root) == [f"manifest: {_member(tmp_path / 'abc.jpg')} is not in images.zip"]


def test_verify_rejects_an_archived_image_whose_digest_differs_from_the_manifest(tmp_path) -> None:
    """SHA256SUMS covers the archive as a whole, so each image is held to its manifest digest."""
    root = _minimal_release(tmp_path)
    other = _write_jpeg(tmp_path / "other.jpg", {0x010F: "Canon"}, colour=(1, 2, 3))
    name = _member(tmp_path / "abc.jpg")
    _rezip(root, {name: other})
    assert verify(root) == [
        f"images.zip: {name} is not named images/<its sha256>",
        f"manifest: sha256 of {name} does not match the archived file",
    ]


def test_verify_rejects_a_duplicate_or_misnamed_archive_member(tmp_path) -> None:
    """Each image is stored once under its own digest, so a reuser can check it by its name alone."""
    root = _minimal_release(tmp_path)
    name = _member(tmp_path / "abc.jpg")
    with zipfile.ZipFile(root / IMAGES_ARCHIVE, "a") as bundle, pytest.warns(UserWarning, match="Duplicate name"):
        bundle.write(tmp_path / "abc.jpg", name)
    with zipfile.ZipFile(root / IMAGES_ARCHIVE, "a") as bundle:
        bundle.write(tmp_path / "abc.jpg", "photos/abc.jpg")
    violations = verify(root)
    assert "images.zip: duplicate member names" in violations
    assert "images.zip: photos/abc.jpg is not named images/<its sha256>" in violations
    assert not any(name in violation and "not named" in violation for violation in violations)


def test_verify_reports_a_missing_image_archive(tmp_path) -> None:
    """A release without its archive fails verification instead of raising."""
    root = _minimal_release(tmp_path)
    (root / IMAGES_ARCHIVE).unlink()
    write_checksums(root)
    violations = verify(root)
    assert "images.zip is missing" in violations
    assert f"manifest: {_member(tmp_path / 'abc.jpg')} is not in images.zip" in violations


### Parquet ###
def test_parquet_preserves_null_and_integer_types(tmp_path) -> None:
    """A null mass must not read back as an empty string, and counts stay integers."""
    path = tmp_path / "records.parquet"
    write_parquet(path, RECORDS_SCHEMA, [_record(weight_g=None, parent_id=None, amount_in_parent=2)])
    row = read_parquet(path)[0]
    assert row["weight_g"] is None
    assert row["parent_id"] is None
    assert row["amount_in_parent"] == 2
    assert isinstance(row["amount_in_parent"], int)
    assert isinstance(row["height_cm"], float)


@pytest.mark.parametrize(
    "domains",
    [
        [TaxonomyDomain.PRODUCTS, TaxonomyDomain.MATERIALS],
        {TaxonomyDomain.PRODUCTS, TaxonomyDomain.MATERIALS},
    ],
)
def test_parquet_keeps_a_list_column_a_list_of_values(tmp_path, domains) -> None:
    """Taxonomy.domains arrives as a list of enums; it must not be written as JSON text split into characters."""
    path = tmp_path / "taxonomies.parquet"
    write_parquet(path, TAXONOMIES_SCHEMA, [{"id": 1, "name": "CPV", "domains": domains}])
    assert read_parquet(path)[0]["domains"] == ["materials", "products"]


def test_parquet_still_writes_a_json_object_column_as_text(tmp_path) -> None:
    """circularity_properties is free-form JSON in a text column, and stays text."""
    path = tmp_path / "records.parquet"
    write_parquet(path, RECORDS_SCHEMA, [_record(circularity_properties={"recyclability": "high"})])
    assert read_parquet(path)[0]["circularity_properties"] == '{"recyclability": "high"}'


def test_parquet_schema_does_not_shift_when_a_column_is_all_null(tmp_path) -> None:
    """Declared types survive a release in which a column happens to hold no values."""
    populated = tmp_path / "a.parquet"
    empty = tmp_path / "b.parquet"
    write_parquet(populated, RECORDS_SCHEMA, [_record(weight_g=900.0)])
    write_parquet(empty, RECORDS_SCHEMA, [_record(weight_g=None)])
    assert pq.read_schema(populated) == pq.read_schema(empty)


def _rows_hiding_an_email() -> list[dict[str, Any]]:
    """Return rows whose leaked address survives only inside a compressed data page.

    The address is deliberately neither the smallest nor the largest value in its column,
    so it is not copied into the uncompressed min/max statistics in the Parquet footer.
    """
    rows = [
        _record(id=index, description=f"note {index:03d} bench teardown of a cordless drill") for index in range(200)
    ]
    rows[100]["description"] = "note 100 mail me at leak@example.org about this"
    return rows


def test_verify_catches_an_email_inside_a_parquet_cell(tmp_path) -> None:
    """Parquet is compressed, so the leak scan must read cell values, not file bytes."""
    root = _minimal_release(tmp_path)
    write_parquet(root / "records.parquet", RECORDS_SCHEMA, _rows_hiding_an_email())
    write_checksums(root)
    assert "records.parquet: leaked value 'leak@example.org'" in verify(root)


def test_a_naive_byte_scan_would_not_find_that_email(tmp_path) -> None:
    """Guards the reason the previous test exists: the address is not in the raw bytes."""
    path = tmp_path / "records.parquet"
    write_parquet(path, RECORDS_SCHEMA, _rows_hiding_an_email())
    assert b"leak@example.org" not in path.read_bytes()


def test_verify_catches_a_forbidden_column_in_a_parquet_table(tmp_path) -> None:
    """An account column added to a published table fails the build."""
    root = _minimal_release(tmp_path)
    schema = RECORDS_SCHEMA.append(pa.field("email", pa.string()))
    write_parquet(root / "records.parquet", schema, [_record(email="someone@example.org")])
    write_checksums(root)
    assert "records.parquet: forbidden column 'email'" in verify(root)


### Salt fingerprint guard ###
def test_matching_salt_passes_the_fingerprint_check() -> None:
    """The salt used for previous releases must build without complaint."""
    pinned = salt_fingerprint("the-original-salt")
    assert check_salt_fingerprint("the-original-salt", pinned) == pinned


def test_a_different_salt_aborts_the_build() -> None:
    """A salt that is merely present, but not the original, must fail loudly."""
    pinned = salt_fingerprint("the-original-salt")
    with pytest.raises(SystemExit, match="salt mismatch"):
        check_salt_fingerprint("a-freshly-generated-salt", pinned)


def test_the_abort_message_names_both_fingerprints_and_offers_no_way_on() -> None:
    """The error has to say what happened, not just that something is wrong."""
    pinned = salt_fingerprint("the-original-salt")
    with pytest.raises(SystemExit) as caught:
        check_salt_fingerprint("a-freshly-generated-salt", pinned)
    message = str(caught.value)
    assert pinned in message
    assert salt_fingerprint("a-freshly-generated-salt") in message
    assert "the original was lost" in message


def test_the_abort_message_is_verbatim() -> None:
    """The message is the whole instruction a release manager gets, so its text is pinned."""
    pinned = salt_fingerprint("the-original-salt")
    fresh = salt_fingerprint("a-freshly-generated-salt")
    with pytest.raises(SystemExit) as caught:
        check_salt_fingerprint("a-freshly-generated-salt", pinned)
    assert str(caught.value) == (
        f"Pseudonymisation salt mismatch: this salt fingerprints as {fresh}, but "
        f"previous releases used {pinned}. Pseudonyms built with it will not line up "
        "with the ones already published, so contributor-level splits would silently "
        "leak across releases. Either the wrong salt was supplied, or the original was "
        "lost. Recover the original salt; do not build a release with this one."
    )


LONG_SALT = "x" * release.MIN_PSEUDONYM_SALT_LENGTH


def test_salt_is_read_from_the_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    """The environment variable supplies the salt and wins over the flag."""
    monkeypatch.setenv(release.PSEUDONYM_SALT_ENV, LONG_SALT)
    assert release.read_pseudonym_salt("y" * 40) == LONG_SALT


@pytest.mark.parametrize("source", ["env", "flag"])
def test_short_salt_is_rejected(monkeypatch: pytest.MonkeyPatch, source: str) -> None:
    """The fingerprint is public, so a short salt could be brute-forced from it."""
    short = "x" * (release.MIN_PSEUDONYM_SALT_LENGTH - 1)
    if source == "env":
        monkeypatch.setenv(release.PSEUDONYM_SALT_ENV, short)
    else:
        monkeypatch.delenv(release.PSEUDONYM_SALT_ENV, raising=False)
    with pytest.raises(SystemExit, match=r"at least 32.*secrets\.token_urlsafe\(32\)"):
        release.read_pseudonym_salt(short if source == "flag" else None)


def test_fingerprint_of_a_known_salt_is_pinned() -> None:
    """Changing the fingerprint scheme must fail here, not abort a release as a lost salt."""
    assert salt_fingerprint("the-original-salt") == "a81f293d308624b2"


def test_fingerprint_does_not_reveal_the_salt() -> None:
    """The fingerprint is committed and printed, so it must not carry the salt."""
    salt = "correct-horse-battery-staple"
    fingerprint = salt_fingerprint(salt)
    assert salt not in fingerprint
    assert fingerprint != salt
    assert not any(word in fingerprint for word in salt.split("-"))


def test_fingerprint_is_stable_and_salt_specific() -> None:
    """It must identify a salt generation: same salt same value, different salt different."""
    assert salt_fingerprint("a-salt") == salt_fingerprint("a-salt")
    assert salt_fingerprint("a-salt") != salt_fingerprint("b-salt")


def test_first_release_path_reports_the_fingerprint(caplog) -> None:
    """With nothing pinned the build proceeds and tells the user what to record."""
    with caplog.at_level(logging.WARNING):
        fingerprint = check_salt_fingerprint("the-original-salt", "")
    assert fingerprint == salt_fingerprint("the-original-salt")
    assert fingerprint in caplog.text
    assert "PINNED_SALT_FINGERPRINT" in caplog.text


def test_readme_records_the_salt_fingerprint() -> None:
    """A published release has to say which salt generation produced its pseudonyms."""
    meta = ReleaseMetadata(pseudonym_salt_fingerprint="0123456789abcdef")
    assert "0123456789abcdef" in render_readme(meta, BuildStats(records=1, images=1, owners=1))


### Licence scope notes ###
def _readme() -> str:
    """Render the README as one whitespace-normalised string.

    Normalised because the generated prose is hard-wrapped: asserting on a phrase should
    not depend on where a line happens to break.
    """
    return " ".join(render_readme(ReleaseMetadata(), BuildStats(records=1, images=1, owners=1)).split())


def test_readme_says_trademarks_are_not_licensed() -> None:
    """Teardown photographs carry brand marks; the licence does not grant rights in them."""
    readme = _readme()
    assert "Trademarks are not licensed" in readme
    assert "no rights in the trademarks" in readme
    assert "2(b)(2)" in readme


def test_readme_does_not_discourage_legitimate_reuse() -> None:
    """The trademark note must stay accurate, not turn into a warning against reuse."""
    assert "Research, analysis, model training and publication of results are unaffected." in _readme()


def test_readme_says_the_licence_does_not_govern_personal_data() -> None:
    """An open licence grants copyright, not a data-protection basis."""
    readme = _readme()
    assert "Personal data is not governed by the licence" in readme
    assert "no account identifiers" in readme
    assert "stable pseudonymous code" in readme
    assert "contributors are credited collectively rather than individually" in readme
    assert "opted in" not in readme
    assert "GDPR basis" in readme


def test_licence_scope_notes_sit_next_to_the_licence_statement() -> None:
    """A reuser has to meet both notes at the licence, not buried at the end."""
    readme = _readme()
    assert readme.index("## Licence") < readme.index("Trademarks are not licensed")
    assert readme.index("Personal data is not governed by the licence") < readme.index("## Attribution")


def test_croissant_usage_info_mirrors_both_notes() -> None:
    """Machine consumers read usageInfo, so the same two limits must reach them."""
    usage_info = _croissant()["usageInfo"]
    assert "no rights in trademarks" in usage_info
    assert "2(b)(2)" in usage_info
    assert "no account identifiers" in usage_info
    assert "GDPR basis" in usage_info


### Shared accounts ###
def test_demo_is_a_known_shared_account() -> None:
    """The workshop login is named as a constant, not left as a bare string in a condition."""
    assert "demo" in SHARED_ACCOUNTS


def test_reject_shared_accounts_aborts_on_the_shared_login() -> None:
    """Records under a shared login cannot carry a licence grant, so a build must refuse."""
    with pytest.raises(SystemExit, match="shared account"):
        reject_shared_accounts(["lab", "demo"])


def test_shared_account_error_explains_why() -> None:
    """The error has to say what a shared login means for the grant, not just refuse."""
    with pytest.raises(SystemExit) as caught:
        reject_shared_accounts(["demo"])
    message = str(caught.value)
    assert "can no longer be identified" in message
    assert "bind them" in message
    assert "--inventory" in message


def test_reject_shared_accounts_allows_ordinary_accounts() -> None:
    """An individually held account is unaffected."""
    assert reject_shared_accounts(["lab", "oskar"]) is None


def test_shared_account_records_are_excluded_without_being_named() -> None:
    """The default build path drops the shared login; no --exclude-owner needed."""
    kept, excluded = select_records([_rec(1, "u1")], {"u1": _owner("demo")}, SelectionRules())
    assert kept == []
    assert excluded[0]["rule"] == "shared-account"


def test_build_refuses_a_non_empty_output_directory(tmp_path) -> None:
    """Leftovers from an earlier run would be checksummed and published as this build's."""
    out = tmp_path / "release"
    out.mkdir()
    (out / "stale.txt").write_text("from an earlier run", encoding="utf-8")
    with pytest.raises(SystemExit, match="not empty"):
        asyncio.run(build(out, SelectionRules(), "a-salt", ReleaseMetadata()))
    # Refused, not cleared: the operator's files are still there.
    assert (out / "stale.txt").is_file()


def test_build_refuses_a_shared_owner_before_touching_the_filesystem(tmp_path) -> None:
    """The guard sits at the build entry point, so no output directory is created either."""
    out = tmp_path / "release"
    with pytest.raises(SystemExit, match="shared account"):
        asyncio.run(build(out, SelectionRules(owner_usernames=frozenset({"demo"})), "a-salt", ReleaseMetadata()))
    assert not out.exists()


def _db_product(product_id: int, name: str, parent_id: int | None = None) -> dict[str, Any]:
    """Return one product row as the database holds it, owner id included."""
    moment = datetime(2026, 1, 2, 3, 4, 5, tzinfo=UTC)
    return {
        "id": product_id,
        "parent_id": parent_id,
        "amount_in_parent": None if parent_id is None else 1,
        "owner_id": USER_ID,
        "name": name,
        "description": None,
        "brand": None,
        "model": None,
        "product_type_id": 5,
        "weight_g": 900.0,
        "height_cm": None,
        "width_cm": None,
        "depth_cm": None,
        "circularity_properties": None,
        "created_at": moment,
        "updated_at": moment,
    }


def _fake_database(
    monkeypatch: pytest.MonkeyPatch, products: list[dict[str, Any]], images: dict[int, Path] | None = None
) -> None:
    """Point the build at an in-memory database holding *products*.

    The product read itself stays real, so the ids come from ``load_records`` exactly as the
    build takes them. *images* maps an image id to its stored file, shown on the first
    product; with it the image export stays real too. Everything else is stubbed down to
    what ``verify`` needs.
    """
    rows = [SimpleNamespace(_mapping=row) for row in sorted(products, key=lambda row: row["id"])]
    result = MagicMock()
    result.all.return_value = rows
    stored = images or {}
    result.scalars.return_value.all.return_value = [
        SimpleNamespace(id=image_id, filename=path.name, parent_id=products[0]["id"])
        for image_id, path in stored.items()
    ]
    monkeypatch.setattr(release, "stored_file_path", lambda image: stored[image.id])
    session = MagicMock()
    session.execute = AsyncMock(return_value=result)

    @asynccontextmanager
    async def session_context() -> AsyncGenerator[MagicMock]:
        yield session

    async def owners(_session: object) -> dict[Any, dict[str, Any]]:
        return {USER_ID: {"username": "alice", "terms_version": MINIMUM_RELEASE_TERMS_VERSION}}

    async def no_rows(_session: object, *_args: object) -> list[dict[str, Any]]:
        return []

    async def no_images(_session: object, _record_ids: set[int], archive: Path) -> list[dict[str, Any]]:
        zipfile.ZipFile(archive, "w").close()
        return []

    async def reference(_session: object, reference_dir: Path) -> dict[str, set[int]]:
        reference_dir.mkdir(parents=True, exist_ok=True)  # noqa: ASYNC240  # tmp_path, no event loop work to block
        write_parquet(reference_dir / "taxonomies.parquet", TAXONOMIES_SCHEMA, [])
        write_parquet(reference_dir / "categories.parquet", CATEGORIES_SCHEMA, [])
        write_parquet(reference_dir / "materials.parquet", MATERIALS_SCHEMA, [])
        write_parquet(reference_dir / "product_types.parquet", PRODUCT_TYPES_SCHEMA, [{"id": 5, "name": "Drill"}])
        write_parquet(reference_dir / "units.parquet", UNITS_SCHEMA, [{"name": "kilogram", "symbol": "kg"}])
        write_parquet(reference_dir / "category_material_links.parquet", CATEGORY_MATERIAL_LINKS_SCHEMA, [])
        write_parquet(reference_dir / "category_product_type_links.parquet", CATEGORY_PRODUCT_TYPE_LINKS_SCHEMA, [])
        return {"taxonomy": set(), "category": set(), "material": set(), "product_type": {5}}

    monkeypatch.setattr(release, "async_session_context", session_context)
    monkeypatch.setattr(release, "close_async_engine", AsyncMock())
    monkeypatch.setattr(release, "load_owners", owners)
    monkeypatch.setattr(release, "export_record_materials", no_rows)
    if images is None:
        monkeypatch.setattr(release, "export_images", no_images)
    monkeypatch.setattr(release, "export_reference_data", reference)


def _built_ids(
    tmp_path: Path, name: str, monkeypatch: pytest.MonkeyPatch, products: list[dict[str, Any]]
) -> dict[str, tuple[int, int | None]]:
    """Build a release from *products* and map each record name to its published id and parent id."""
    _fake_database(monkeypatch, products)
    out = tmp_path / name
    asyncio.run(build(out, SelectionRules(), "s" * 32, ReleaseMetadata()))
    return {row["name"]: (row["id"], row["parent_id"]) for row in read_parquet(out / "records.parquet")}


def test_stable_id_survives_a_later_release_with_an_added_product(tmp_path, monkeypatch) -> None:
    """A record keeps its id when a later release adds a product.

    Downstream splits hash on these ids, so a renumbered record would move between splits.
    The added product sorts first by name, so numbering by name changes ids between the two
    builds. Numbering by load order would not, because the new product loads last; the gaps
    in the primary keys catch that instead, through the check against the database ids.
    """
    database = [
        _db_product(4, "Drill"),
        _db_product(9, "Sander"),
        _db_product(15, "Sander motor", parent_id=9),
    ]
    first = _built_ids(tmp_path, "release-1", monkeypatch, database)

    database.append(_db_product(22, "Angle grinder"))
    second = _built_ids(tmp_path, "release-2", monkeypatch, database)

    assert {name: second[name] for name in first} == first
    # This line catches numbering by load order, which the comparison above cannot see.
    assert first == {"Drill": (4, None), "Sander": (9, None), "Sander motor": (15, 9)}
    assert second["Angle grinder"] == (22, None)


def test_a_release_of_150_images_stays_within_zenodos_file_limit(tmp_path, monkeypatch) -> None:
    """Zenodo takes at most 100 files per record, and a lab release holds thousands of photos."""
    stored = tmp_path / "stored"
    stored.mkdir()
    # A 10 x 15 grid of colours, far enough apart that no two photos encode to the same bytes.
    colours = [(red * 25, green * 16, 60) for green in range(15) for red in range(10)]
    images = {
        image_id: _write_jpeg(stored / f"photo-{image_id}.jpg", {0x010F: "Canon"}, colour=colour)
        for image_id, colour in enumerate(colours)
    }
    _fake_database(monkeypatch, [_db_product(4, "Drill")], images)
    out = tmp_path / "release"

    asyncio.run(build(out, SelectionRules(), "s" * 32, ReleaseMetadata()))

    assert len(read_csv(out / "manifest.csv")) == 150
    assert len([*iter_archive_files(out), out / CHECKSUM_FILE]) <= 100


### Inventory ###
def _product(**overrides: Any) -> dict[str, Any]:
    """Return one product row as collect_inventory reads it."""
    return {
        "id": 1,
        "parent_id": None,
        "brand": "Makita",
        "model": "HR2470",
        "description": "a rotary hammer",
        "product_type_id": 5,
        "weight_g": 900.0,
        "height_cm": 20.0,
        "width_cm": 8.0,
        "depth_cm": 6.0,
    } | overrides


def test_summarise_owner_splits_base_products_from_components() -> None:
    """Record counts are reported split, because the two carry different completeness."""
    row = summarise_owner("lab", 2, [_product(id=1), _product(id=2, parent_id=1)], set())
    assert row["base_products"] == 1
    assert row["components"] == 1
    assert row["records"] == 2


def test_summarise_owner_reports_product_completeness() -> None:
    """Product-level brand, model and description presence is what the paper cites."""
    products = [_product(id=1), _product(id=2, brand=None, model=None, description=None)]
    row = summarise_owner("lab", 2, products, set())
    assert row["brand_pct"] == "50.0"
    assert row["model_pct"] == "50.0"
    assert row["description_pct"] == "50.0"


def test_summarise_owner_reports_component_completeness() -> None:
    """Component-level type, mass, geometry and direct image linkage, likewise."""
    components = [
        _product(id=2, parent_id=1),
        _product(id=3, parent_id=1, product_type_id=None, weight_g=None, depth_cm=None),
    ]
    row = summarise_owner("lab", 2, components, {2})
    assert row["component_type_pct"] == "50.0"
    assert row["component_mass_pct"] == "50.0"
    assert row["component_geometry_pct"] == "50.0"
    assert row["component_image_pct"] == "50.0"


def test_summarise_owner_marks_a_shared_account() -> None:
    """The inventory still lists demo, clearly marked, because the paper counts its records."""
    assert summarise_owner("demo", None, [_product()], set())["shared"] == "yes"
    assert summarise_owner("lab", 2, [_product()], set())["shared"] == "no"


def test_summarise_owner_reports_terms_acceptance() -> None:
    """Whether an account accepted the terms, and at which version, is part of the picture."""
    assert summarise_owner("lab", 3, [_product()], set())["terms_version"] == 3
    assert summarise_owner("demo", None, [_product()], set())["terms_version"] == ""


def test_completeness_is_blank_rather_than_zero_when_there_is_nothing_to_divide() -> None:
    """An account with no components has no component completeness, which is not 0%."""
    row = summarise_owner("lab", 2, [_product()], set())
    assert row["component_type_pct"] == ""


def test_inventory_csv_lists_a_shared_account_alongside_the_others() -> None:
    """Excluding demo from the report would defeat the point of having one."""
    rows = [summarise_owner("demo", None, [_product()], set()), summarise_owner("lab", 2, [_product(id=9)], set())]
    report = render_inventory_csv(rows)
    assert report.splitlines()[0] == ",".join(INVENTORY_HEADER)
    assert "demo,yes," in report
    assert "lab,no," in report


def test_inventory_flag_needs_no_owner_and_no_salt() -> None:
    """The report is read-only scoping: requiring a selection or a salt would defeat it."""
    args = parse_args(["--inventory"])
    assert args.inventory is True
    assert args.owner is None
    assert args.pseudonym_salt is None


def test_owner_is_optional_because_consent_decides_scope() -> None:
    """Scope comes from terms acceptance; --owner only narrows within it."""
    assert parse_args(["--out", "x"]).owner is None


def test_inventory_writes_no_archive(tmp_path, monkeypatch) -> None:
    """--inventory must produce a report and nothing else: no records, no images."""
    out = tmp_path / "release"
    destination = tmp_path / "inventory.csv"
    monkeypatch.setattr(
        "scripts.build_dataset_release._read_inventory",
        _fake_read_inventory,
    )
    inventory(destination)
    assert destination.is_file()
    assert "demo,yes," in destination.read_text(encoding="utf-8")
    assert not out.exists()
    assert list(tmp_path.iterdir()) == [destination]


@pytest.mark.parametrize(
    "argv",
    [
        ["--doi", "https://doi.org/10.5281/zenodo.1234567", "--software-doi", "10.5281/zenodo.111"],
        ["--doi", "10.5281/zenodo.1234567", "--software-doi", "zenodo.111"],
        ["--doi", "10.5281/zenodo.1234567", "--software-doi", "10.5281/zenodo.xxxxxxx"],
    ],
    ids=["doi-url-form", "software-doi-junk", "software-doi-lowercase-placeholder"],
)
def test_main_refuses_a_bad_doi_before_the_build_starts(argv, monkeypatch) -> None:
    """A DOI ends up in every release file, so a malformed one stops the build before any work."""

    def reached(*_args: object) -> str:
        msg = "the build started"
        raise AssertionError(msg)

    monkeypatch.setattr(release, "read_pseudonym_salt", reached)
    monkeypatch.setattr("sys.argv", ["build_dataset_release", *argv])
    with pytest.raises(SystemExit, match=r"DOI|--software-doi"):
        release.main()


async def _fake_read_inventory(_rules: SelectionRules = SelectionRules()) -> list[dict[str, Any]]:  # noqa: B008
    """Stand in for the database read so the inventory path can be exercised offline."""
    return [summarise_owner("demo", None, [_product()], set())]


### Collective contributor attribution ###
def _contributors(**overrides: Any) -> str:
    """Render CONTRIBUTORS.md with two contributor codes."""
    return render_contributors(ReleaseMetadata(**overrides), {"owner-aaa": 12, "owner-bbb": 3})


def test_contributors_states_credit_is_collective() -> None:
    """Under CC BY the reuser credits the release, not each person who worked on it."""
    contributors = " ".join(_contributors().split())
    assert "credited collectively" in contributors
    assert "a reuser credits the release, not each person who worked on it" in contributors


def test_contributors_names_no_individual_contributor() -> None:
    """A release that pseudonymises everyone must not then name one of them."""
    assert "Imiolek" not in _contributors()


def test_contributors_promises_no_opt_in_naming() -> None:
    """The opt-in is gone from the platform; no generated text may still offer it."""
    contributors = _contributors().lower()
    assert "opt" not in contributors
    assert "on request" not in contributors


def test_contributors_lists_codes_with_record_counts() -> None:
    """The codes and counts are what a contributor-level split needs, so they stay."""
    contributors = _contributors()
    assert "| `owner-aaa` | 12 |" in contributors
    assert "| `owner-bbb` | 3 |" in contributors


def test_contributors_explains_the_codes_are_stable_and_unresolvable() -> None:
    """Both properties matter: stable enough to group by, not enough to identify."""
    contributors = " ".join(_contributors().split())
    assert "stable across releases" in contributors
    assert "No code resolves to a person in the released data." in contributors


def test_named_credit_appears_in_the_dataset_citation_file() -> None:
    """Named credit is editorial release metadata, and CITATION.cff is where it lives."""
    cff = render_citation_cff(ReleaseMetadata())
    assert 'family-names: "Imiolek"' in cff
    assert 'given-names: "Oskar"' in cff


def test_named_credit_is_a_build_parameter_not_a_database_flag() -> None:
    """Who is named is decided when the release is cut, so it has to be overridable."""
    cff = render_citation_cff(ReleaseMetadata(named_lab_contributors=("Ada Lovelace",)))
    assert 'family-names: "Lovelace"' in cff
    assert "Imiolek" not in cff


def test_naming_nobody_is_allowed() -> None:
    """A release may credit no lab contributor at all; only the dataset authors remain."""
    cff = render_citation_cff(ReleaseMetadata(named_lab_contributors=()))
    assert "Imiolek" not in cff
    assert 'family-names: "Donati"' in cff


def test_croissant_usage_info_states_collective_credit() -> None:
    """Machine consumers should read the same attribution model as human ones."""
    assert "credited collectively rather than individually" in _croissant()["usageInfo"]


### Consent decides scope ###
def _owner(username: str, terms_version: int | None = MINIMUM_RELEASE_TERMS_VERSION) -> dict[str, Any]:
    """Return one account as the selection pass reads it."""
    return {"username": username, "terms_version": terms_version}


def _rec(
    record_id: int, owner_id: str = "u1", parent_id: int | None = None, name: str = "Cordless drill"
) -> dict[str, Any]:
    """Return one product row as the selection pass reads it."""
    return {"id": record_id, "owner_id": owner_id, "parent_id": parent_id, "name": name}


def test_release_scope_never_reads_the_platforms_current_terms_version() -> None:
    """The threshold must not be derived from CURRENT_TERMS_VERSION.

    A source-level check on purpose: the two constants are equal today, so no behavioural
    test can tell them apart. The damage only appears the day the terms are revised, when a
    threshold tied to the current version would drop every record whose owner had not yet
    re-accepted, an empty release that looks like a working one.

    The threshold now lives in ``app.api.auth.terms`` because the in-app acceptance
    prompt keys on it too, so this also pins that it is imported rather than
    re-declared here: a local copy would drift from the prompt, and the two
    disagreeing is the failure this guards.
    """
    # Comments stripped: the script explains the distinction in prose, and that mention is
    # documentation, not a dependency.
    code = re.sub(r"#.*", "", Path(release.__file__).read_text(encoding="utf-8"))
    assert "CURRENT_TERMS_VERSION" not in code
    assert "from app.api.auth.terms import MINIMUM_RELEASE_TERMS_VERSION" in code
    assert not re.search(r"^MINIMUM_RELEASE_TERMS_VERSION\s*=", code, re.MULTILINE)
    assert release.MINIMUM_RELEASE_TERMS_VERSION == terms.MINIMUM_RELEASE_TERMS_VERSION


def test_a_later_terms_acceptance_stays_in_scope() -> None:
    """The behavioural half: a contributor who accepted a revision is still included."""
    owners = {"u1": _owner("lab", MINIMUM_RELEASE_TERMS_VERSION + 3)}
    kept, excluded = select_records([_rec(1)], owners, SelectionRules())
    assert [row["id"] for row in kept] == [1]
    assert excluded == []


def test_consent_requires_the_minimum_version_or_later() -> None:
    """Acceptance of a later revision still grants the release licence."""
    assert has_release_consent(MINIMUM_RELEASE_TERMS_VERSION) is True
    assert has_release_consent(MINIMUM_RELEASE_TERMS_VERSION + 5) is True
    assert has_release_consent(MINIMUM_RELEASE_TERMS_VERSION - 1) is False
    assert has_release_consent(None) is False


def test_records_of_a_consenting_owner_are_in_scope_by_default() -> None:
    """No --owner list needed: consent is the selector."""
    kept, excluded = select_records([_rec(1)], {"u1": _owner("lab")}, SelectionRules())
    assert [row["id"] for row in kept] == [1]
    assert excluded == []


def test_records_of_a_non_consenting_owner_are_excluded() -> None:
    """A record whose owner never accepted the terms carries no publication licence."""
    kept, excluded = select_records([_rec(1)], {"u1": _owner("lab", None)}, SelectionRules())
    assert kept == []
    assert excluded[0]["rule"] == "no-terms-acceptance"


def test_owner_narrows_within_the_consenting_set() -> None:
    """--owner restricts; it never widens scope past consent."""
    owners = {"u1": _owner("lab"), "u2": _owner("other")}
    records = [_rec(1, "u1"), _rec(2, "u2")]
    kept, excluded = select_records(records, owners, SelectionRules(owner_usernames=frozenset({"lab"})))
    assert [row["id"] for row in kept] == [1]
    assert excluded[0]["rule"] == "not-in-owner-selection"


def test_check_owner_selection_rejects_a_non_consenting_account() -> None:
    """Naming an account that never accepted must fail, not build an empty release."""
    owners = {"u1": _owner("nope", None)}
    with pytest.raises(SystemExit, match="have not accepted the contributor terms"):
        check_owner_selection(SelectionRules(owner_usernames=frozenset({"nope"})), owners)


def test_check_owner_selection_names_the_offending_account() -> None:
    """The error has to say which account, or it is not actionable."""
    with pytest.raises(SystemExit, match="nope"):
        check_owner_selection(SelectionRules(owner_usernames=frozenset({"nope"})), {"u1": _owner("nope", None)})


def test_check_owner_selection_rejects_an_unknown_account() -> None:
    """A typo in --owner must not silently select nothing."""
    with pytest.raises(SystemExit, match="No such account"):
        check_owner_selection(SelectionRules(owner_usernames=frozenset({"ghost"})), {"u1": _owner("lab")})


def test_check_owner_selection_accepts_a_consenting_account() -> None:
    """The normal case stays quiet."""
    assert check_owner_selection(SelectionRules(owner_usernames=frozenset({"lab"})), {"u1": _owner("lab")}) is None


### Exclusion overrides ###
def test_exclude_owner_drops_that_accounts_records() -> None:
    """An explicit owner exclusion beats consent."""
    owners = {"u1": _owner("lab"), "u2": _owner("other")}
    kept, excluded = select_records(
        [_rec(1, "u1"), _rec(2, "u2")], owners, SelectionRules(excluded_owner_usernames=frozenset({"other"}))
    )
    assert [row["id"] for row in kept] == [1]
    assert excluded[0]["rule"] == "excluded-owner"


def test_exclude_product_drops_the_whole_subtree() -> None:
    """Keeping a component whose parent is gone would leave a dangling parent_id."""
    records = [_rec(1), _rec(2, parent_id=1), _rec(3, parent_id=2)]
    kept, excluded = select_records(records, {"u1": _owner("lab")}, SelectionRules(excluded_product_ids=frozenset({1})))
    assert kept == []
    assert {entry["id"]: entry["rule"] for entry in excluded} == {
        1: "excluded-product",
        2: "ancestor-excluded",
        3: "ancestor-excluded",
    }


def test_excluding_a_component_keeps_its_ancestors() -> None:
    """Exclusion runs down the tree, never up."""
    records = [_rec(1), _rec(2, parent_id=1), _rec(3, parent_id=2)]
    kept, excluded = select_records(records, {"u1": _owner("lab")}, SelectionRules(excluded_product_ids=frozenset({2})))
    assert [row["id"] for row in kept] == [1]
    assert {entry["id"] for entry in excluded} == {2, 3}


def test_an_excluded_sibling_does_not_shield_the_next_one() -> None:
    """A child excluded on its own merits must not stop the walk over its siblings."""
    records = [_rec(1), _rec(2, parent_id=1), _rec(3, parent_id=1)]
    rules = SelectionRules(excluded_product_ids=frozenset({1, 2}))
    kept, excluded = select_records(records, {"u1": _owner("lab")}, rules)
    assert kept == []
    assert {entry["id"]: entry["rule"] for entry in excluded} == {
        1: "excluded-product",
        2: "excluded-product",
        3: "ancestor-excluded",
    }


def test_exclusion_entries_name_the_owner_and_the_reason() -> None:
    """The exclusion extract is what a person reviews, so every field of every entry counts.

    Covers an owner missing from the account map and one with no username: both show as
    an empty owner, never as a crash or a placeholder.
    """
    owners = {
        "u1": _owner("lab"),
        "u2": _owner("other", None),
        "u3": {"username": None, "terms_version": MINIMUM_RELEASE_TERMS_VERSION},
    }
    records = [_rec(1, "u2"), _rec(2, "u1", parent_id=1), _rec(3, "ghost"), _rec(4, "u3", parent_id=3)]
    kept, excluded = select_records(records, owners, SelectionRules())
    assert kept == []
    assert excluded == [
        {
            "id": 1,
            "name": "Cordless drill",
            "owner": "other",
            "rule": "no-terms-acceptance",
            "detail": "owner other has not accepted the terms",
        },
        {"id": 2, "name": "Cordless drill", "owner": "lab", "rule": "ancestor-excluded", "detail": "parent 1"},
        {
            "id": 3,
            "name": "Cordless drill",
            "owner": "",
            "rule": "no-terms-acceptance",
            "detail": "owner ghost has not accepted the terms",
        },
        {"id": 4, "name": "Cordless drill", "owner": "", "rule": "ancestor-excluded", "detail": "parent 3"},
    ]


### Name filtering ###
@pytest.mark.parametrize("name", ["Test drill", "test drill", "Drill test", "TEST", "test-rig", "Dummy product"])
def test_scratch_names_are_excluded(name) -> None:
    """A configured word at either end of the name marks the record as scratch work."""
    assert matched_name_word(name, DEFAULT_EXCLUDED_NAME_WORDS) is not None


@pytest.mark.parametrize(
    "name", ["Contest winner", "Testa saw", "Detest", "Attest", "Protest banner", "Temperature probe"]
)
def test_near_miss_names_are_kept(name) -> None:
    """A substring match here would silently delete plausible products from the release."""
    assert matched_name_word(name, DEFAULT_EXCLUDED_NAME_WORDS) is None


def test_name_filter_excludes_descendants_of_a_matched_record() -> None:
    """A scratch base product takes its components with it."""
    records = [_rec(1, name="Test rig"), _rec(2, parent_id=1)]
    kept, excluded = select_records(records, {"u1": _owner("lab")}, SelectionRules())
    assert kept == []
    assert [entry["rule"] for entry in excluded] == ["excluded-name-word", "ancestor-excluded"]


def test_name_filter_can_be_switched_off() -> None:
    """A run may keep scratch-looking names deliberately."""
    kept, _ = select_records(
        [_rec(1, name="Test drill")], {"u1": _owner("lab")}, SelectionRules(excluded_name_words=frozenset())
    )
    assert [row["id"] for row in kept] == [1]


def test_extra_name_words_add_to_the_defaults() -> None:
    """--exclude-name-word extends the list rather than replacing it."""
    rules = selection_rules(parse_args(["--exclude-name-word", "prototype"]))
    assert "prototype" in rules.excluded_name_words
    assert "test" in rules.excluded_name_words


def test_no_name_filter_flag_empties_the_word_list() -> None:
    """The off switch has to actually clear the words, not just skip one of them."""
    assert selection_rules(parse_args(["--no-name-filter"])).excluded_name_words == frozenset()


def test_selection_rules_carry_every_exclusion_flag() -> None:
    """Each CLI exclusion reaches the rules object it is supposed to populate."""
    rules = selection_rules(
        parse_args(["--owner", "lab", "--exclude-owner", "bob", "--exclude-product", "7", "--exclude-product", "9"])
    )
    assert rules.owner_usernames == frozenset({"lab"})
    assert rules.excluded_owner_usernames == frozenset({"bob"})
    assert rules.excluded_product_ids == frozenset({7, 9})


### Nothing disappears silently ###
def test_every_exclusion_carries_its_rule_and_name() -> None:
    """A maintainer has to be able to see what went and why."""
    kept, excluded = select_records([_rec(1, name="Test rig")], {"u1": _owner("lab")}, SelectionRules())
    assert kept == []
    assert set(EXCLUSION_HEADER) <= set(excluded[0])
    assert excluded[0]["name"] == "Test rig"
    assert excluded[0]["detail"] == "test"


def test_exclusion_tally_is_logged_per_rule(caplog) -> None:
    """The build reports how many records each rule removed."""
    _, excluded = select_records(
        [_rec(1, name="Test rig"), _rec(2, "u2")], {"u1": _owner("lab"), "u2": _owner("other", None)}, SelectionRules()
    )
    with caplog.at_level(logging.INFO):
        log_exclusion_tally(excluded)
    assert "Excluded 2 record(s)" in caplog.text
    assert "excluded-name-word" in caplog.text
    assert "no-terms-acceptance" in caplog.text


def test_review_extract_lists_every_excluded_record(tmp_path) -> None:
    """The exclusion list lands in review/, outside the published archive."""
    root = tmp_path / "release"
    root.mkdir()
    zipfile.ZipFile(root / IMAGES_ARCHIVE, "w").close()
    _, excluded = select_records([_rec(1, name="Test rig")], {"u1": _owner("lab")}, SelectionRules())
    write_review_extracts(root, [], [], excluded)
    extract = root / REVIEW_DIR / "excluded-records.csv"
    assert extract.is_file()
    assert "excluded-name-word" in extract.read_text(encoding="utf-8")
    assert extract not in list(iter_archive_files(root))


def test_inventory_reports_scope_and_exclusions() -> None:
    """A filter is checkable before a build, not discoverable afterwards."""
    assert "in_scope" in INVENTORY_HEADER
    assert "excluded" in INVENTORY_HEADER
    assert "consenting" in INVENTORY_HEADER


def test_inventory_counts_match_the_selection() -> None:
    """The inventory's in-scope count is the same decision the build makes."""
    products = [_product(id=1), _product(id=2, name="Test rig")]
    row = summarise_owner("lab", 1, products, set(), in_scope_ids={1})
    assert row["records"] == 2
    assert row["in_scope"] == 1
    assert row["excluded"] == 1
    assert row["consenting"] == "yes"


def test_export_images_copies_local_files_and_skips_remote_ones(tmp_path, monkeypatch) -> None:
    """Images are read from their local storage path; one with no local path is skipped."""
    source = tmp_path / "stored.png"
    PILImage.new("RGB", (4, 3)).save(source)
    local = SimpleNamespace(id=1, filename="photo.PNG", parent_id=7)
    remote = SimpleNamespace(id=2, filename="remote.png", parent_id=7)
    monkeypatch.setattr(release, "stored_file_path", lambda image: source if image is local else None)
    result = MagicMock()
    result.scalars.return_value.all.return_value = [local, remote]
    session = MagicMock()
    session.execute = AsyncMock(return_value=result)

    archive = tmp_path / IMAGES_ARCHIVE
    manifest = asyncio.run(release.export_images(session, {7}, archive))

    assert len(manifest) == 1
    assert manifest[0]["record_id"] == 7
    assert (manifest[0]["width"], manifest[0]["height"]) == (4, 3)
    with zipfile.ZipFile(archive) as bundle:
        assert bundle.read(manifest[0]["file"]) == source.read_bytes()


def test_export_images_writes_the_same_archive_twice(tmp_path, monkeypatch) -> None:
    """The same images give the same archive bytes, so a rebuilt release keeps its checksums."""
    source = tmp_path / "stored.jpg"
    _write_jpeg(source)
    image = SimpleNamespace(id=1, filename="photo.jpg", parent_id=7)
    monkeypatch.setattr(release, "stored_file_path", lambda _image: source)
    result = MagicMock()
    result.scalars.return_value.all.return_value = [image]
    session = MagicMock()
    session.execute = AsyncMock(return_value=result)

    asyncio.run(release.export_images(session, {7}, tmp_path / "first.zip"))
    asyncio.run(release.export_images(session, {7}, tmp_path / "second.zip"))

    assert file_sha256(tmp_path / "first.zip") == file_sha256(tmp_path / "second.zip")


def test_dataset_citation_names_the_software_it_was_exported_from() -> None:
    """The dataset's software reference uses the software's own title, not the dataset title."""
    cff = yaml.safe_load(render_citation_cff(ReleaseMetadata()))
    software = cff["references"][0]
    assert software["type"] == "software"
    assert software["title"] == ReleaseMetadata().software_title
    assert "Teardown Dataset" not in software["title"]


### Properties of the irreversible steps ###
# A published release cannot be recalled, so these steps get generated inputs on top of the
# examples above. Example counts stay small to keep the unit suite fast.
_PROPERTY_SETTINGS = settings(max_examples=25, deadline=None, suppress_health_check=[HealthCheck.too_slow])

# Letters only, so generated text cannot spell an email or IP address that verify() rejects.
_WORDS = st.text(alphabet=st.characters(categories=["L"]), min_size=1, max_size=12)
_OWNER_IDS = ("u1", "u2", "u3")


@st.composite
def _record_forests(draw: st.DrawFn) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]], SelectionRules]:
    """Draw records whose parents come earlier in the list, their owners, and a set of rules."""
    count = draw(st.integers(min_value=0, max_value=12))
    names = st.one_of(_WORDS, st.sampled_from(sorted(DEFAULT_EXCLUDED_NAME_WORDS)).map(lambda word: f"{word} rig"))
    records = [
        {
            "id": record_id,
            "owner_id": draw(st.sampled_from(_OWNER_IDS)),
            "parent_id": draw(st.one_of(st.none(), st.integers(1, record_id - 1))) if record_id > 1 else None,
            "name": draw(names),
        }
        for record_id in range(1, count + 1)
    ]
    terms_versions = st.sampled_from(
        [None, MINIMUM_RELEASE_TERMS_VERSION - 1, MINIMUM_RELEASE_TERMS_VERSION, MINIMUM_RELEASE_TERMS_VERSION + 1]
    )
    usernames = st.sampled_from(["lab", "other", "third", *sorted(SHARED_ACCOUNTS)])
    owners = {owner_id: _owner(draw(usernames), draw(terms_versions)) for owner_id in _OWNER_IDS}
    rules = SelectionRules(
        excluded_owner_usernames=draw(st.frozensets(st.sampled_from(["lab", "other"]), max_size=1)),
        excluded_product_ids=draw(st.frozensets(st.integers(1, max(count, 1)), max_size=2)),
    )
    return records, owners, rules


@given(_record_forests())
@_PROPERTY_SETTINGS
def test_property_selection_partitions_records_and_keeps_only_whole_consenting_trees(forest) -> None:
    """Every record is kept or dropped, never both, and nothing kept outlives its consent or its parent."""
    records, owners, rules = forest
    kept, excluded = select_records(records, owners, rules)
    kept_ids = [row["id"] for row in kept]
    excluded_ids = [row["id"] for row in excluded]

    assert sorted(kept_ids + excluded_ids) == [row["id"] for row in records]
    assert not set(kept_ids) & set(excluded_ids)
    for row in kept:
        assert has_release_consent(owners[row["owner_id"]]["terms_version"])
        assert release._direct_exclusion(row, owners[row["owner_id"]], rules) is None
        # Parents are kept or dropped as a whole, so a kept parent rules out a dropped ancestor.
        assert row["parent_id"] is None or row["parent_id"] in kept_ids


_INT64 = st.integers(min_value=-(2**63), max_value=2**63 - 1)


def _arrow_values(arrow_type: pa.DataType) -> st.SearchStrategy[Any]:
    """Return a strategy for values a column of *arrow_type* holds."""
    if pa.types.is_list(arrow_type):
        return st.lists(st.one_of(st.none(), _arrow_values(arrow_type.value_type)), max_size=4)
    if pa.types.is_int64(arrow_type):
        return _INT64
    if pa.types.is_float64(arrow_type):
        return st.floats(allow_nan=False)
    if pa.types.is_boolean(arrow_type):
        return st.booleans()
    if pa.types.is_timestamp(arrow_type):
        return st.datetimes(timezones=st.just(UTC))
    return st.text()


def _rows(schema: pa.Schema) -> st.SearchStrategy[list[dict[str, Any]]]:
    """Return a strategy for row lists that fit *schema*, nulls only where it allows them."""
    columns = {
        field.name: st.one_of(st.none(), _arrow_values(field.type)) if field.nullable else _arrow_values(field.type)
        for field in schema
    }
    return st.lists(st.fixed_dictionaries(columns), max_size=5)


def _as_written(row: dict[str, Any], schema: pa.Schema) -> dict[str, Any]:
    """Return *row* as write_parquet stores it: list cells sorted, nulls last."""
    return {
        field.name: sorted(item for item in row[field.name] if item is not None) + [None] * row[field.name].count(None)
        if isinstance(row[field.name], list)
        else row[field.name]
        for field in schema
    }


def test_as_written_sorts_falsy_and_null_list_items() -> None:
    """Zero sorts with the other ints and nulls go last, as write_parquet stores them."""
    schema = pa.schema([pa.field("ids", pa.list_(pa.int64()))])
    assert _as_written({"ids": [3, None, 0, 1]}, schema) == {"ids": [0, 1, 3, None]}


@pytest.mark.parametrize("table", RELEASE_TABLES, ids=lambda table: table.path)
@given(data=st.data())
@_PROPERTY_SETTINGS
def test_property_parquet_round_trips_every_release_table(table, data) -> None:
    """Reading a release table back returns the rows written, for every declared schema."""
    rows = data.draw(_rows(table.schema))
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "table.parquet"
        write_parquet(path, table.schema, rows)
        assert read_parquet(path) == [_as_written(row, table.schema) for row in rows]


# No path separators or line breaks: sha256sum escapes those and the release never ships them.
_FILE_NAMES = st.text(
    alphabet=st.one_of(st.characters(categories=["L", "N"]), st.sampled_from(" ._-")), min_size=1, max_size=16
).filter(lambda name: name not in {".", "..", CHECKSUM_FILE})


@given(
    files=st.dictionaries(
        st.tuples(st.sampled_from(["", "images", "reference", "nested/dir"]), _FILE_NAMES), st.binary(), max_size=6
    )
)
@_PROPERTY_SETTINGS
def test_property_parse_checksums_inverts_write_checksums(files) -> None:
    """Every published file reads back from SHA256SUMS under its own path and digest."""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        expected = {}
        for (folder, name), content in files.items():
            path = root / folder / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)
            expected[path.relative_to(root).as_posix()] = hashlib.sha256(content).hexdigest()
        write_checksums(root)
        assert parse_checksums((root / CHECKSUM_FILE).read_text(encoding="utf-8")) == expected


@st.composite
def _builds(draw: st.DrawFn) -> dict[str, Any]:
    """Draw the inputs of a small release whose foreign keys all resolve."""
    records, owners, rules = draw(_record_forests())
    kept, _ = select_records(records, owners, rules)
    product_types = [{"id": type_id, "name": draw(_WORDS)} for type_id in range(1, draw(st.integers(1, 3)) + 1)]
    materials = [{"id": material_id, "name": draw(_WORDS)} for material_id in range(1, draw(st.integers(1, 3)) + 1)]
    # Hypothesis takes naive bounds and attaches the zone itself.
    start, end = datetime(2020, 1, 1), datetime(2030, 1, 1)  # noqa: DTZ001
    moments = st.datetimes(min_value=start, max_value=end, timezones=st.just(UTC))
    rows = [
        _record(
            id=row["id"],
            parent_id=row["parent_id"],
            name=row["name"],
            owner_pseudonym=pseudonymise(row["owner_id"], "s" * 32),
            product_type_id=draw(st.one_of(st.none(), st.sampled_from([pt["id"] for pt in product_types]))),
            weight_g=draw(st.one_of(st.none(), st.floats(0, 1e6))),
            created_at=draw(moments),
        )
        for row in kept
    ]
    record_ids = [row["id"] for row in rows]
    lines = (
        draw(
            st.lists(
                st.fixed_dictionaries(
                    {
                        "product_id": st.sampled_from(record_ids),
                        "material_id": st.sampled_from([m["id"] for m in materials]),
                        "quantity": st.floats(0, 1e3),
                        "unit": st.just("kg"),
                    }
                ),
                max_size=4,
            )
        )
        if record_ids
        else []
    )
    photographed = draw(st.lists(st.sampled_from(record_ids), max_size=2)) if record_ids else []
    return {
        "records": rows,
        "record_materials": lines,
        "product_types": product_types,
        "materials": materials,
        "photographed": photographed,
    }


def _write_build(root: Path, build: dict[str, Any]) -> None:
    """Write *build* the way _build() does, short of the database."""
    records = build["records"]
    write_parquet(root / "records.parquet", RECORDS_SCHEMA, records)
    write_parquet(root / "record_materials.parquet", RECORD_MATERIALS_SCHEMA, build["record_materials"])
    manifest = []
    with zipfile.ZipFile(root / IMAGES_ARCHIVE, "w") as bundle:
        for index, record_id in enumerate(build["photographed"]):
            image = _write_jpeg(root / f"{index}.jpg")
            # Identical photos share one member, as export_images() stores them.
            name = _member(image)
            if name not in bundle.namelist():
                bundle.write(image, name)
            manifest.append([name, record_id, file_sha256(image), 64, 48, image.stat().st_size, "JPEG"])
            image.unlink()
    write_csv(root / "manifest.csv", ["file", "record_id", "sha256", "width", "height", "bytes", "format"], manifest)
    reference = root / "reference"
    write_parquet(
        reference / "taxonomies.parquet", TAXONOMIES_SCHEMA, [{"id": 1, "name": "T", "domains": ["products"]}]
    )
    write_parquet(reference / "categories.parquet", CATEGORIES_SCHEMA, [{"id": 1, "name": "C", "taxonomy_id": 1}])
    write_parquet(reference / "materials.parquet", MATERIALS_SCHEMA, build["materials"])
    write_parquet(reference / "product_types.parquet", PRODUCT_TYPES_SCHEMA, build["product_types"])
    write_parquet(reference / "units.parquet", UNITS_SCHEMA, [{"name": "kilogram", "symbol": "kg"}])
    write_parquet(reference / "category_material_links.parquet", CATEGORY_MATERIAL_LINKS_SCHEMA, [])
    write_parquet(reference / "category_product_type_links.parquet", CATEGORY_PRODUCT_TYPE_LINKS_SCHEMA, [])

    labels = {row["id"]: product_type_label(row["name"], None) for row in build["product_types"]}
    classes, untyped = tally_product_classes(records, labels)
    created = [row["created_at"] for row in records]
    stats = BuildStats(
        records=len(records),
        images=len(manifest),
        owners=len({row["owner_pseudonym"] for row in records}),
        collection_start=min(created, default=None),
        collection_end=max(created, default=None),
    )
    meta = ReleaseMetadata(product_classes=classes, untyped_products=untyped)
    write_artefacts(root, meta, stats, Counter(row["owner_pseudonym"] for row in records))
    write_checksums(root)


@given(_builds())
@_PROPERTY_SETTINGS
def test_property_verify_passes_on_any_generated_build(build) -> None:
    """A build whose references all resolve must verify clean, whatever the data holds."""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        _write_build(root, build)
        assert verify(root) == []

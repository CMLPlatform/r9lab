"""Index normalized product model codes without blocking writes.

Revision ID: e76fa9b901dc
Revises: f02c6fbe82cb
Create Date: 2026-12-03

"""

import sqlalchemy as sa
from alembic import op

revision = "e76fa9b901dc"
down_revision = "f02c6fbe82cb"
branch_labels = None
depends_on = None

ROLLBACK_SAFE = True

_INDEX = "product_lookup_keys_idx"


def upgrade() -> None:
    """Build the index concurrently, or adopt an already completed build."""
    existing = (
        op.get_bind()
        .execute(
            sa.text(
                "SELECT indisvalid FROM pg_index"
                " WHERE indrelid = 'public.product'::regclass AND indexrelid = to_regclass(:index)"
            ),
            {"index": f"public.{_INDEX}"},
        )
        .scalar()
    )
    if existing is True:
        return

    # Concurrent DDL commits before the revision stamp. Keep it separate from
    # the lookup functions, and replace any INVALID index left by a failed build.
    with op.get_context().autocommit_block():
        if existing is False:
            op.drop_index(_INDEX, table_name="product", schema="public", postgresql_concurrently=True)
        op.create_index(
            _INDEX,
            "product",
            [sa.text("public.r9lab_product_lookup_keys(brand, model)")],
            schema="public",
            postgresql_using="gin",
            postgresql_concurrently=True,
        )


def downgrade() -> None:
    """Drop the index without blocking access to products."""
    with op.get_context().autocommit_block():
        op.drop_index(_INDEX, table_name="product", schema="public", postgresql_concurrently=True, if_exists=True)

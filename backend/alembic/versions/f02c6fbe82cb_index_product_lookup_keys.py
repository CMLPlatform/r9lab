"""Index normalized product model codes, both alone and with the brand.

Revision ID: f02c6fbe82cb
Revises: 6e2b9d4a1c83
Create Date: 2026-12-03

"""

import sqlalchemy as sa
from alembic import op

revision = "f02c6fbe82cb"
down_revision = "6e2b9d4a1c83"
branch_labels = None
depends_on = None

ROLLBACK_SAFE = True


def upgrade() -> None:
    """Make exact model lookup an indexed alternative to full-text search."""
    op.execute(
        """
        CREATE FUNCTION public.r9lab_product_lookup_key(value text) RETURNS text
        LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
        RETURN nullif(regexp_replace(lower(value), '[[:space:]\u2010\u2011\u2013-]+', '', 'g'), '')
        """
    )
    op.execute(
        """
        CREATE FUNCTION public.r9lab_product_lookup_keys(brand text, model text) RETURNS text[]
        LANGUAGE sql IMMUTABLE PARALLEL SAFE
        RETURN ARRAY[
            public.r9lab_product_lookup_key(model),
            public.r9lab_product_lookup_key(coalesce(brand, '') || ' ' || model)
        ]
        """
    )
    op.create_index(
        "product_lookup_keys_idx",
        "product",
        [sa.text("public.r9lab_product_lookup_keys(brand, model)")],
        postgresql_using="gin",
    )


def downgrade() -> None:
    """Remove only the index and its normalizing functions."""
    op.drop_index("product_lookup_keys_idx", table_name="product")
    op.execute("DROP FUNCTION public.r9lab_product_lookup_keys(text, text)")
    op.execute("DROP FUNCTION public.r9lab_product_lookup_key(text)")

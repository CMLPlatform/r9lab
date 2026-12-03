"""Add helpers for matching product model codes.

Revision ID: f02c6fbe82cb
Revises: 6e2b9d4a1c83
Create Date: 2026-12-03

"""

from alembic import op

revision = "f02c6fbe82cb"
down_revision = "6e2b9d4a1c83"
branch_labels = None
depends_on = None

ROLLBACK_SAFE = True


def upgrade() -> None:
    """Define the normalization shared by product lookup and its index."""
    op.execute(
        """
        CREATE FUNCTION public.r9lab_product_lookup_key(value text) RETURNS text
        LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
        RETURN nullif(regexp_replace(lower(normalize(value)), '[[:space:]\u2010\u2011\u2013-]+', '', 'g'), '')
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


def downgrade() -> None:
    """Remove the helpers after the dependent index has been dropped."""
    op.execute("DROP FUNCTION public.r9lab_product_lookup_keys(text, text)")
    op.execute("DROP FUNCTION public.r9lab_product_lookup_key(text)")

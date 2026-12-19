"""add product weight_confirmed

Revision ID: e5c8a1f3b7d2
Revises: e76fa9b901dc
Create Date: 2026-12-03

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "e5c8a1f3b7d2"
down_revision: str | None = "e76fa9b901dc"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Add the flag a contributor sets when a weight the mass checks query is right."""
    # A constant default is stored as metadata since PG 11: no table rewrite, existing rows read false.
    op.add_column(
        "product", sa.Column("weight_confirmed", sa.Boolean(), server_default=sa.text("false"), nullable=False)
    )


def downgrade() -> None:
    """Drop the flag; the confirmations it held are lost, the weights are not."""
    op.drop_column("product", "weight_confirmed")

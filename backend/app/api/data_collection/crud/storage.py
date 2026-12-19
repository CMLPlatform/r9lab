"""Product storage helpers for cascade deletion."""

from typing import TYPE_CHECKING

from sqlalchemy import delete, select

from app.api.data_collection.models.product import MaterialProductLink, Product
from app.api.file_storage.models import File, Image, MediaParentType, Video

if TYPE_CHECKING:
    from sqlalchemy import ColumnElement, Select
    from sqlalchemy.ext.asyncio import AsyncSession


def product_subtree_ids(*root_criteria: ColumnElement[bool]) -> Select[tuple[int]]:
    """Select the ids of the products matching ``root_criteria`` and every component below them."""
    subtree = select(Product.id).where(*root_criteria).cte("product_subtree", recursive=True)
    subtree = subtree.union_all(select(Product.id).where(Product.parent_id == subtree.c.id))
    return select(subtree.c.id)


async def delete_product_media(db: AsyncSession, product_ids: Select[tuple[int]]) -> list[File | Image]:
    """Stage media rows of ``product_ids`` for deletion and return them for ``unlink_stored_media``.

    Pass the whole subtree (``product_subtree_ids``): components are deleted with the
    product, so their media bytes must be staged for cleanup too, not just the root's.
    """
    pending: list[File | Image] = []
    for storage_model in (File, Image):
        result = await db.execute(
            select(storage_model).where(
                storage_model.parent_id.in_(product_ids),
                storage_model.parent_type == MediaParentType.PRODUCT,
            )
        )
        for item in result.scalars().all():
            pending.append(item)
            await db.delete(item)
    return pending


async def delete_product_rows(db: AsyncSession, product_ids: Select[tuple[int]]) -> None:
    """Delete ``product_ids`` with their bill-of-materials and video rows, one statement per table.

    ``product_ids`` must be closed under ``parent_id`` (a whole subtree): the parent
    foreign key is checked when the statement ends, so parents and components can go
    in the same statement, but a component left behind would fail it. Media rows are
    not covered; stage them first with ``delete_product_media``.
    """
    await db.execute(delete(MaterialProductLink).where(MaterialProductLink.product_id.in_(product_ids)))
    await db.execute(delete(Video).where(Video.product_id.in_(product_ids)))
    await db.execute(delete(Product).where(Product.id.in_(product_ids)))

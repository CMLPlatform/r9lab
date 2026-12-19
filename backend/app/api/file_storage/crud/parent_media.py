"""Parent-scoped CRUD operations for stored media."""

import logging
from dataclasses import dataclass
from typing import TYPE_CHECKING

from pydantic import UUID4
from sqlalchemy import delete
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.common.crud.filtering import SUB_RESOURCE_LIMIT, BaseFilterSet
from app.api.common.exceptions import BadRequestError
from app.api.file_storage.exceptions import (
    StorageFileNotFoundError,
)
from app.api.file_storage.models import MediaParentType
from app.api.file_storage.parents import parent_model_for_type
from app.core.logging import sanitize_log_value

from .support_paths import storage_item_exists
from .support_services import get_parent_owned_storage_item, list_parent_storage_items
from .support_types import StorageCreateSchema, StorageModel

if TYPE_CHECKING:
    from uuid import UUID

    from app.api.auth.roles import UserRole

    from .support_services import StoredMediaService


logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class ParentMedia[StorageModelT: StorageModel, CreateSchemaT: StorageCreateSchema]:
    """Which parent type and storage kind a set of parent-scoped media operations targets."""

    parent_type: MediaParentType
    storage_service: StoredMediaService[StorageModelT, CreateSchemaT]

    @property
    def storage_model(self) -> type[StorageModelT]:
        """The ORM model the storage service persists."""
        return self.storage_service.model


def validate_parent_media_scope[CreateSchemaT: StorageCreateSchema](
    *,
    parent_id: int,
    parent_type: MediaParentType,
    item_data: CreateSchemaT,
) -> None:
    """Ensure the payload is already scoped to this parent."""
    if item_data.parent_id != parent_id:
        msg = f"Parent ID mismatch: expected {parent_id}, got {item_data.parent_id}"
        raise BadRequestError(msg)
    if item_data.parent_type != parent_type:
        msg = f"Parent type mismatch: expected {parent_type}, got {item_data.parent_type}"
        raise BadRequestError(msg)


async def list_parent_media[StorageModelT: StorageModel, CreateSchemaT: StorageCreateSchema](
    db: AsyncSession,
    media: ParentMedia[StorageModelT, CreateSchemaT],
    *,
    parent_id: int,
    filter_params: BaseFilterSet | None = None,
) -> list[StorageModelT]:
    """Get all storage items for a parent, excluding items with missing files."""
    items = await list_parent_storage_items(
        db,
        model=media.storage_model,
        parent_type=media.parent_type,
        parent_id=parent_id,
        filter_params=filter_params,
        limit=SUB_RESOURCE_LIMIT,
    )
    valid_items = [item for item in items if storage_item_exists(item)]
    if len(valid_items) < len(items):
        missing = len(items) - len(valid_items)
        logger.warning(
            "%d %s(s) for %s %s have missing files in storage and will be excluded from the response.",
            missing,
            sanitize_log_value(media.storage_model.__name__),
            sanitize_log_value(parent_model_for_type(media.parent_type).__name__),
            sanitize_log_value(parent_id),
        )
    return valid_items


async def get_parent_media[StorageModelT: StorageModel, CreateSchemaT: StorageCreateSchema](
    db: AsyncSession,
    media: ParentMedia[StorageModelT, CreateSchemaT],
    *,
    parent_id: int,
    item_id: UUID4,
) -> StorageModelT:
    """Get one storage item for a parent, raising when the file is missing."""
    db_item = await get_parent_owned_storage_item(
        db,
        model=media.storage_model,
        parent_id=parent_id,
        item_id=item_id,
        parent_type=media.parent_type,
    )

    if not storage_item_exists(db_item):
        raise StorageFileNotFoundError(filename=getattr(db_item, "filename", str(item_id)))

    return db_item


async def create_parent_media[StorageModelT: StorageModel, CreateSchemaT: StorageCreateSchema](
    db: AsyncSession,
    media: ParentMedia[StorageModelT, CreateSchemaT],
    *,
    parent_id: int,
    item_data: CreateSchemaT,
    caps_role: UserRole,
    quota_user_id: UUID | None = None,
) -> StorageModelT:
    """Create a new parent-scoped storage item."""
    validate_parent_media_scope(parent_id=parent_id, parent_type=media.parent_type, item_data=item_data)
    return await media.storage_service.create(db, item_data, caps_role=caps_role, quota_user_id=quota_user_id)


async def delete_parent_media[StorageModelT: StorageModel, CreateSchemaT: StorageCreateSchema](
    db: AsyncSession,
    media: ParentMedia[StorageModelT, CreateSchemaT],
    *,
    parent_id: int,
    item_id: UUID4,
) -> None:
    """Delete one storage item from a parent."""
    await get_parent_owned_storage_item(
        db,
        model=media.storage_model,
        parent_id=parent_id,
        item_id=item_id,
        parent_type=media.parent_type,
    )
    await media.storage_service.delete(db, item_id)


async def delete_all_parent_media[StorageModelT: StorageModel](
    db: AsyncSession,
    *,
    parent_type: MediaParentType,
    storage_model: type[StorageModelT],
    parent_id: int,
) -> list[StorageModelT]:
    """Delete all of a parent's storage rows in one round-trip, WITHOUT committing.

    Returns the items whose bytes still need deleting; pass them to
    ``unlink_stored_media`` after the caller commits. The caller owns the commit so these
    row deletes can share one transaction with sibling deletes (e.g. the parent row),
    keeping the whole delete atomic. Bytes are removed only after that commit is durable;
    a commit that later fails then leaves the files intact rather than stranding a live row
    that points at deleted bytes.
    """
    items = await list_parent_storage_items(
        db,
        model=storage_model,
        parent_type=parent_type,
        parent_id=parent_id,
    )
    persisted = [item for item in items if item.id is not None]
    if not persisted:
        return []

    await db.execute(delete(storage_model).where(storage_model.id.in_([item.id for item in persisted])))
    return persisted

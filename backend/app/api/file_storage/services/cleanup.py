"""Core logic for cleaning up unreferenced files in storage."""

import logging
import time
from pathlib import Path
from typing import TYPE_CHECKING, cast

from anyio import Path as AnyIOPath
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.file_storage.exceptions import StorageBackendError
from app.api.file_storage.models import File, Image
from app.api.file_storage.models.storage_core import BaseStorage
from app.api.file_storage.models.storage_resolver import _get_file_storage, _get_image_storage
from app.api.file_storage.parents import registered_media_parents
from app.core.config.core import settings
from app.core.config.models import StorageBackend
from app.core.images import THUMBNAIL_WIDTHS, thumbnail_path_for

if TYPE_CHECKING:
    from app.api.file_storage.models.storage_s3 import S3Storage

logger = logging.getLogger(__name__)

# The S3 sweep stops when more than this share of the listed objects, and more than this
# many, look unreferenced.
SWEEP_BRAKE_FRACTION = 0.5
SWEEP_BRAKE_MIN_COUNT = 10


def _path_as_str(path: AnyIOPath) -> str:
    """Typed sort key for AnyIOPath; ``str`` itself is overloaded and confuses the checker."""
    return str(path)


async def _resolve_storage_path(path_like: object) -> AnyIOPath | None:
    """Resolve a StorageFile/StorageImage field to its absolute filesystem path."""
    path_attr = getattr(path_like, "path", None)
    if isinstance(path_attr, str):
        return await AnyIOPath(path_attr).resolve()
    return None


def _get_thumbnail_paths(image_path: str) -> set[AnyIOPath]:
    """Return the expected thumbnail paths for a stored image."""
    path = Path(image_path)
    return {AnyIOPath(str(thumbnail_path_for(path, width))) for width in THUMBNAIL_WIDTHS}


async def get_referenced_files(session: AsyncSession) -> set[AnyIOPath]:
    """Get all file paths referenced in the database.

    Returns:
        Set of absolute Paths to referenced files.
    """
    referenced_paths: set[AnyIOPath] = set()

    file_stmt = select(File)
    files = (await session.execute(file_stmt)).scalars().all()
    for f in files:
        resolved_path = await _resolve_storage_path(getattr(f, "file", None))
        if resolved_path is not None:
            referenced_paths.add(resolved_path)

    image_stmt = select(Image)
    images = (await session.execute(image_stmt)).scalars().all()
    for img in images:
        resolved_path = await _resolve_storage_path(getattr(img, "file", None))
        if resolved_path is not None:
            referenced_paths.add(resolved_path)
            referenced_paths.update(_get_thumbnail_paths(str(resolved_path)))

    return referenced_paths


async def get_files_on_disk() -> set[AnyIOPath]:
    """Get all file paths on disk in the upload directories that are old enough to delete.

    Only files older than ``settings.file_cleanup_min_file_age_minutes`` are
    included.  This grace period prevents a Time-of-Check to Time-of-Use race
    where a file has been written to disk but whose database record has not yet committed.

    Returns:
        Set of absolute Paths to eligible files on disk.
    """
    files_on_disk: set[AnyIOPath] = set()
    min_age_seconds = settings.file_cleanup_min_file_age_minutes * 60
    now = time.time()

    for storage_dir in [settings.file_storage_path, settings.image_storage_path]:
        dir_path = AnyIOPath(storage_dir)
        if await dir_path.exists():
            async for path in dir_path.rglob("*"):
                if await path.is_file():
                    stat = await path.stat()
                    if now - stat.st_mtime >= min_age_seconds:
                        files_on_disk.add(await path.resolve())

    return files_on_disk


async def report_orphaned_media(session: AsyncSession) -> dict[str, int]:
    """Log a warning for each media table/parent_type whose parent row no longer exists.

    Media rows carry ``(parent_type, parent_id)`` with no FK, since one row can point
    at any of several parent tables. Reporting only; `cleanup_unreferenced_files`
    handles orphaned files on disk.

    Returns:
        Mapping of ``"{table}:{parent_type}"`` to the orphan row count, for
        entries with at least one orphan.
    """
    counts: dict[str, int] = {}
    for media_model in (File, Image):
        for parent_type, parent_model in registered_media_parents().items():
            orphan_stmt = select(func.count()).where(
                media_model.parent_type == parent_type,
                ~select(1).where(parent_model.__table__.c.id == media_model.parent_id).exists(),
            )
            count = (await session.execute(orphan_stmt)).scalar_one()
            if count:
                key = f"{media_model.__tablename__}:{parent_type.value}"
                counts[key] = count
                logger.warning(
                    "Found %d orphaned %s row(s) with parent_type=%s (parent no longer exists)",
                    count,
                    media_model.__tablename__,
                    parent_type.value,
                )
    return counts


async def get_unreferenced_files(session: AsyncSession) -> list[AnyIOPath]:
    """Identify files on disk that are not referenced in the database.

    Returns:
        Sorted list of absolute Paths to unreferenced files.
    """
    referenced = await get_referenced_files(session)
    on_disk = await get_files_on_disk()
    return sorted(on_disk - referenced, key=_path_as_str)


async def cleanup_unreferenced_files(session: AsyncSession, *, dry_run: bool = True) -> list[AnyIOPath]:
    """Delete files from disk that are not referenced in the database.

    Args:
        session: AsyncSession to use for database queries.
        dry_run: If True, only log what would be deleted without actually deleting.

    Returns:
        List of Paths that were (or would have been) deleted.
    """
    unreferenced = await get_unreferenced_files(session)

    if not unreferenced:
        logger.info("No unreferenced files found.")
        return []

    if dry_run:
        logger.info("Dry run: Found %d unreferenced files to delete:", len(unreferenced))
        for path in unreferenced:
            logger.info("  [DRY RUN] Would delete: %s", path)
    else:
        logger.info("Cleaning up %d unreferenced files...", len(unreferenced))
        for path in unreferenced:
            try:
                await AnyIOPath(str(path)).unlink()
                logger.info("  Deleted: %s", path)
            except OSError:
                logger.exception("  Failed to delete %s", path)

    return unreferenced


async def cleanup_unreferenced_objects(session: AsyncSession, *, dry_run: bool = True) -> list[str]:
    """Delete S3 objects under the upload prefixes that no database row references.

    The S3 counterpart of ``cleanup_unreferenced_files``, with the same grace period for
    an upload whose row has not committed yet. Returns the object names that were (or
    would have been) deleted; nothing happens on the filesystem backend.
    """
    if settings.storage_backend != StorageBackend.S3:
        return []

    # Names are unique per upload, so one set serves both prefixes (they may be equal).
    referenced: set[str] = set()
    for media_model in (File, Image):
        referenced.update(row.file.name for row in (await session.execute(select(media_model))).scalars() if row.file)

    min_age_seconds = settings.file_cleanup_min_file_age_minutes * 60
    unreferenced: list[tuple[BaseStorage, str]] = []
    listed = 0
    for storage in {id(s): s for s in (_get_file_storage(), _get_image_storage())}.values():
        # Only the S3 backend lists objects; the filesystem sweep is cleanup_unreferenced_files.
        names = await cast("S3Storage", storage).list_names(min_age_seconds=min_age_seconds)
        listed += len(names)
        unreferenced.extend((storage, name) for name in sorted(names) if name not in referenced)

    if not unreferenced:
        logger.info("No unreferenced S3 objects found.")
        return []

    # Bucket objects have no backup. Most of a bucket unreferenced points at the wrong or a
    # restored database, not at orphans, so stop rather than delete it.
    if len(unreferenced) > SWEEP_BRAKE_MIN_COUNT and len(unreferenced) > listed * SWEEP_BRAKE_FRACTION:
        logger.error(
            "Not sweeping S3: %d of %d listed objects are unreferenced. Check the database before deleting.",
            len(unreferenced),
            listed,
        )
        return []

    if dry_run:
        logger.info("Dry run: Found %d unreferenced S3 objects to delete:", len(unreferenced))
    else:
        logger.info("Cleaning up %d unreferenced S3 objects...", len(unreferenced))
    for storage, name in unreferenced:
        if dry_run:
            logger.info("  [DRY RUN] Would delete: %s", storage.get_path(name))
            continue
        try:
            await storage.delete(name)
            logger.info("  Deleted: %s", storage.get_path(name))
        except StorageBackendError:
            logger.exception("  Failed to delete %s", storage.get_path(name))

    return [name for _, name in unreferenced]

"""Tests for the dummy-data seeder's component tree and its photographs.

The seeded HP ProBook 430 G2 is what dev and CI render as a real teardown:
www's hero picks its layout from whether components carry photographs, and
builds a ``srcset`` from the derivative widths below. Both only exist if seeding walks the tree.
"""

from typing import TYPE_CHECKING

from sqlalchemy import select

from app.api.data_collection.models.product import MaterialProductLink, Product
from app.api.file_storage.models import Image, MediaParentType
from app.api.reference_data.models import Material
from app.core.config.core import settings
from app.core.images import THUMBNAIL_WIDTHS
from app.core.images.urls import build_thumbnail_urls_by_width
from scripts.seed.dummy_seed.runner import run_seed_steps

if TYPE_CHECKING:
    from pathlib import Path

    import pytest
    from sqlalchemy.ext.asyncio import AsyncSession

SEEDED_PARTS = {
    "Display assembly",
    "Bottom cover",
    "Keyboard",
    "Motherboard assembly",
    "Top cover assembly",
    "SSD",
}


async def test_seeding_builds_a_photographed_component_tree_with_responsive_derivatives(
    db_session: AsyncSession,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Seeding should give the ProBook a nested, photographed teardown tree.

    Tree and derivatives are asserted together because seeding is the expensive
    part (a full-size lossless WebP re-save per photograph); splitting them paid
    for the whole seed twice.
    """
    uploads_path = tmp_path / "uploads"
    monkeypatch.setattr(settings, "file_storage_path", uploads_path / "files")
    monkeypatch.setattr(settings, "image_storage_path", uploads_path / "images")

    await run_seed_steps(db_session)

    laptop = (await db_session.execute(select(Product).where(Product.name == "HP ProBook 430 G2"))).scalar_one()
    part_rows = (await db_session.execute(select(Product.name, Product.id).where(Product.parent_id == laptop.id))).all()
    parts = {name: product_id for name, product_id in part_rows}  # noqa: C416 -- dict() rejects Row's tuple-like overload
    assert set(parts) == SEEDED_PARTS

    # One nested level too: the display's panel and lid are the disclosure the
    # hero opens, and they are only reachable if the seeder recurses.
    display_children = (
        (await db_session.execute(select(Product.name).where(Product.parent_id == parts["Display assembly"])))
        .scalars()
        .all()
    )
    assert set(display_children) == {"LCD panel", "Lid and hinges"}

    # Every photograph names a component, not just the assembled product, so the
    # schedule is a wall of prints rather than a single hero image.
    photographed = (
        (
            await db_session.execute(
                select(Product.name)
                .join(Image, Image.parent_id == Product.id)
                .where(Image.parent_type == MediaParentType.PRODUCT, Product.name.in_(SEEDED_PARTS))
            )
        )
        .scalars()
        .all()
    )
    assert set(photographed) == SEEDED_PARTS

    # Seed images must be wide enough to generate a choice of derivatives.
    # ``generate_thumbnails`` skips any width at or above the original's, so an
    # 800px seed photograph would yield the 200px derivative alone, a one-entry
    # map, which www renders without a ``srcset`` at all. That would leave the
    # responsive path untested precisely where it is meant to be exercised.
    image = (
        await db_session.execute(
            select(Image).where(Image.parent_id == parts["SSD"], Image.parent_type == MediaParentType.PRODUCT)
        )
    ).scalar_one()
    widths = build_thumbnail_urls_by_width(str(image.file.path), settings.image_storage_path)
    assert set(widths) == {width for width in THUMBNAIL_WIDTHS if width < 960}
    assert len(widths) > 1

    # A teardown record is only a teardown record if the observations hang off
    # the parts, not just the assembled product: a component carries its own
    # type, its own circularity notes and its own bill of materials.
    display = (await db_session.execute(select(Product).where(Product.id == parts["Display assembly"]))).scalar_one()
    assert display.product_type_id is not None
    assert display.circularity_properties
    assert laptop.circularity_properties

    component_bom = (
        (
            await db_session.execute(
                select(MaterialProductLink.quantity).where(MaterialProductLink.product_id == display.id)
            )
        )
        .scalars()
        .all()
    )
    assert len(component_bom) > 0

    # No seeded material carries a reference: a placeholder URL would read as a
    # real source in the app, where "No reference recorded" is the honest state.
    sources = (await db_session.execute(select(Material.source))).scalars().all()
    assert sources
    assert all(source is None for source in sources)

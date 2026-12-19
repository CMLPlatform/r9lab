"""Integration tests for reference-data HTTP contracts."""

import logging
from typing import TYPE_CHECKING

import pytest
from dirty_equals import IsInt, IsPositive, IsStr
from fastapi import status

from app.api.data_collection.models.product import MaterialProductLink
from app.api.file_storage.models import Image, MediaParentType
from app.api.reference_data.models import TaxonomyDomain
from scripts.seed.factories.models import CategoryFactory, ProductTypeFactory, TaxonomyFactory

if TYPE_CHECKING:
    from httpx import AsyncClient, Response
    from sqlalchemy.ext.asyncio import AsyncSession

    from app.api.data_collection.models.product import Product
    from app.api.reference_data.models import Category, Material, ProductType, Taxonomy

TAXONOMY_NAME = "Test API Taxonomy"
TAXONOMY_VERSION = "v1.0.0"
TAXONOMY_DESC = "Created via API"
PARENT_CATEGORY = "Parent Category"
CHILD_CATEGORY = "Child Category"
NONEXISTENT_ID = "99999"

pytestmark = pytest.mark.api


async def test_create_taxonomy_contract(api_client_superuser: AsyncClient) -> None:
    """Admin taxonomy creation should return the created resource contract."""
    response = await api_client_superuser.post(
        "/v1/admin/taxonomies",
        json={
            "name": TAXONOMY_NAME,
            "version": TAXONOMY_VERSION,
            "description": TAXONOMY_DESC,
            "domains": ["materials"],
        },
    )

    assert response.status_code == status.HTTP_201_CREATED
    assert response.json()["name"] == TAXONOMY_NAME


async def test_get_taxonomy_returns_expected_shape(api_client: AsyncClient, db_taxonomy: Taxonomy) -> None:
    """Public taxonomy reads should expose the stable response contract."""
    response = await api_client.get(f"/v1/taxonomies/{db_taxonomy.id}")

    assert response.status_code == status.HTTP_200_OK
    assert response.json() == {
        "id": IsInt & IsPositive,
        "name": IsStr,
        "version": IsStr | None,
        "description": IsStr | None,
        "domains": ["materials"],
        "source": IsStr | None,
        "created_at": IsStr,
        "updated_at": IsStr,
    }


async def test_unknown_taxonomy_returns_404(api_client: AsyncClient) -> None:
    """Missing taxonomies should return 404."""
    response = await api_client.get(f"/v1/taxonomies/{NONEXISTENT_ID}")
    assert response.status_code == status.HTTP_404_NOT_FOUND


async def test_list_taxonomies_returns_paginated_items(
    api_client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """Listing taxonomies should return paginated data once rows exist."""
    for index in range(2):
        await TaxonomyFactory.create_async(
            db_session,
            name=f"Taxonomy {index}",
            version=f"v{index}.0.0",
            domains={TaxonomyDomain.MATERIALS},
        )

    response = await api_client.get("/v1/taxonomies")

    assert response.status_code == status.HTTP_200_OK
    assert len(response.json()["items"]) >= 2


async def test_taxonomy_category_endpoints_return_flat_and_tree_views(
    api_client: AsyncClient,
    db_session: AsyncSession,
    db_taxonomy: Taxonomy,
) -> None:
    """Taxonomy category endpoints should expose both flat and nested read shapes."""
    parent = await CategoryFactory.create_async(db_session, taxonomy_id=db_taxonomy.id, name=PARENT_CATEGORY)
    await CategoryFactory.create_async(
        db_session,
        taxonomy_id=db_taxonomy.id,
        supercategory_id=parent.id,
        name=CHILD_CATEGORY,
    )

    flat_response = await api_client.get(f"/v1/taxonomies/{db_taxonomy.id}/categories")
    tree_response = await api_client.get(f"/v1/taxonomies/{db_taxonomy.id}/categories/tree?recursion_depth=2")

    assert flat_response.status_code == status.HTTP_200_OK
    assert {item["name"] for item in flat_response.json()["items"]} >= {PARENT_CATEGORY, CHILD_CATEGORY}
    assert tree_response.status_code == status.HTTP_200_OK
    assert tree_response.json()["items"][0]["name"] == PARENT_CATEGORY
    assert tree_response.json()["items"][0]["subcategories"][0]["name"] == CHILD_CATEGORY


async def test_taxonomy_category_tree_pages_top_level_categories(
    api_client: AsyncClient,
    db_session: AsyncSession,
    db_taxonomy: Taxonomy,
) -> None:
    """The taxonomy tree pages over top-level categories with a correct total."""
    for index in range(3):
        await CategoryFactory.create_async(db_session, taxonomy_id=db_taxonomy.id, name=f"{PARENT_CATEGORY} {index}")

    first = await api_client.get(f"/v1/taxonomies/{db_taxonomy.id}/categories/tree?page=1&size=2")
    second = await api_client.get(f"/v1/taxonomies/{db_taxonomy.id}/categories/tree?page=2&size=2")

    assert first.status_code == status.HTTP_200_OK
    assert first.json()["total"] == 3
    assert len(first.json()["items"]) == 2
    # The second page holds the remaining top-level category, with no overlap.
    assert len(second.json()["items"]) == 1
    first_ids = {item["id"] for item in first.json()["items"]}
    assert first_ids.isdisjoint({item["id"] for item in second.json()["items"]})


async def test_category_tree_endpoints_return_bounded_recursive_children(
    api_client: AsyncClient,
    db_session: AsyncSession,
    db_taxonomy: Taxonomy,
) -> None:
    """Category tree endpoints return nested children without relying on lazy loads."""
    parent = await CategoryFactory.create_async(db_session, taxonomy_id=db_taxonomy.id, name=f"{PARENT_CATEGORY} Root")
    child = await CategoryFactory.create_async(
        db_session,
        taxonomy_id=db_taxonomy.id,
        supercategory_id=parent.id,
        name=f"{CHILD_CATEGORY} Branch",
    )

    categories_tree = await api_client.get("/v1/categories/tree?recursion_depth=2")
    subtree = await api_client.get(f"/v1/categories/{parent.id}/subcategories/tree?recursion_depth=1")

    assert categories_tree.status_code == status.HTTP_200_OK
    parent_payload = next((item for item in categories_tree.json()["items"] if item["id"] == parent.id), None)
    assert parent_payload is not None
    assert [item["id"] for item in parent_payload["subcategories"]] == [child.id]

    assert subtree.status_code == status.HTTP_200_OK
    assert [item["id"] for item in subtree.json()["items"]] == [child.id]


@pytest.mark.parametrize("root_count", [10, 100])
async def test_category_trees_are_paged(
    api_client: AsyncClient, db_session: AsyncSession, db_taxonomy: Taxonomy, root_count: int
) -> None:
    """Both category tree routes return one page of top-level categories, however many there are."""
    parent = await CategoryFactory.create_async(db_session, taxonomy_id=db_taxonomy.id, name="Paged parent")
    for index in range(root_count):
        await CategoryFactory.create_async(db_session, taxonomy_id=db_taxonomy.id, name=f"Paged root {index}")
        await CategoryFactory.create_async(
            db_session, taxonomy_id=db_taxonomy.id, supercategory_id=parent.id, name=f"Paged child {index}"
        )

    for url in ("/v1/categories/tree", f"/v1/categories/{parent.id}/subcategories/tree"):
        response = await api_client.get(url, params={"size": 20})
        assert response.status_code == status.HTTP_200_OK
        page = response.json()
        assert len(page["items"]) <= 20
        assert page["total"] >= root_count


async def test_category_reads_support_conditional_get(api_client: AsyncClient, db_category: Category) -> None:
    """Category detail responses should return 304 when the ETag matches."""
    first_response = await api_client.get(f"/v1/categories/{db_category.id}")
    second_response = await api_client.get(
        f"/v1/categories/{db_category.id}",
        headers={"If-None-Match": first_response.headers["etag"]},
    )

    assert first_response.status_code == status.HTTP_200_OK
    assert second_response.status_code == status.HTTP_304_NOT_MODIFIED


@pytest.mark.parametrize("prefix", ["materials", "product-types"])
@pytest.mark.parametrize("detail", [False, True], ids=["list", "detail"])
async def test_categorized_reference_reads_support_conditional_get(
    api_client: AsyncClient, db_material: Material, db_product_type: ProductType, prefix: str, *, detail: bool
) -> None:
    """Material and product-type reads both send an ETag and answer a matching one with 304."""
    resource_id = db_material.id if prefix == "materials" else db_product_type.id
    url = f"/v1/{prefix}/{resource_id}" if detail else f"/v1/{prefix}"

    first_response = await api_client.get(url)
    second_response = await api_client.get(url, headers={"If-None-Match": first_response.headers["etag"]})

    assert first_response.status_code == status.HTTP_200_OK
    assert second_response.status_code == status.HTTP_304_NOT_MODIFIED


async def test_admin_category_creation_supports_nested_subcategories(
    api_client_superuser: AsyncClient,
    db_taxonomy: Taxonomy,
) -> None:
    """Admin category creation should accept nested subcategory payloads."""
    response = await api_client_superuser.post(
        "/v1/admin/categories",
        json={
            "name": PARENT_CATEGORY,
            "taxonomy_id": db_taxonomy.id,
            "subcategories": [{"name": CHILD_CATEGORY}],
        },
    )

    assert response.status_code == status.HTTP_201_CREATED
    assert response.json()["name"] == PARENT_CATEGORY


async def test_admin_category_creation_inherits_taxonomy_from_supercategory(
    api_client_superuser: AsyncClient,
    db_session: AsyncSession,
    db_taxonomy: Taxonomy,
) -> None:
    """Creating a nested category via ``POST /admin/categories`` must inherit the parent's taxonomy."""
    parent = await CategoryFactory.create_async(db_session, taxonomy_id=db_taxonomy.id, name=PARENT_CATEGORY)
    other_taxonomy = await TaxonomyFactory.create_async(
        db_session, name="Other taxonomy", version="v1", domains={TaxonomyDomain.MATERIALS}
    )

    response = await api_client_superuser.post(
        "/v1/admin/categories",
        json={
            "name": CHILD_CATEGORY,
            "taxonomy_id": other_taxonomy.id,  # should be ignored in favor of parent's taxonomy
            "supercategory_id": parent.id,
        },
    )

    assert response.status_code == status.HTTP_201_CREATED
    assert response.json()["taxonomy_id"] == db_taxonomy.id
    assert response.json()["supercategory_id"] == parent.id


async def test_material_validation_rejects_negative_density(api_client_superuser: AsyncClient) -> None:
    """Materials with negative density should fail schema validation."""
    response = await api_client_superuser.post(
        "/v1/admin/materials",
        json={"name": "Bad Material", "density_kg_m3": -100.0},
    )

    assert response.status_code == status.HTTP_422_UNPROCESSABLE_CONTENT


async def test_product_type_creation_returns_created_resource(api_client_superuser: AsyncClient) -> None:
    """Admin product-type creation should return the created item."""
    response = await api_client_superuser.post(
        "/v1/admin/product-types",
        json={"name": "Test API Product Type", "description": "Created via API"},
    )

    assert response.status_code == status.HTTP_201_CREATED
    assert response.json()["name"] == "Test API Product Type"


async def test_unreferenced_material_can_be_deleted(api_client_superuser: AsyncClient, db_material: Material) -> None:
    """A material nothing points at is deletable."""
    response = await api_client_superuser.delete(f"/v1/admin/materials/{db_material.id}")

    assert response.status_code == status.HTTP_204_NO_CONTENT


async def test_material_in_a_bill_of_materials_cannot_be_deleted(
    api_client_superuser: AsyncClient,
    db_session: AsyncSession,
    db_material: Material,
    setup_product: Product,
) -> None:
    """Deleting a referenced material is a conflict naming the blocking relation."""
    db_session.add(MaterialProductLink(material_id=db_material.id, product_id=setup_product.id, quantity=1.5))
    await db_session.flush()

    response = await api_client_superuser.delete(f"/v1/admin/materials/{db_material.id}")

    assert response.status_code == status.HTTP_409_CONFLICT
    assert "bill of materials" in response.json()["detail"].lower()


async def test_product_type_in_use_cannot_be_deleted(
    api_client_superuser: AsyncClient, db_product_type: ProductType, setup_product: Product
) -> None:
    """A product type still used by a product is a conflict, not a 500."""
    assert setup_product.product_type_id == db_product_type.id

    response = await api_client_superuser.delete(f"/v1/admin/product-types/{db_product_type.id}")

    assert response.status_code == status.HTTP_409_CONFLICT
    assert "product" in response.json()["detail"].lower()


def _audit_records(caplog: pytest.LogCaptureFixture) -> list[tuple[object, ...]]:
    return [
        tuple(getattr(r, field, None) for field in ("action", "resource_type", "resource_id", "operation"))
        for r in caplog.records
        if getattr(r, "audit", False) and r.name == "audit"
    ]


async def test_admin_reference_data_writes_are_audited(
    api_client_superuser: AsyncClient, db_material: Material, caplog: pytest.LogCaptureFixture
) -> None:
    """Every completed admin write, the cache clear included, leaves one audit event."""
    with caplog.at_level(logging.INFO, logger="audit"):
        create = await api_client_superuser.post(
            "/v1/admin/taxonomies", json={"name": TAXONOMY_NAME, "version": TAXONOMY_VERSION, "domains": ["materials"]}
        )
        update = await api_client_superuser.patch(f"/v1/admin/materials/{db_material.id}", json={"name": "Renamed"})
        delete = await api_client_superuser.delete(f"/v1/admin/materials/{db_material.id}")
        clear = await api_client_superuser.post("/v1/admin/cache/clear/reference-data")

    assert [create.status_code, update.status_code, delete.status_code, clear.status_code] == [201, 200, 204, 200]
    assert _audit_records(caplog) == [
        ("create", "taxonomies", None, "create_taxonomy_endpoint"),
        ("update", "materials", str(db_material.id), "update_material"),
        ("delete", "materials", str(db_material.id), "delete_material"),
        ("delete", "cache", "reference-data", "clear_cache_by_namespace"),
    ]


async def test_nested_admin_write_audits_the_child_it_changed(
    api_client_superuser: AsyncClient,
    db_session: AsyncSession,
    db_material: Material,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Deleting a material's image records the image as the target, with the material in the context."""
    image = Image(
        filename="m.png",
        file="m.png",
        upload_size_bytes=1,
        parent_type=MediaParentType.MATERIAL,
        parent_id=db_material.id,
    )
    db_session.add(image)
    await db_session.flush()

    with caplog.at_level(logging.INFO, logger="audit"):
        response = await api_client_superuser.delete(f"/v1/admin/materials/{db_material.id}/images/{image.id}")

    assert response.status_code == status.HTTP_204_NO_CONTENT
    assert _audit_records(caplog) == [("delete", "images", str(image.id), "delete_material_image")]
    record = next(r for r in caplog.records if getattr(r, "audit", False))
    assert getattr(record, "path_params", None) == {"material_id": str(db_material.id), "image_id": str(image.id)}


async def test_category_link_writes_audit_the_links_not_the_material(
    api_client_superuser: AsyncClient,
    db_session: AsyncSession,
    db_material: Material,
    db_category: Category,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Linking and unlinking categories records the category links, with the material in the context."""
    material_id, category_ids = db_material.id, [db_category.id]
    path = f"/v1/admin/materials/{material_id}/categories"
    with caplog.at_level(logging.INFO, logger="audit"):
        link = await api_client_superuser.post(path, json=category_ids)
        # The client shares this session; a real request would load the new link fresh.
        db_session.expire(db_material)
        unlink = await api_client_superuser.request("DELETE", path, json=category_ids)

    assert [link.status_code, unlink.status_code] == [201, 204]
    assert _audit_records(caplog) == [
        ("create", "categories", None, "add_categories_to_material"),
        ("delete", "categories", None, "remove_categories_from_material"),
    ]
    records = [r for r in caplog.records if getattr(r, "audit", False)]
    assert [getattr(r, "path_params", None) for r in records] == [{"material_id": str(material_id)}] * 2


async def test_refused_admin_write_is_not_audited(
    api_client_superuser: AsyncClient, caplog: pytest.LogCaptureFixture
) -> None:
    """A write the route refuses is not recorded as done."""
    with caplog.at_level(logging.INFO, logger="audit"):
        response = await api_client_superuser.delete(f"/v1/admin/materials/{NONEXISTENT_ID}")

    assert response.status_code == status.HTTP_404_NOT_FOUND
    assert _audit_records(caplog) == []


async def test_units_endpoint_returns_available_units(api_client: AsyncClient) -> None:
    """The units endpoint should return the supported unit values."""
    response = await api_client.get("/v1/units")
    assert response.status_code == status.HTTP_200_OK
    assert "g" in response.json() or "kg" in response.json()


async def test_cached_product_type_list_varies_by_search_and_filter(
    api_client_light: AsyncClient, db_session: AsyncSession
) -> None:
    """Filtered lists with the same page size must not share one cache entry.

    The endpoint declares no ``Request`` and its filter set's repr leaves out the search
    term, so the key must come from the query string the cache reads for every endpoint.
    """
    for name in ("Laptop", "Refrigerator"):
        await ProductTypeFactory.create_async(db_session, name=name)

    def names(response: Response) -> list[str]:
        assert response.status_code == status.HTTP_200_OK
        return [item["name"] for item in response.json()["items"]]

    assert names(await api_client_light.get("/v1/product-types?size=10&search=laptop")) == ["Laptop"]
    assert names(await api_client_light.get("/v1/product-types?size=10&search=refrigerator")) == ["Refrigerator"]
    assert names(await api_client_light.get("/v1/product-types?size=10&name[ilike]=%25lap%25")) == ["Laptop"]
    assert names(await api_client_light.get("/v1/product-types?size=10&name[ilike]=%25refr%25")) == ["Refrigerator"]

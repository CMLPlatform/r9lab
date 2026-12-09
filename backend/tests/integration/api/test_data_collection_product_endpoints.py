"""Integration tests for product-focused data-collection endpoints."""

import logging
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING

import pytest
from fastapi import status
from sqlalchemy import select, text, update

from app.api.data_collection.filters import ProductFilter
from app.api.data_collection.models.product import Product
from app.api.file_storage.models import Image, MediaParentType
from app.api.reference_data.models import Material, ProductType
from scripts.seed.factories.models import ProductFactory, UserFactory
from tests.constants import (
    BOM_QUANTITY,
    BOM_UNIT,
    BRAND_X,
    COMPONENT_NAME,
    HEIGHT_10,
    IF_MATCH_FRESH,
    NEW_PRODUCT_NAME,
    PRODUCT_BASE_NAME,
    PRODUCT_DESC,
    RECYCLABILITY_GOOD,
    UPDATED_PRODUCT_NAME,
    WEIGHT_500,
)

if TYPE_CHECKING:
    from httpx import AsyncClient
    from sqlalchemy.ext.asyncio import AsyncSession

    from app.api.auth.models import User
    from tests.fixtures.data import ProductGraph

pytestmark = pytest.mark.api


async def test_get_products(
    api_client: AsyncClient, db_session: AsyncSession, db_superuser: User, db_product_type: ProductType
) -> None:
    """GET /products returns the current product page."""
    product = Product(
        owner_id=db_superuser.id,
        name=PRODUCT_BASE_NAME,
        brand=BRAND_X,
        product_type=db_product_type,
    )
    db_session.add(product)
    await db_session.flush()

    response = await api_client.get("/v1/products")

    assert response.status_code == status.HTTP_200_OK
    data = response.json()
    assert data["items"]
    assert data["items"][0]["name"] == PRODUCT_BASE_NAME


async def test_product_save_requires_the_expected_account(
    api_client_superuser: AsyncClient, db_superuser: User, db_session: AsyncSession
) -> None:
    """A deferred write is conditional on the account that prepared it."""
    payload = {"name": NEW_PRODUCT_NAME}
    response = await api_client_superuser.post(
        "/v1/products", json=payload, headers={"X-Expected-Viewer": "11111111-1111-4111-8111-111111111111"}
    )

    assert response.status_code == status.HTTP_403_FORBIDDEN
    assert response.json()["code"] == "ViewerChangedError"
    assert await db_session.scalar(select(Product.id).where(Product.name == NEW_PRODUCT_NAME)) is None

    matching = await api_client_superuser.post(
        "/v1/products", json=payload, headers={"X-Expected-Viewer": str(db_superuser.id)}
    )
    assert matching.status_code == status.HTTP_201_CREATED


async def test_brand_in_filter_matches_value_containing_comma(
    api_client: AsyncClient, db_session: AsyncSession, db_superuser: User, db_product_type: ProductType
) -> None:
    """brand[in] treats a comma inside a brand as a literal, not a value separator."""
    db_session.add_all(
        [
            Product(owner_id=db_superuser.id, name="Comma Brand", brand="johnson, inc", product_type=db_product_type),
            Product(owner_id=db_superuser.id, name="Other Brand", brand="acme", product_type=db_product_type),
        ]
    )
    await db_session.flush()

    response = await api_client.get("/v1/products", params={"brand[in]": "johnson, inc"})

    assert response.status_code == status.HTTP_200_OK
    names = {item["name"] for item in response.json()["items"]}
    assert names == {"Comma Brand"}


async def test_get_product_components_tree_includes_nested_components(
    api_client: AsyncClient,
    setup_product_graph: ProductGraph,
) -> None:
    """GET /products/{id}/components/tree returns nested components at bounded depth."""
    response = await api_client.get(f"/v1/products/{setup_product_graph.product.id}/components/tree?recursion_depth=2")

    assert response.status_code == status.HTTP_200_OK
    assert [component["id"] for component in response.json()] == [setup_product_graph.component.id]


async def test_get_product_by_id(api_client: AsyncClient, setup_product: Product) -> None:
    """GET /products/{id} returns the requested product."""
    response = await api_client.get(f"/v1/products/{setup_product.id}")

    assert response.status_code == status.HTTP_200_OK
    data = response.json()
    assert data["id"] == setup_product.id
    assert data["name"] == PRODUCT_BASE_NAME


async def test_get_product_by_id_supports_conditional_get(api_client: AsyncClient, setup_product: Product) -> None:
    """GET /products/{id} returns 304 when the entity tag matches."""
    first_response = await api_client.get(f"/v1/products/{setup_product.id}")
    assert first_response.status_code == status.HTTP_200_OK
    assert "etag" in first_response.headers

    second_response = await api_client.get(
        f"/v1/products/{setup_product.id}",
        headers={"If-None-Match": first_response.headers["etag"]},
    )

    assert second_response.status_code == status.HTTP_304_NOT_MODIFIED


async def test_create_product(
    api_client_superuser: AsyncClient, db_session: AsyncSession, db_product_type: ProductType
) -> None:
    """POST /products creates a new product."""
    material = Material(name="Steel")
    db_session.add(material)
    await db_session.flush()
    payload = {
        "name": NEW_PRODUCT_NAME,
        "description": PRODUCT_DESC,
        "product_type_id": db_product_type.id,
        "weight_g": WEIGHT_500,
        "height_cm": HEIGHT_10,
        "circularity_properties": {"recyclability": RECYCLABILITY_GOOD},
        "bill_of_materials": [{"material_id": material.id, "quantity": BOM_QUANTITY, "unit": BOM_UNIT}],
    }

    response = await api_client_superuser.post("/v1/products", json=payload)

    assert response.status_code == status.HTTP_201_CREATED
    data = response.json()
    assert data["name"] == NEW_PRODUCT_NAME
    assert data["circularity_properties"]["recyclability"] == RECYCLABILITY_GOOD
    assert "id" in data


async def test_create_product_rejects_a_missing_component_material(
    api_client_superuser: AsyncClient, db_session: AsyncSession, db_superuser: User
) -> None:
    """A material id missing anywhere in the tree is a 404 naming it, and nothing is written."""
    material = Material(name="Steel")
    db_session.add(material)
    await db_session.flush()
    bom = [{"material_id": material.id, "quantity": BOM_QUANTITY, "unit": BOM_UNIT}]
    missing_bom = [{"material_id": 999_999, "quantity": BOM_QUANTITY, "unit": BOM_UNIT}]
    payload = {
        "name": NEW_PRODUCT_NAME,
        "bill_of_materials": bom,
        "components": [{"name": COMPONENT_NAME, "amount_in_parent": 1, "bill_of_materials": missing_bom}],
    }

    response = await api_client_superuser.post("/v1/products", json=payload)

    assert response.status_code == status.HTTP_404_NOT_FOUND
    assert "do not exist: 999999" in response.text
    owned = await db_session.execute(select(Product.id).where(Product.owner_id == db_superuser.id))
    assert owned.first() is None


async def test_create_product_normalizes_empty_circularity_properties(
    api_client_superuser: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """POST /products returns null for empty circularity JSON."""
    material = Material(name="Steel")
    db_session.add(material)
    await db_session.flush()
    payload = {
        "name": NEW_PRODUCT_NAME,
        "circularity_properties": {},
        "bill_of_materials": [{"material_id": material.id, "quantity": BOM_QUANTITY, "unit": BOM_UNIT}],
    }

    response = await api_client_superuser.post("/v1/products", json=payload)

    assert response.status_code == status.HTTP_201_CREATED
    assert response.json()["circularity_properties"] is None


async def test_update_product(api_client_superuser: AsyncClient, setup_product: Product) -> None:
    """PATCH /products/{id} updates a product."""
    response = await api_client_superuser.patch(
        f"/v1/products/{setup_product.id}", json={"name": UPDATED_PRODUCT_NAME}, headers=IF_MATCH_FRESH
    )

    assert response.status_code == status.HTTP_200_OK
    assert response.json()["name"] == UPDATED_PRODUCT_NAME


async def test_update_product_requires_if_match(api_client_superuser: AsyncClient, setup_product: Product) -> None:
    """PATCH /products/{id} without If-Match is refused as a missing precondition."""
    response = await api_client_superuser.patch(f"/v1/products/{setup_product.id}", json={"name": UPDATED_PRODUCT_NAME})

    assert response.status_code == status.HTTP_428_PRECONDITION_REQUIRED


@pytest.mark.parametrize("if_match", ['"2"', "1", 'W/"1"', "*", '"1", "2"'])
async def test_update_product_refuses_stale_or_malformed_if_match(
    api_client_superuser: AsyncClient, setup_product: Product, if_match: str
) -> None:
    """A version other than the stored one, or a tag that is not a strong quoted version, is a 412."""
    response = await api_client_superuser.patch(
        f"/v1/products/{setup_product.id}", json={"name": UPDATED_PRODUCT_NAME}, headers={"If-Match": if_match}
    )

    assert response.status_code == status.HTTP_412_PRECONDITION_FAILED


async def test_update_product_bumps_version(api_client_superuser: AsyncClient, setup_product: Product) -> None:
    """A changing update bumps the version; replaying the old version is a 412."""
    response = await api_client_superuser.patch(
        f"/v1/products/{setup_product.id}",
        json={"name": UPDATED_PRODUCT_NAME, "height_cm": HEIGHT_10},
        headers=IF_MATCH_FRESH,
    )
    stale = await api_client_superuser.patch(
        f"/v1/products/{setup_product.id}", json={"name": NEW_PRODUCT_NAME}, headers=IF_MATCH_FRESH
    )

    assert response.status_code == status.HTTP_200_OK
    assert response.json()["version"] == 2
    assert stale.status_code == status.HTTP_412_PRECONDITION_FAILED


async def test_update_product_without_changes_ignores_the_version(
    api_client_superuser: AsyncClient, setup_product: Product
) -> None:
    """An update that changes nothing succeeds even when stale, and keeps the version.

    That is what a retry of a save whose response was lost looks like: its first attempt
    already applied these values and moved the version on.
    """
    response = await api_client_superuser.patch(
        f"/v1/products/{setup_product.id}", json={"name": setup_product.name}, headers={"If-Match": '"7"'}
    )

    assert response.status_code == status.HTTP_200_OK
    assert response.json()["version"] == 1


async def test_update_product_compares_against_the_locked_row(
    api_client_superuser: AsyncClient, db_session: AsyncSession, setup_product: Product
) -> None:
    """The version check reads the row under the lock, not the instance the auth dependency loaded first.

    The session is shared with the request, so the dependency's read returns this in-memory
    instance; a stale in-memory version must not let a replayed edit through.
    """
    await db_session.execute(
        update(Product).where(Product.id == setup_product.id).values(version=2),
        execution_options={"synchronize_session": False},
    )
    assert setup_product.version == 1  # the identity map still holds the pre-update value

    response = await api_client_superuser.patch(
        f"/v1/products/{setup_product.id}", json={"name": UPDATED_PRODUCT_NAME}, headers=IF_MATCH_FRESH
    )

    assert response.status_code == status.HTTP_412_PRECONDITION_FAILED


async def test_delete_product(api_client_superuser: AsyncClient, setup_product: Product) -> None:
    """DELETE /products/{id} removes the product."""
    response = await api_client_superuser.delete(f"/v1/products/{setup_product.id}")

    assert response.status_code == status.HTTP_204_NO_CONTENT


@pytest.mark.parametrize("mfa_enabled", [True, False])
async def test_superuser_moderates_another_users_product_only_with_mfa(
    api_client_superuser: AsyncClient,
    db_session: AsyncSession,
    db_superuser: User,
    db_product_type: ProductType,
    db_material: Material,
    mfa_enabled: bool,  # noqa: FBT001
    caplog: pytest.LogCaptureFixture,
) -> None:
    """An MFA superuser may correct and delete someone else's product, but never add content to it."""
    other_user = await UserFactory.create_async(session=db_session, is_active=True)
    other_product = await ProductFactory.create_async(
        session=db_session, owner_id=other_user.id, product_type_id=db_product_type.id
    )
    db_superuser.mfa_enabled = mfa_enabled
    await db_session.flush()
    moderated = status.HTTP_200_OK if mfa_enabled else status.HTTP_404_NOT_FOUND

    with caplog.at_level(logging.INFO, logger="audit"):
        patch_response = await api_client_superuser.patch(
            f"/v1/products/{other_product.id}", json={"name": UPDATED_PRODUCT_NAME}, headers=IF_MATCH_FRESH
        )
    upload_response = await api_client_superuser.post(
        f"/v1/products/{other_product.id}/images",
        # NOTE: ownership is checked before the file is read, so the bytes need not be a real image.
        files={"file": ("image.gif", b"GIF89a", "image/gif")},
    )
    materials_response = await api_client_superuser.post(
        f"/v1/products/{other_product.id}/materials",
        json=[{"material_id": db_material.id, "quantity": BOM_QUANTITY, "unit": BOM_UNIT}],
    )
    delete_response = await api_client_superuser.delete(f"/v1/products/{other_product.id}")

    assert patch_response.status_code == moderated
    if mfa_enabled:
        # The edit itself is audited, not only the moderation access that preceded it.
        assert any(getattr(r, "action", None) == "update" for r in caplog.records)
    assert upload_response.status_code == status.HTTP_404_NOT_FOUND
    assert materials_response.status_code == status.HTTP_404_NOT_FOUND
    assert delete_response.status_code == (status.HTTP_204_NO_CONTENT if mfa_enabled else status.HTTP_404_NOT_FOUND)


async def test_non_owner_cannot_update_product(api_client_user: AsyncClient, setup_product: Product) -> None:
    """PATCH /products/{id} hides products owned by another user."""
    response = await api_client_user.patch(
        f"/v1/products/{setup_product.id}", json={"name": UPDATED_PRODUCT_NAME}, headers=IF_MATCH_FRESH
    )

    assert response.status_code == status.HTTP_404_NOT_FOUND


async def test_non_owner_cannot_delete_product(api_client_user: AsyncClient, setup_product: Product) -> None:
    """DELETE /products/{id} hides products owned by another user."""
    response = await api_client_user.delete(f"/v1/products/{setup_product.id}")

    assert response.status_code == status.HTTP_404_NOT_FOUND


async def test_product_media_reads_are_public(api_client: AsyncClient, setup_product: Product) -> None:
    """Base-product media reads should not require ownership."""
    files_response = await api_client.get(f"/v1/products/{setup_product.id}/files")
    images_response = await api_client.get(f"/v1/products/{setup_product.id}/images")

    assert files_response.status_code == status.HTTP_200_OK
    assert images_response.status_code == status.HTTP_200_OK


async def test_current_user_products_filter(
    api_client_superuser: AsyncClient,
    db_session: AsyncSession,
    setup_product: Product,
    db_product_type: ProductType,
) -> None:
    """GET /v1/products?owner=me returns only the authenticated user's products."""
    other_user = await UserFactory.create_async(session=db_session, is_active=True)
    other_product = await ProductFactory.create_async(
        session=db_session, owner_id=other_user.id, product_type_id=db_product_type.id
    )

    response = await api_client_superuser.get("/v1/products?owner=me")

    assert response.status_code == status.HTTP_200_OK
    ids = [item["id"] for item in response.json()["items"]]
    assert setup_product.id in ids
    assert other_product.id not in ids


async def test_product_materials_reject_component_ids(
    api_client_superuser: AsyncClient,
    setup_product_graph: ProductGraph,
) -> None:
    """Product material routes are scoped to base products only."""
    response = await api_client_superuser.get(f"/v1/products/{setup_product_graph.component.id}/materials")

    assert response.status_code == status.HTTP_404_NOT_FOUND


async def test_sorting_products_by_product_type_name_keeps_untyped_products(
    api_client: AsyncClient,
    db_session: AsyncSession,
    db_superuser: User,
    db_product_type: ProductType,
) -> None:
    """order_by=product_type_name must not drop products with no product_type.

    The join `apply_filter` adds for a sort-only relationship field must be an outer
    join; an inner join would silently exclude every product_type_id=NULL row.
    """
    typed_product = Product(
        owner_id=db_superuser.id, name=f"{PRODUCT_BASE_NAME}Typed", brand=BRAND_X, product_type=db_product_type
    )
    untyped_product = Product(owner_id=db_superuser.id, name=f"{PRODUCT_BASE_NAME}Untyped", brand=BRAND_X)
    db_session.add_all([typed_product, untyped_product])
    await db_session.flush()

    response = await api_client.get("/v1/products?order_by=product_type_name")

    assert response.status_code == status.HTTP_200_OK, response.text
    ids = [item["id"] for item in response.json()["items"]]
    assert typed_product.id in ids
    assert untyped_product.id in ids


async def _ranked_products(db_session: AsyncSession, owner: User, product_type: ProductType) -> dict[str, Product]:
    """Make a 20-day-old complete product, a new empty one and a new one with only a photo."""
    old_complete = Product(
        owner_id=owner.id,
        name=f"{PRODUCT_BASE_NAME}OldComplete",
        brand=BRAND_X,
        description=PRODUCT_DESC,
        product_type=product_type,
        weight_g=WEIGHT_500,
        height_cm=HEIGHT_10,
        created_at=datetime.now(UTC) - timedelta(days=20),
    )
    new_empty = Product(owner_id=owner.id, name=f"{PRODUCT_BASE_NAME}NewEmpty")
    new_photo = Product(owner_id=owner.id, name=f"{PRODUCT_BASE_NAME}NewPhoto")
    db_session.add_all([old_complete, new_empty, new_photo])
    await db_session.flush()
    db_session.add_all(
        Image(filename="i.png", file="i.png", upload_size_bytes=1, parent_type=MediaParentType.PRODUCT, parent_id=p.id)
        for p in (old_complete, new_photo)
    )
    await db_session.flush()
    # The image trigger is deferred to commit, which the test transaction never reaches.
    await db_session.execute(text("SET CONSTRAINTS ALL IMMEDIATE"))
    return {"old_complete": old_complete, "new_empty": new_empty, "new_photo": new_photo}


def _order(response_items: list[dict], products: dict[str, Product]) -> list[str]:
    names_by_id = {product.id: name for name, product in products.items()}
    return [names_by_id[item["id"]] for item in response_items if item["id"] in names_by_id]


async def test_sorting_products_by_recommended_rank_mixes_recency_and_completeness(
    api_client: AsyncClient, db_session: AsyncSession, db_superuser: User, db_product_type: ProductType
) -> None:
    """Full completeness is worth 30 days of recency.

    A new photo-only record (+11 days) beats a complete one 20 days old (+10 days), which
    beats a new empty one.
    """
    products = await _ranked_products(db_session, db_superuser, db_product_type)

    response = await api_client.get("/v1/products?order_by=-recommended_rank")

    assert response.status_code == status.HTTP_200_OK, response.text
    assert _order(response.json()["items"], products) == ["new_photo", "old_complete", "new_empty"]


@pytest.mark.parametrize(("value", "expect_parent"), [("true", True), ("false", False)])
async def test_has_components_filter_splits_products_with_and_without_components(
    api_client: AsyncClient,
    db_session: AsyncSession,
    setup_product_graph: ProductGraph,
    value: str,
    expect_parent: bool,  # noqa: FBT001
) -> None:
    """has_components keeps base products with at least one component, or only those with none."""
    parent = setup_product_graph.product
    leaf = Product(owner_id=parent.owner_id, name=f"{PRODUCT_BASE_NAME}Leaf", brand=BRAND_X)
    db_session.add(leaf)
    await db_session.flush()

    response = await api_client.get("/v1/products", params={"has_components": value})

    assert response.status_code == status.HTTP_200_OK, response.text
    ids = {item["id"] for item in response.json()["items"]}
    assert (parent.id in ids) is expect_parent
    assert (leaf.id in ids) is not expect_parent


async def test_completeness_filter_keeps_complete_records(
    api_client: AsyncClient, db_session: AsyncSession, db_superuser: User, db_product_type: ProductType
) -> None:
    """completeness[ge]=1 keeps only records with every checklist field filled."""
    products = await _ranked_products(db_session, db_superuser, db_product_type)

    response = await api_client.get("/v1/products", params={"completeness[ge]": "1"})

    assert response.status_code == status.HTTP_200_OK, response.text
    assert _order(response.json()["items"], products) == ["old_complete"]


async def _ranked_products_with_components(
    db_session: AsyncSession, owner: User, product_type: ProductType
) -> dict[str, Product]:
    """Add to the ranked products two components of ``old_complete``.

    ``c_parent`` (completeness 0) has a sub-component; ``c_photo`` (0.75) has none.
    """
    products = await _ranked_products(db_session, owner, product_type)
    parent = products["old_complete"]
    c_parent = Product(owner_id=owner.id, name=f"{COMPONENT_NAME}Parent", parent=parent, amount_in_parent=1)
    c_photo = Product(owner_id=owner.id, name=f"{COMPONENT_NAME}Photo", parent=parent, amount_in_parent=1)
    sub = Product(owner_id=owner.id, name=f"{COMPONENT_NAME}Sub", parent=c_parent, amount_in_parent=1)
    db_session.add_all([c_parent, c_photo, sub])
    await db_session.flush()
    db_session.add(
        Image(
            filename="i.png",
            file="i.png",
            upload_size_bytes=1,
            parent_type=MediaParentType.PRODUCT,
            parent_id=c_photo.id,
        )
    )
    await db_session.flush()
    return {**products, "c_parent": c_parent, "c_photo": c_photo}


@pytest.mark.parametrize("endpoint", ["list", "export", "components"])
@pytest.mark.parametrize(
    ("params", "expected"),
    [
        ({"has_components": "true"}, {"list": {"old_complete"}, "components": {"c_parent"}}),
        ({"completeness[le]": "0.5"}, {"list": {"new_empty", "new_photo"}, "components": {"c_parent"}}),
        ({"completeness[ge]": "0.5"}, {"list": {"old_complete"}, "components": {"c_photo"}}),
    ],
)
async def test_component_and_completeness_filters_apply_on_every_product_list(
    api_client: AsyncClient,
    db_session: AsyncSession,
    db_superuser: User,
    db_product_type: ProductType,
    endpoint: str,
    params: dict[str, str],
    expected: dict[str, set[str]],
) -> None:
    """The product list, the export and a product's components list all honour the new filters."""
    products = await _ranked_products_with_components(db_session, db_superuser, db_product_type)
    url = {
        "list": "/v1/products",
        "export": "/v1/products/export",
        "components": f"/v1/products/{products['old_complete'].id}/components",
    }[endpoint]
    if endpoint == "export":
        params = {**params, "format": "json"}

    response = await api_client.get(url, params=params)

    assert response.status_code == status.HTTP_200_OK, response.text
    body = response.json()
    items = body if endpoint == "export" else body["items"]
    assert set(_order(items, products)) == expected["components" if endpoint == "components" else "list"]


@pytest.mark.parametrize("value", ["nan", "inf", "-inf", "-1", "2"])
@pytest.mark.parametrize("op", ["ge", "le"])
async def test_completeness_filter_rejects_values_outside_zero_to_one(
    api_client: AsyncClient, op: str, value: str
) -> None:
    """Completeness takes a share from 0 to 1; NaN would otherwise match every row."""
    response = await api_client.get("/v1/products", params={f"completeness[{op}]": value})

    assert response.status_code == status.HTTP_422_UNPROCESSABLE_CONTENT, response.text


async def test_product_materials_filter_by_material_name(
    api_client_superuser: AsyncClient,
    db_session: AsyncSession,
    setup_product: Product,
) -> None:
    """GET /products/{id}/materials?material_name= must not 500 and must match by name.

    list_material_links_for_product previously added its own `.join(Material)` on top of
    the join `apply_filter` adds for a `material_name` filter, producing an ambiguous
    second join to the same table.
    """
    material = Material(name="Steel")
    db_session.add(material)
    await db_session.flush()
    create_response = await api_client_superuser.post(
        f"/v1/products/{setup_product.id}/materials",
        json=[{"material_id": material.id, "quantity": BOM_QUANTITY, "unit": BOM_UNIT}],
    )
    assert create_response.status_code == status.HTTP_201_CREATED

    filtered_response = await api_client_superuser.get(f"/v1/products/{setup_product.id}/materials?material_name=steel")
    unfiltered_response = await api_client_superuser.get(f"/v1/products/{setup_product.id}/materials")

    assert filtered_response.status_code == status.HTTP_200_OK, filtered_response.text
    assert [item["material_id"] for item in filtered_response.json()] == [material.id]
    assert unfiltered_response.status_code == status.HTTP_200_OK
    assert [item["material_id"] for item in unfiltered_response.json()] == [material.id]


async def test_product_material_added_twice_is_a_conflict(
    api_client_superuser: AsyncClient,
    db_session: AsyncSession,
    setup_product: Product,
) -> None:
    """A second POST of a material already in the bill of materials answers 409 and keeps one row."""
    material = Material(name="Copper")
    db_session.add(material)
    await db_session.flush()
    path = f"/v1/products/{setup_product.id}/materials"
    payload = [{"material_id": material.id, "quantity": BOM_QUANTITY, "unit": BOM_UNIT}]

    first = await api_client_superuser.post(path, json=payload)
    # The app shares this test session; each real request loads the bill of materials afresh.
    db_session.expire(setup_product, ["bill_of_materials"])
    second = await api_client_superuser.post(path, json=payload)

    assert first.status_code == status.HTTP_201_CREATED, first.text
    assert second.status_code == status.HTTP_409_CONFLICT, second.text
    assert len((await api_client_superuser.get(path)).json()) == 1


async def test_product_videos_reject_component_ids(
    api_client_superuser: AsyncClient,
    setup_product_graph: ProductGraph,
) -> None:
    """Product video routes are scoped to base products only."""
    response = await api_client_superuser.get(f"/v1/products/{setup_product_graph.component.id}/videos")

    assert response.status_code == status.HTTP_404_NOT_FOUND


async def test_product_video_lifecycle(
    api_client_superuser: AsyncClient,
    setup_product: Product,
) -> None:
    """A product video can be created, read back, updated and deleted."""
    create_response = await api_client_superuser.post(
        f"/v1/products/{setup_product.id}/videos",
        json={"url": "https://example.com/teardown", "title": "Teardown"},
    )
    assert create_response.status_code == status.HTTP_201_CREATED, create_response.text
    video_id = create_response.json()["id"]

    read_response = await api_client_superuser.get(f"/v1/products/{setup_product.id}/videos/{video_id}")
    assert read_response.status_code == status.HTTP_200_OK
    assert read_response.json()["title"] == "Teardown"

    update_response = await api_client_superuser.patch(
        f"/v1/products/{setup_product.id}/videos/{video_id}",
        json={"title": "Teardown, take two"},
    )
    assert update_response.status_code == status.HTTP_200_OK, update_response.text
    assert update_response.json()["title"] == "Teardown, take two"

    delete_response = await api_client_superuser.delete(f"/v1/products/{setup_product.id}/videos/{video_id}")
    assert delete_response.status_code == status.HTTP_204_NO_CONTENT

    assert (
        await api_client_superuser.get(f"/v1/products/{setup_product.id}/videos/{video_id}")
    ).status_code == status.HTTP_404_NOT_FOUND


@pytest.mark.parametrize("method", ["get", "patch", "delete"])
async def test_product_video_routes_reject_a_video_from_another_product(
    api_client_superuser: AsyncClient,
    db_session: AsyncSession,
    db_superuser: User,
    db_product_type: ProductType,
    setup_product: Product,
    method: str,
) -> None:
    """A video id only resolves under the product that owns it (400, the repo-wide mismatch code)."""
    other_product = Product(
        owner_id=db_superuser.id, name=NEW_PRODUCT_NAME, brand=BRAND_X, product_type=db_product_type
    )
    db_session.add(other_product)
    await db_session.flush()
    created = await api_client_superuser.post(
        f"/v1/products/{setup_product.id}/videos",
        json={"url": "https://example.com/teardown"},
    )
    video_id = created.json()["id"]

    url = f"/v1/products/{other_product.id}/videos/{video_id}"
    response = await api_client_superuser.request(method.upper(), url, json={} if method == "patch" else None)

    assert response.status_code == status.HTTP_400_BAD_REQUEST, response.text


async def test_owner_me_without_a_session_is_unauthorized_not_an_error(api_client: AsyncClient) -> None:
    """``owner=me`` needs someone to be "me".

    Without the check the filter reads the id off an absent user, so an anonymous
    request would get a 500 where the honest answer is that it must sign in.
    """
    response = await api_client.get("/v1/products?owner=me")

    assert response.status_code == status.HTTP_401_UNAUTHORIZED
    assert response.json()["detail"] == "Sign in to view your products."


async def test_delete_product_with_components(
    api_client_superuser: AsyncClient,
    db_session: AsyncSession,
) -> None:
    """DELETE /products/{id} removes a product that still has two levels of components.

    Detail reads load a product's components under ``raiseload("*")``. The delete must
    not hand those stale instances to the flush: walking ``product_type`` on them raises
    ``lazy='raise'``, but only when a component makes the cascade walk at all.
    """
    created = await api_client_superuser.post("/v1/products", json={"name": PRODUCT_BASE_NAME})
    assert created.status_code == status.HTTP_201_CREATED, created.text
    product_id = created.json()["id"]
    component_ids = []
    for index in range(4):
        component = await api_client_superuser.post(
            f"/v1/products/{product_id}/components",
            json={"name": f"{COMPONENT_NAME}{index}", "amount_in_parent": 1},
        )
        assert component.status_code == status.HTTP_201_CREATED, component.text
        component_ids.append(component.json()["id"])
    # A second level, so the cascade has to reach below the direct components too.
    sub_component = await api_client_superuser.post(
        f"/v1/components/{component_ids[0]}/components",
        json={"name": f"{COMPONENT_NAME}-sub", "amount_in_parent": 1},
    )
    assert sub_component.status_code == status.HTTP_201_CREATED, sub_component.text
    component_ids.append(sub_component.json()["id"])

    # The detail read is what lets this test catch the failure: it is the only route that
    # applies raiseload("*"), leaving the components in this session's identity map as
    # stale instances the delete could hand to the flush. Without it the test passes
    # even when the delete reuses them.
    detail = await api_client_superuser.get(f"/v1/products/{product_id}")
    assert detail.status_code == status.HTTP_200_OK, detail.text

    response = await api_client_superuser.delete(f"/v1/products/{product_id}")

    assert response.status_code == status.HTTP_204_NO_CONTENT, response.text
    assert await db_session.get(Product, product_id) is None
    for component_id in component_ids:
        assert await db_session.get(Product, component_id) is None


@pytest.mark.parametrize(
    "search", ["Northstar VX-430", "northstar VX 430", "VX-430", "VX430", "northstarVX430", "VX\u2011430"]
)
async def test_product_search_ranks_exact_model_before_terms_in_description(
    api_client_light: AsyncClient, db_session: AsyncSession, db_superuser: User, search: str
) -> None:
    """An exact model takes the first page even when another record repeats the query."""
    exact = Product(owner_id=db_superuser.id, name="Notebook", brand="Northstar", model="VX-430")
    near = Product(
        owner_id=db_superuser.id,
        name="Notebook Plus",
        brand="Northstar",
        model="VX-431",
        description="Northstar VX-430, VX430, NorthstarVX430 and VX 430 are all older notebook models. " * 3,
    )
    db_session.add_all([near, exact])
    await db_session.flush()

    page = await api_client_light.get("/v1/products", params={"search": search, "size": 1})

    assert page.status_code == status.HTTP_200_OK
    assert page.json()["total"] == 2
    assert [item["id"] for item in page.json()["items"]] == [exact.id]

    next_page = await api_client_light.get("/v1/products", params={"search": search, "size": 1, "page": 2})
    assert next_page.status_code == status.HTTP_200_OK
    assert [item["id"] for item in next_page.json()["items"]] == [near.id]

    sorted_page = await api_client_light.get("/v1/products", params={"search": search, "size": 1, "order_by": "-name"})
    assert sorted_page.status_code == status.HTTP_200_OK
    assert [item["id"] for item in sorted_page.json()["items"]] == [near.id]

    exported = await api_client_light.get("/v1/products/export", params={"search": search, "format": "json"})
    assert exported.status_code == status.HTTP_200_OK
    assert [item["id"] for item in exported.json()] == [exact.id, near.id]


@pytest.mark.parametrize(
    ("brand", "model", "search"),
    [
        ("Café", "VX-430", "Cafe\u0301VX430"),
        ("Cafe\u0301", "VX-430", "CaféVX430"),
        ("Northstar", "VX-Re\u0301-430", "VXRé430"),
    ],
)
async def test_product_lookup_matches_decomposed_unicode(
    api_client_light: AsyncClient, db_session: AsyncSession, db_superuser: User, brand: str, model: str, search: str
) -> None:
    """Canonical identity matches regardless of how the query and stored text encode accents."""
    product = Product(owner_id=db_superuser.id, name="Notebook", brand=brand, model=model)
    near = Product(
        owner_id=db_superuser.id, name="Notebook Plus", brand=brand, model="VX-431", description=f"See {search}."
    )
    db_session.add_all([near, product])
    await db_session.flush()

    page = await api_client_light.get("/v1/products", params={"search": search, "size": 1})

    assert page.status_code == status.HTTP_200_OK
    assert [item["id"] for item in page.json()["items"]] == [product.id]


async def test_canonically_equivalent_code_keeps_its_verbatim_rank(
    api_client_light: AsyncClient, db_session: AsyncSession, db_superuser: User
) -> None:
    """A differently encoded exact code outranks a model with different punctuation."""
    exact = Product(owner_id=db_superuser.id, name="Notebook", brand="Cafe\u0301", model="VX-Re\u0301-430")
    alias = Product(owner_id=db_superuser.id, name="Notebook Plus", brand="Café", model="VXRé430")
    db_session.add_all([alias, exact])
    await db_session.flush()

    for query in ("VX-Ré-430", "Café VX-Ré-430"):
        page = await api_client_light.get("/v1/products", params={"search": query, "size": 1})
        assert page.status_code == status.HTTP_200_OK
        assert [item["id"] for item in page.json()["items"]] == [exact.id]


@pytest.mark.parametrize("search", ["northstar vx-430", "vx-430"])
async def test_product_lookup_identity_distinguishes_all_three_relevance_tiers(
    db_session: AsyncSession, db_superuser: User, search: str
) -> None:
    """Only whole model codes qualify, with a higher score for the verbatim spelling."""
    examples = [
        ("  Northstar ", " VX-430 ", True, 2),
        ("northstar", "VX430", True, 1),
        ("Northstar", "VX-430X", False, 0),
        ("Northstar VX-430", None, False, 0),
    ]
    products = [
        Product(owner_id=db_superuser.id, name="Notebook", brand=brand, model=model) for brand, model, _, _ in examples
    ]
    db_session.add_all(products)
    await db_session.flush()
    identity = ProductFilter().with_search(search).search_identity()
    assert identity is not None
    rows = await db_session.execute(
        select(identity.matches, identity.priority)
        .where(Product.id.in_([product.id for product in products]))
        .order_by(Product.id)
    )
    assert rows.all() == [(matches, priority) for _, _, matches, priority in examples]


async def test_verbatim_product_code_wins_over_normalized_alias(
    api_client_light: AsyncClient, db_session: AsyncSession, db_superuser: User
) -> None:
    """A variant differing only in hyphen placement is still a different model."""
    alias = Product(owner_id=db_superuser.id, name="Notebook Plus", brand="Northstar", model="VX-430")
    exact = Product(owner_id=db_superuser.id, name="Notebook", brand="Northstar", model="VX4-30")
    not_equivalent = Product(owner_id=db_superuser.id, name="Notebook Pro", brand="Northstar", model="VX4-30+")
    db_session.add_all([alias, exact, not_equivalent])
    await db_session.flush()

    for query in ("VX4-30", "Northstar VX4-30"):
        response = await api_client_light.get("/v1/products", params={"search": query})
        assert response.status_code == status.HTTP_200_OK
        assert [item["id"] for item in response.json()["items"]][:2] == [exact.id, alias.id]

    plus = await api_client_light.get("/v1/products", params={"search": "VX4-30+"})
    assert plus.status_code == status.HTTP_200_OK
    assert plus.json()["items"][0]["id"] == not_equivalent.id

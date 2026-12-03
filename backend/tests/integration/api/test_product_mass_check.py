"""The mass-check read route and the weight confirmation on product updates."""

from typing import TYPE_CHECKING

import pytest
from fastapi import status
from sqlalchemy import select

from app.api.common.models.enums import Unit
from app.api.data_collection.models.product import MaterialProductLink, Product
from tests.constants import IF_MATCH_FRESH

if TYPE_CHECKING:
    from httpx import AsyncClient
    from sqlalchemy.ext.asyncio import AsyncSession

    from app.api.auth.models import User
    from app.api.reference_data.models import Material, ProductType
    from tests.fixtures.data import ProductGraph

pytestmark = pytest.mark.api


@pytest.fixture
async def slipped_router(db_session: AsyncSession, db_superuser: User, db_material: Material) -> Product:
    """A fictional router whose heat sink was typed 7,450 g for 74.50 g, two levels down."""
    root = Product(owner_id=db_superuser.id, name="Hyperion mesh router", weight_g=600)
    board = Product(owner_id=db_superuser.id, name="Board assembly", weight_g=280, parent=root, amount_in_parent=1)
    Product(owner_id=db_superuser.id, name="Main board", weight_g=205.5, parent=board, amount_in_parent=1)
    sink = Product(owner_id=db_superuser.id, name="Heat sink", weight_g=7450, parent=board, amount_in_parent=1)
    Product(owner_id=db_superuser.id, name="Housing", weight_g=318, parent=root, amount_in_parent=1)
    sink.bill_of_materials = [MaterialProductLink(material_id=db_material.id, quantity=74.5, unit=Unit.GRAM)]
    db_session.add(root)
    await db_session.flush()
    return root


async def test_mass_check_reports_the_whole_tree(api_client_light: AsyncClient, slipped_router: Product) -> None:
    """Findings come from every level, and the summary compares the product with its first-level parts."""
    response = await api_client_light.get(f"/v1/products/{slipped_router.id}/mass-check")

    assert response.status_code == status.HTTP_200_OK
    body = response.json()
    assert (body["recorded_g"], body["parts_g"], body["gap_g"]) == (600, 598, 2)
    by_rule = {(f["rule"], f["node_name"]): f for f in body["findings"]}
    heavier = by_rule["component_heavier_than_parent", "Heat sink"]
    assert (heavier["severity"], heavier["suggested_g"], heavier["confirmed"]) == ("error", 74.5, False)
    assert by_rule["parts_exceed_parent", "Board assembly"]["severity"] == "error"
    assert by_rule["leaf_sum_mismatch", "Hyperion mesh router"]["severity"] == "warning"


async def test_mass_check_uses_type_and_description_to_recognize_materials(
    api_client_light: AsyncClient, db_session: AsyncSession, db_superuser: User, db_product_type: ProductType
) -> None:
    """A type and a description tag each count as material data, even without a bill of materials."""
    product = Product(owner_id=db_superuser.id, name="Otter fan", weight_g=30)
    for name, metadata in (
        ("Motor", {"product_type_id": db_product_type.id}),
        ("Housing", {"description": "Reused housing.\nMaterial: ABS"}),
        ("Grille", {}),
    ):
        Product(owner_id=db_superuser.id, name=name, weight_g=10, parent=product, amount_in_parent=1, **metadata)
    db_session.add(product)
    await db_session.flush()

    response = await api_client_light.get(f"/v1/products/{product.id}/mass-check")
    assert response.status_code == status.HTTP_200_OK
    assert [f["node_name"] for f in response.json()["findings"] if f["rule"] == "leaf_without_material"] == ["Grille"]


async def test_mass_check_of_a_component_or_missing_product_is_a_404(
    api_client_light: AsyncClient, setup_product_graph: ProductGraph
) -> None:
    """The route takes base products only; a component's findings come with its product's."""
    for product_id in (setup_product_graph.component.id, 999_999):
        response = await api_client_light.get(f"/v1/products/{product_id}/mass-check")
        assert response.status_code == status.HTTP_404_NOT_FOUND


async def test_mass_check_marks_confirmed_weights(
    api_client_superuser: AsyncClient, db_session: AsyncSession, slipped_router: Product
) -> None:
    """A confirmation sent with the component's update is stored and shows on its findings."""
    sink = (await db_session.execute(select(Product).where(Product.name == "Heat sink"))).scalar_one()
    patch = await api_client_superuser.patch(
        f"/v1/components/{sink.id}", json={"weight_confirmed": True}, headers=IF_MATCH_FRESH
    )
    assert patch.status_code == status.HTTP_200_OK
    assert patch.json()["weight_confirmed"] is True

    body = (await api_client_superuser.get(f"/v1/products/{slipped_router.id}/mass-check")).json()
    sink_findings = [f for f in body["findings"] if f["node_id"] == sink.id]
    assert sink_findings
    assert all(f["confirmed"] for f in sink_findings)


@pytest.mark.parametrize(
    ("update", "confirmed_after"),
    [
        pytest.param({"weight_g": 74.5}, False, id="new-weight-clears"),
        pytest.param({"amount_in_parent": 2}, False, id="new-amount-clears"),
        pytest.param({"weight_g": 74.5, "weight_confirmed": True}, True, id="resent-confirmation-holds"),
        pytest.param({"name": "Heat spreader"}, True, id="other-fields-keep-it"),
        pytest.param({"weight_g": 7450}, True, id="same-weight-keeps-it"),
    ],
)
@pytest.mark.usefixtures("slipped_router")
async def test_changing_the_weight_or_amount_clears_the_confirmation(
    api_client_superuser: AsyncClient,
    db_session: AsyncSession,
    update: dict[str, object],
    *,
    confirmed_after: bool,
) -> None:
    """A confirmation vouches for one weight and amount; a new value needs a new confirmation."""
    sink = (await db_session.execute(select(Product).where(Product.name == "Heat sink"))).scalar_one()
    sink.weight_confirmed = True
    await db_session.flush()

    response = await api_client_superuser.patch(f"/v1/components/{sink.id}", json=update, headers=IF_MATCH_FRESH)

    assert response.status_code == status.HTTP_200_OK
    assert response.json()["weight_confirmed"] is confirmed_after


@pytest.mark.parametrize(("field", "value"), [("weight_g", "Infinity"), ("height_cm", "Infinity"), ("weight_g", "NaN")])
async def test_a_non_finite_measurement_is_a_422(
    api_client_superuser: AsyncClient, setup_product: Product, field: str, value: str
) -> None:
    """Infinity passes ``gt=0``, so it is refused explicitly; the 422 names the field instead of failing to render."""
    response = await api_client_superuser.patch(
        f"/v1/products/{setup_product.id}",
        content=f'{{"{field}": {value}}}',
        headers={**IF_MATCH_FRESH, "Content-Type": "application/json"},
    )

    assert response.status_code == status.HTTP_422_UNPROCESSABLE_CONTENT
    (error,) = response.json()["detail"]
    assert (error["loc"][-1], error["input"]) == (field, {"Infinity": "inf", "NaN": "nan"}[value])


async def test_an_impossible_weight_is_saved_not_refused(
    api_client_superuser: AsyncClient, setup_product_graph: ProductGraph
) -> None:
    """The API stores a component heavier than its parent: offline saves replay later and must not be lost."""
    product, component = setup_product_graph.product, setup_product_graph.component
    await api_client_superuser.patch(f"/v1/products/{product.id}", json={"weight_g": 10}, headers=IF_MATCH_FRESH)

    response = await api_client_superuser.patch(
        f"/v1/components/{component.id}", json={"weight_g": 500}, headers=IF_MATCH_FRESH
    )

    assert response.status_code == status.HTTP_200_OK
    assert response.json()["weight_g"] == 500

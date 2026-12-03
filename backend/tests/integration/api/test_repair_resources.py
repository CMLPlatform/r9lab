"""The product page's repair panel route, through the app with a real database session."""

from typing import TYPE_CHECKING

import pytest
from fastapi import status

if TYPE_CHECKING:
    from httpx import AsyncClient

    from app.api.data_collection.models.product import Product
    from tests.fixtures.data import ProductGraph

pytestmark = pytest.mark.api


async def test_repair_resources_read_the_type_and_survive_an_unreadable_search(
    api_client: AsyncClient, setup_product: Product
) -> None:
    """The test client's outbound transport answers an empty 200, which the route reports as unavailable.

    Asked twice, so the session the route hands back before searching is still usable.
    """
    url = f"/v1/products/{setup_product.id}/repair-resources"

    for _ in range(2):
        response = await api_client.get(url)
        assert response.status_code == status.HTTP_200_OK
        assert "no-store" in response.headers["Cache-Control"]
        body = response.json()
        assert body["ifixit"]["available"] is False
        assert body["ifixit"]["guides"] == []
        assert body["open_repair"]["category"] == "Power tool"
        assert body["open_repair"]["source"]["licence"] == "CC BY-SA 4.0"


async def test_repair_resources_refuse_a_component(api_client: AsyncClient, setup_product_graph: ProductGraph) -> None:
    """Components have no repair panel; their id is not a base product."""
    response = await api_client.get(f"/v1/products/{setup_product_graph.component.id}/repair-resources")

    assert response.status_code == status.HTTP_404_NOT_FOUND

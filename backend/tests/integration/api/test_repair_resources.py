"""Repair outcomes and guides through the app and a real database session."""

import asyncio
from typing import TYPE_CHECKING

import httpx
import pytest
from pydantic import SecretStr

from app.api.common.routers.dependencies import get_external_http_client
from app.core.config.core import settings

if TYPE_CHECKING:
    from fastapi import FastAPI

    from app.api.data_collection.models.product import Product
    from tests.fixtures.data import ProductGraph

pytestmark = pytest.mark.api


async def test_outcomes_return_while_a_guide_search_is_pending(
    api_client: httpx.AsyncClient, setup_product: Product, test_app: FastAPI, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Local outcomes can return while the guide request waits for iFixit."""
    monkeypatch.setattr(settings, "ifixit_api_key", SecretStr("fictional-ifixit-key"))
    requested = asyncio.Event()
    release = asyncio.Event()

    async def ifixit_reply(_request: httpx.Request) -> httpx.Response:
        requested.set()
        await release.wait()
        return httpx.Response(200, json={})

    async with httpx.AsyncClient(transport=httpx.MockTransport(ifixit_reply)) as outbound:

        async def override_http_client() -> httpx.AsyncClient:
            return outbound

        test_app.dependency_overrides[get_external_http_client] = override_http_client
        url = f"/v1/products/{setup_product.id}"
        async with asyncio.TaskGroup() as tasks:
            guide_request = tasks.create_task(api_client.get(f"{url}/repair-guides"))
            try:
                async with asyncio.timeout(2):
                    await requested.wait()
                    outcomes = await api_client.get(f"{url}/repair-outcomes")
                assert not guide_request.done()
                assert outcomes.status_code == httpx.codes.OK
                assert "no-store" in outcomes.headers["Cache-Control"]
                assert outcomes.json()["category"] == "Power tool"
                assert outcomes.json()["source"]["licence"] == "CC BY-SA 4.0"
            finally:
                release.set()

    guides = guide_request.result()
    assert guides.status_code == httpx.codes.OK
    assert "no-store" in guides.headers["Cache-Control"]
    assert guides.json()["status"] == "unavailable"
    assert guides.json()["guides"] == []


@pytest.mark.parametrize("endpoint", ["repair-outcomes", "repair-guides"])
async def test_repair_endpoints_refuse_a_component(
    api_client: httpx.AsyncClient, setup_product_graph: ProductGraph, endpoint: str
) -> None:
    """Only base products have a repair panel."""
    response = await api_client.get(f"/v1/products/{setup_product_graph.component.id}/{endpoint}")
    assert response.status_code == httpx.codes.NOT_FOUND

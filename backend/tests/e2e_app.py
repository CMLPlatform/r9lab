"""E2E API entry point with a fixed response for the repair panel's iFixit lookup."""

from typing import TYPE_CHECKING
from urllib.parse import urlsplit

from fastapi import Request
from httpx import AsyncClient, MockTransport, Response
from httpx import Request as HTTPXRequest

from app.api.application.repair_reuse import IFIXIT_SEARCH_URL
from app.api.common.routers.dependencies import get_external_http_client
from app.main import app

if TYPE_CHECKING:
    from collections.abc import AsyncIterator

_SEARCH_URL = urlsplit(IFIXIT_SEARCH_URL)
_IFIXIT_FIXTURE_KEY = "e2e-ifixit-fixture"
_GUIDE = {
    "dataType": "guide",
    "title": "HP ProBook 430 G2 Battery Replacement",
    "url": "https://www.ifixit.com/Guide/Example/101",
    "category": "HP ProBook 430 G2",
    "username": "E2E fixture",
}


def _ifixit_response(request: HTTPXRequest) -> Response:
    url = request.url
    if (url.scheme, url.host) != (_SEARCH_URL.scheme, _SEARCH_URL.hostname):
        return Response(404)
    if not url.path.startswith(_SEARCH_URL.path):
        return Response(404)
    if request.headers.get("Authorization") != f"Bearer {_IFIXIT_FIXTURE_KEY}":
        return Response(401)
    return Response(200, json={"results": [_GUIDE]})


async def _e2e_http_client(request: Request) -> AsyncIterator[AsyncClient]:
    # Only guide reads use the fixture. The rest of the stack keeps its normal client.
    if not request.url.path.endswith("/repair-guides"):
        yield await get_external_http_client(request)
        return
    async with AsyncClient(transport=MockTransport(_ifixit_response)) as client:
        yield client


app.dependency_overrides[get_external_http_client] = _e2e_http_client

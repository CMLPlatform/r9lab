"""Tests for the composed backend middleware stack."""

from typing import TYPE_CHECKING

from fastapi import FastAPI, Request
from httpx import ASGITransport, AsyncClient

from app.core.config.core import settings
from app.core.config.models import Environment
from app.core.http_headers import REQUEST_ID_HEADER
from app.core.middleware import register_middleware
from app.core.middleware.method_policy import ALLOW_HEADER_VALUE, CORS_HTTP_METHODS
from app.core.middleware.response_policy import HSTS_HEADER_VALUE

if TYPE_CHECKING:
    import pytest


def _create_composed_middleware_app() -> FastAPI:
    app = FastAPI()
    register_middleware(app)

    @app.get("/health")
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.post("/v1/json")
    async def json_probe(request: Request) -> dict[str, object]:
        return {"payload": await request.json()}

    @app.get("/uploads/images/product.jpg")
    async def uploaded_image() -> dict[str, str]:
        return {"status": "uploaded"}

    return app


async def test_composed_middleware_wraps_trusted_host_failures(monkeypatch: pytest.MonkeyPatch) -> None:
    """Response policy must wrap framework-level responses created before routing."""
    monkeypatch.setattr(settings, "allowed_hosts", ["api.example.test"])
    monkeypatch.setattr(settings, "allowed_origins", ["https://app.example.test"])
    monkeypatch.setattr(settings, "cors_origin_regex", None)
    monkeypatch.setattr(settings, "environment", Environment.STAGING)

    app = _create_composed_middleware_app()

    async with AsyncClient(transport=ASGITransport(app=app), base_url="https://evil.example.test") as client:
        response = await client.get("/health")

    assert response.status_code == 400
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["strict-transport-security"] == HSTS_HEADER_VALUE


async def test_composed_middleware_relaxes_cross_origin_resource_policy_in_dev(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Dev should allow cross-port loopback image loads, scoped to the uploads mount only.

    App :8011 <-> api :8010; other responses keep the strict policy even in dev.
    """
    monkeypatch.setattr(settings, "allowed_hosts", ["*"])
    monkeypatch.setattr(settings, "allowed_origins", ["https://app.example.test"])
    monkeypatch.setattr(settings, "cors_origin_regex", None)
    monkeypatch.setattr(settings, "environment", Environment.DEV)

    app = _create_composed_middleware_app()

    async with AsyncClient(transport=ASGITransport(app=app), base_url="https://api.example.test") as client:
        uploads_response = await client.get("/uploads/images/product.jpg")
        health_response = await client.get("/health")

    assert uploads_response.headers["cross-origin-resource-policy"] == "cross-origin"
    assert health_response.headers["cross-origin-resource-policy"] == "same-site"


async def test_composed_middleware_relaxes_cross_origin_resource_policy_in_testing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The E2E rig needs the same relaxation: www :18013 and app :18011 <-> api :18010."""
    monkeypatch.setattr(settings, "allowed_hosts", ["*"])
    monkeypatch.setattr(settings, "allowed_origins", ["https://app.example.test"])
    monkeypatch.setattr(settings, "cors_origin_regex", None)
    monkeypatch.setattr(settings, "environment", Environment.TESTING)

    app = _create_composed_middleware_app()

    async with AsyncClient(transport=ASGITransport(app=app), base_url="https://api.example.test") as client:
        uploads_response = await client.get("/uploads/images/product.jpg")

    assert uploads_response.headers["cross-origin-resource-policy"] == "cross-origin"


async def test_composed_middleware_keeps_cross_origin_resource_policy_strict_when_deployed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Deployed environments must keep the fail-closed policy, uploads included.

    The relaxation is derived from the environment rather than configured, so
    there is no env var that could opt staging or prod into it.
    """
    monkeypatch.setattr(settings, "allowed_hosts", ["*"])
    monkeypatch.setattr(settings, "allowed_origins", ["https://app.example.test"])
    monkeypatch.setattr(settings, "cors_origin_regex", None)

    for environment in (Environment.PROD, Environment.STAGING):
        monkeypatch.setattr(settings, "environment", environment)
        app = _create_composed_middleware_app()

        async with AsyncClient(transport=ASGITransport(app=app), base_url="https://api.example.test") as client:
            uploads_response = await client.get("/uploads/images/product.jpg")
            health_response = await client.get("/health")

        assert uploads_response.headers["cross-origin-resource-policy"] == "same-site", environment
        assert health_response.headers["cross-origin-resource-policy"] == "same-site", environment


async def test_composed_middleware_exposes_request_id_through_cors(monkeypatch: pytest.MonkeyPatch) -> None:
    """CORS should let clients read the request ID and an export's download filename."""
    monkeypatch.setattr(settings, "allowed_hosts", ["*"])
    monkeypatch.setattr(settings, "allowed_origins", ["https://app.example.test"])
    monkeypatch.setattr(settings, "cors_origin_regex", None)

    app = _create_composed_middleware_app()

    async with AsyncClient(transport=ASGITransport(app=app), base_url="https://api.example.test") as client:
        response = await client.get("/health", headers={"Origin": "https://app.example.test"})

    assert response.status_code == 200
    assert response.headers[REQUEST_ID_HEADER]
    assert response.headers["access-control-expose-headers"] == f"{REQUEST_ID_HEADER}, Content-Disposition"


async def test_composed_middleware_preflight_allows_the_edge_e2e_key(monkeypatch: pytest.MonkeyPatch) -> None:
    """A keyed staging E2E run preflights every call; the browser needs X-E2E-Key allowed."""
    monkeypatch.setattr(settings, "allowed_hosts", ["*"])
    monkeypatch.setattr(settings, "allowed_origins", ["https://app.example.test"])
    monkeypatch.setattr(settings, "cors_origin_regex", None)

    app = _create_composed_middleware_app()

    async with AsyncClient(transport=ASGITransport(app=app), base_url="https://api.example.test") as client:
        response = await client.options(
            "/health",
            headers={
                "Origin": "https://app.example.test",
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "content-type, x-e2e-key",
            },
        )

    assert response.status_code == 200
    assert "x-e2e-key" in response.headers["access-control-allow-headers"].lower()


async def test_composed_middleware_preflight_allows_product_save_headers(monkeypatch: pytest.MonkeyPatch) -> None:
    """A preflight allows the record version and expected account on web saves."""
    monkeypatch.setattr(settings, "allowed_hosts", ["*"])
    monkeypatch.setattr(settings, "allowed_origins", ["https://app.example.test"])
    monkeypatch.setattr(settings, "cors_origin_regex", None)

    app = _create_composed_middleware_app()

    async with AsyncClient(transport=ASGITransport(app=app), base_url="https://api.example.test") as client:
        response = await client.options(
            "/v1/json",
            headers={
                "Origin": "https://app.example.test",
                "Access-Control-Request-Method": "PATCH",
                "Access-Control-Request-Headers": "content-type,if-match,x-expected-viewer",
            },
        )

    assert response.status_code == 200
    assert "if-match" in response.headers["access-control-allow-headers"].lower()
    assert "x-expected-viewer" in response.headers["access-control-allow-headers"].lower()


async def test_composed_middleware_keeps_api_guards(monkeypatch: pytest.MonkeyPatch) -> None:
    """Method policy, content negotiation, and request size limits should compose together."""
    monkeypatch.setattr(settings, "allowed_hosts", ["*"])
    monkeypatch.setattr(settings, "allowed_origins", ["https://app.example.test"])
    monkeypatch.setattr(settings, "cors_origin_regex", None)
    monkeypatch.setattr(settings, "request_body_limit_bytes", 8)

    app = _create_composed_middleware_app()

    async with AsyncClient(transport=ASGITransport(app=app), base_url="https://api.example.test") as client:
        method_response = await client.request("TRACE", "/health")
        negotiation_response = await client.get("/v1/json", headers={"Accept": "application/xml"})
        size_response = await client.post(
            "/v1/json",
            content=b'{"too":"large"}',
            headers={"Content-Type": "application/json"},
        )

    assert method_response.status_code == 405
    assert method_response.headers["allow"] == ALLOW_HEADER_VALUE
    assert negotiation_response.status_code == 406
    assert size_response.status_code == 413


async def test_composed_middleware_uses_shared_method_policy_for_cors(monkeypatch: pytest.MonkeyPatch) -> None:
    """CORS and 405 Allow headers should be derived from the same method policy."""
    monkeypatch.setattr(settings, "allowed_hosts", ["*"])
    monkeypatch.setattr(settings, "allowed_origins", ["https://app.example.test"])
    monkeypatch.setattr(settings, "cors_origin_regex", None)

    app = _create_composed_middleware_app()

    async with AsyncClient(transport=ASGITransport(app=app), base_url="https://api.example.test") as client:
        response = await client.options(
            "/health",
            headers={
                "Origin": "https://app.example.test",
                "Access-Control-Request-Method": "GET",
            },
        )

    assert response.status_code == 200
    assert response.headers["access-control-allow-methods"] == ", ".join(CORS_HTTP_METHODS)

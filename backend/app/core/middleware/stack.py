"""Composed HTTP middleware stack for the backend app."""

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from starlette.middleware.trustedhost import TrustedHostMiddleware

from app.core.config.core import settings
from app.core.config.models import Environment
from app.core.http_headers import EXPECTED_VIEWER_HEADER, IDEMPOTENCY_KEY_HEADER, REQUEST_ID_HEADER
from app.core.middleware.content_negotiation import register_content_negotiation_middleware
from app.core.middleware.cross_site import register_cross_site_request_middleware
from app.core.middleware.method_policy import CORS_HTTP_METHODS, register_method_policy_middleware
from app.core.middleware.request_id import register_request_id_middleware
from app.core.middleware.request_size import register_request_size_limit_middleware
from app.core.middleware.response_policy import register_response_policy_middleware


def register_middleware(app: FastAPI) -> None:
    """Install the backend middleware stack.

    Starlette wraps middleware in reverse registration order, so response
    policy is registered last to become the outermost layer.
    """
    # Innermost, so its 403 still carries the request id and the CORS and response headers.
    register_cross_site_request_middleware(app)
    register_request_id_middleware(app)
    register_method_policy_middleware(app)
    register_content_negotiation_middleware(app)
    register_request_size_limit_middleware(app)

    app.add_middleware(
        TrustedHostMiddleware,
        allowed_hosts=settings.allowed_hosts,
    )
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.allowed_origins,
        allow_origin_regex=settings.cors_origin_regex,
        allow_credentials=True,
        allow_methods=list(CORS_HTTP_METHODS),
        # X-E2E-Key is the edge's staging bot-skip credential (infra/cloudflare-zone). Chromium
        # sends Playwright's extra headers on cross-origin fetches, which turns every call into
        # a preflight; without this entry the browser refuses them all. The API ignores it.
        # If-Match carries the record version on product and component edits.
        allow_headers=[
            "Authorization",
            "Content-Type",
            "Accept",
            "If-Match",
            REQUEST_ID_HEADER,
            IDEMPOTENCY_KEY_HEADER,
            EXPECTED_VIEWER_HEADER,
            "X-E2E-Key",
        ],
        # Content-Disposition carries the export filename to cross-origin downloads.
        expose_headers=[REQUEST_ID_HEADER, "Content-Disposition"],
    )

    register_response_policy_middleware(
        app,
        enable_hsts=settings.environment in {Environment.STAGING, Environment.PROD},
        allow_uploads_cross_origin=settings.uploads_allow_cross_origin,
    )

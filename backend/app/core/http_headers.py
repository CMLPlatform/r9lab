"""Shared HTTP header/cookie constants and request helpers."""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from starlette.requests import Request

NO_STORE = "no-store"
SENSITIVE_CACHE_CONTROL = "no-store, no-cache, must-revalidate"
SENSITIVE_CACHE_HEADERS = {
    "Cache-Control": SENSITIVE_CACHE_CONTROL,
}
REQUEST_ID_HEADER = "X-Request-ID"
# Retry key for create endpoints (api/common/idempotency.py). Must stay in the CORS
# allow-list or the preflight for every guarded POST fails.
IDEMPOTENCY_KEY_HEADER = "Idempotency-Key"
# Account that prepared a deferred write. A precondition, not a credential.
EXPECTED_VIEWER_HEADER = "X-Expected-Viewer"

# Mount prefix for uploaded media: app/core/static.py mounts "<prefix>/files" and
# "<prefix>/images"; app/core/images/urls.py derives IMAGE_URL_PREFIX from it.
UPLOADS_PATH_PREFIX = "/uploads"

# Session cookie names (api/auth/services/auth_backends.py). `__Host-` prefix so
# credentials never leak to sibling subdomains.
AUTH_COOKIE_NAME = "__Host-r9lab-auth"
REFRESH_COOKIE_NAME = "__Host-r9lab-refresh"
AUTH_COOKIE_NAMES = frozenset({AUTH_COOKIE_NAME, REFRESH_COOKIE_NAME})
# Not a credential, so not in AUTH_COOKIE_NAMES: it only picks a login rate-limit bucket
# (api/auth/services/device_cookie.py).
DEVICE_COOKIE_NAME = "__Host-r9lab-device"
# The same token for native apps, which may not keep cookies: bearer login returns it and
# reads it back in this header.
DEVICE_TOKEN_HEADER = "X-Device-Token"  # noqa: S105 - header name, not a secret.


def request_has_auth_material(request: Request | None) -> bool:
    """Return whether a request carries user credentials (bearer token or session cookie)."""
    if request is None:
        return False
    if request.headers.get("authorization"):
        return True
    return any(cookie_name in request.cookies for cookie_name in AUTH_COOKIE_NAMES)


def path_matches_prefix(path: str, prefix: str) -> bool:
    """Return whether path is exactly prefix or a child path."""
    return path == prefix or path.startswith(f"{prefix}/")

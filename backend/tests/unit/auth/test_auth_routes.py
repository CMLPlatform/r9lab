"""Unit tests for auth router composition."""

from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import APIRouter, HTTPException, params
from fastapi.routing import APIRoute
from fastapi_users import exceptions
from fastapi_users.router.reset import ErrorCode
from starlette.requests import Request

from app.api.auth.routers.password_reset import (
    FORGOT_PASSWORD_PATH,
    RESET_PASSWORD_PATH,
    _password_reset_identifier_rate_limit_key,
    forgot_password,
    reset_password,
    router,
)
from app.api.auth.services.rate_limiter import PASSWORD_RESET_RATE_LIMIT
from app.api.common.rate_limiting import rate_limit_bucket_key
from tests.fixtures.auth import EMAIL_SPELLING_VARIANTS


def _route_dependency_names(api_router: APIRouter, path: str) -> set[str]:
    """Return dependency function names attached to the route at ``path``."""
    return {
        getattr(dependency.dependency, "__name__", "")
        for route in api_router.routes
        if isinstance(route, APIRoute) and route.path == path
        for dependency in route.dependencies
        if isinstance(dependency, params.Depends) and dependency.dependency is not None
    }


def _has_route(api_router: APIRouter, path: str) -> bool:
    """Return whether the router owns an APIRoute for the given path."""
    return any(isinstance(route, APIRoute) and route.path == path for route in api_router.routes)


def _request() -> Request:
    """Build a minimal request object for direct endpoint tests."""
    return Request({"type": "http", "method": "POST", "path": "/auth/forgot-password", "headers": []})


def test_forgot_password_route_is_rate_limited() -> None:
    """The password-reset e-mail request endpoint should use the limiter dependency."""
    assert _has_route(router, FORGOT_PASSWORD_PATH)
    assert "rate_limit" in _route_dependency_names(router, FORGOT_PASSWORD_PATH)


def test_reset_password_route_is_rate_limited() -> None:
    """The password-reset submission endpoint should use the limiter dependency."""
    assert _has_route(router, RESET_PASSWORD_PATH)
    assert "rate_limit" in _route_dependency_names(router, RESET_PASSWORD_PATH)


def test_forgot_password_account_rate_limit_key_uses_normalized_keyed_bucket() -> None:
    """Forgot-password account buckets should not expose raw submitted addresses."""
    key = _password_reset_identifier_rate_limit_key(" User@Example.COM ")

    assert key == rate_limit_bucket_key("auth:password-reset:account", "user@example.com")
    assert "User@Example.COM" not in key
    assert "user@example.com" not in key


async def test_forgot_password_applies_account_rate_limit_to_all_requests() -> None:
    """The account-bucket limiter should run before account lookup."""
    user_manager = MagicMock()
    user_manager.get_by_email = AsyncMock(side_effect=exceptions.UserNotExists)

    with (
        patch("app.api.auth.routers.password_reset.limiter") as mock_limiter,
        patch("app.api.auth.routers.password_reset._sleep_until_minimum_elapsed", new_callable=AsyncMock),
    ):
        mock_limiter.ahit_key = AsyncMock()
        await forgot_password(
            request=_request(),
            email=" User@Example.COM ",
            user_manager=user_manager,
        )

    mock_limiter.ahit_key.assert_called_once()
    rate, key = mock_limiter.ahit_key.call_args.args
    assert rate == PASSWORD_RESET_RATE_LIMIT
    assert key.startswith("auth:password-reset:account:")
    assert "User@Example.COM" not in key
    assert "user@example.com" not in key


async def test_forgot_password_case_variants_share_bucket() -> None:
    """Every spelling the account lookup treats as one address charges one reset bucket."""
    user_manager = MagicMock()
    user_manager.get_by_email = AsyncMock(side_effect=exceptions.UserNotExists)
    keys = set()

    for variant in EMAIL_SPELLING_VARIANTS:
        with (
            patch("app.api.auth.routers.password_reset.limiter") as mock_limiter,
            patch("app.api.auth.routers.password_reset._sleep_until_minimum_elapsed", new_callable=AsyncMock),
        ):
            mock_limiter.ahit_key = AsyncMock()
            await forgot_password(request=_request(), email=variant, user_manager=user_manager)
        keys.add(mock_limiter.ahit_key.call_args.args[1])

    assert len(keys) == 1


@pytest.mark.parametrize(
    ("lookup_side_effect", "forgot_side_effect"),
    [
        (exceptions.UserNotExists, None),
        (None, exceptions.UserInactive),
    ],
)
async def test_forgot_password_returns_same_response_for_missing_and_inactive_users(
    lookup_side_effect: type[Exception] | None,
    forgot_side_effect: type[Exception] | None,
) -> None:
    """Missing and inactive accounts should receive the same accepted response."""
    user = MagicMock()
    user_manager = MagicMock()
    user_manager.get_by_email = (
        AsyncMock(side_effect=lookup_side_effect) if lookup_side_effect else AsyncMock(return_value=user)
    )
    user_manager.forgot_password = AsyncMock(side_effect=forgot_side_effect)

    with (
        patch("app.api.auth.routers.password_reset.limiter") as reset_limiter,
        patch("app.api.auth.routers.password_reset._sleep_until_minimum_elapsed", new_callable=AsyncMock),
    ):
        reset_limiter.ahit_key = AsyncMock()
        result = await forgot_password(
            request=_request(),
            email="user@example.com",
            user_manager=user_manager,
        )

    assert result is None


async def test_reset_password_preserves_fastapi_users_bad_token_error_shape() -> None:
    """The local reset route should keep FastAPI-Users' public bad-token error shape."""
    user_manager = MagicMock()
    user_manager.reset_password = AsyncMock(side_effect=exceptions.InvalidResetPasswordToken)

    with pytest.raises(HTTPException) as exc_info:
        await reset_password(
            request=_request(),
            token="bad",
            password="new-password-123",
            user_manager=user_manager,
        )

    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == ErrorCode.RESET_PASSWORD_BAD_TOKEN

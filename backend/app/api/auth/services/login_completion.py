"""Helpers for completing authentication after MFA."""

from typing import TYPE_CHECKING

from fastapi import Response, status
from fastapi_users.authentication import Strategy

from app.api.auth.config import settings as auth_settings
from app.api.auth.models import User
from app.api.auth.schemas import MfaPendingResponse, RefreshTokenResponse
from app.api.auth.services import mfa_service, refresh_token_service
from app.api.auth.services.auth_backends import set_session_auth_cookies

if TYPE_CHECKING:
    from redis.asyncio import Redis

    from app.api.auth.services.user_manager import UserManager


async def create_mfa_pending_response(
    redis: Redis,
    user: User,
    transport: mfa_service.MfaTransport,
) -> MfaPendingResponse:
    """Create the public response used after first-factor authentication."""
    token = await mfa_service.create_login_challenge(redis, user_id=user.id, transport=transport)
    return MfaPendingResponse(mfa_token=token)


async def issue_session_login_response(
    *,
    response: Response,
    user: User,
    user_manager: UserManager,
    redis: Redis,
    cookie_strategy: Strategy,
) -> None:
    """Issue session cookies after all authentication factors succeed."""
    access_token = await cookie_strategy.write_token(user)
    refresh_token = await refresh_token_service.create_refresh_token(redis, user.id)
    set_session_auth_cookies(response, access_token=access_token, refresh_token=refresh_token)
    response.status_code = status.HTTP_204_NO_CONTENT
    await user_manager.on_after_login(user, None, response)


async def issue_bearer_login_response(
    *,
    user: User,
    user_manager: UserManager,
    redis: Redis,
    bearer_strategy: Strategy,
) -> RefreshTokenResponse:
    """Issue bearer tokens after all authentication factors succeed."""
    access_token = await bearer_strategy.write_token(user)
    refresh_token = await refresh_token_service.create_refresh_token(redis, user.id)
    await user_manager.on_after_login(user, None, None)
    return RefreshTokenResponse(
        access_token=access_token,
        refresh_token=refresh_token,
        token_type="bearer",  # noqa: S106 # This value is not a secret.
        expires_in=auth_settings.access_token_ttl_seconds,
    )

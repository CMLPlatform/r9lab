"""FastAPI dependencies for the auth module."""

from typing import Annotated

from fastapi import Depends, HTTPException, Path, Request, Security, status
from fastapi_users.exceptions import InvalidID, UserNotExists
from pydantic import UUID4

from app.api.auth.models import User
from app.api.auth.roles import UserRole, has_role_at_least
from app.api.auth.services.user_database import UserDatabaseAsync
from app.api.auth.services.user_manager import UserManager, fastapi_user_manager, get_user_db, get_user_manager
from app.api.common.exceptions import ForbiddenError
from app.core.http_headers import EXPECTED_VIEWER_HEADER

current_active_user = fastapi_user_manager.current_user(active=True)
current_active_verified_user = fastapi_user_manager.current_user(active=True, verified=True)
current_active_superuser_account = fastapi_user_manager.current_user(active=True, superuser=True)
# active=True so a deactivated account with a still-valid token is anonymous, not a viewer.
optional_current_active_user = fastapi_user_manager.current_user(optional=True, active=True)


class ViewerChangedError(ForbiddenError):
    """The deferred write belongs to a different account."""


async def verified_viewer(
    request: Request,
    user: Annotated[User, Security(current_active_verified_user)],
) -> User:
    """Check the account precondition against the identity that authorizes the write."""
    expected = request.headers.get(EXPECTED_VIEWER_HEADER)
    if expected is not None and expected != str(user.id):
        message = "This save belongs to a different account."
        raise ViewerChangedError(message)
    return user


async def current_lab_user(user: Annotated[User, Security(verified_viewer)]) -> User:
    """Require an active, verified account at the ``lab`` tier or above.

    Built on the verified dep rather than beside it, so a lab-gated route keeps
    every guarantee the verified one carried.
    """
    if not has_role_at_least(user.role, UserRole.LAB):
        message = "This action is restricted to lab accounts."
        raise ForbiddenError(message)
    return user


async def current_active_superuser(
    user: Annotated[User, Security(current_active_superuser_account)],
) -> User:
    """Require an active superuser with TOTP MFA enrolled; guards every admin route."""
    if not user.has_admin_access:
        message = "Admin routes need two-factor authentication. Enrol it in your account settings."
        raise ForbiddenError(message)
    return user


UserDBDep = Annotated[UserDatabaseAsync[User, UUID4], Depends(get_user_db)]
UserManagerDep = Annotated[UserManager, Depends(get_user_manager)]


async def get_user_or_404(
    user_id: Annotated[UUID4, Path(description="The user's ID")], user_manager: UserManagerDep
) -> User:
    """Load a user by id, mapping fastapi-users' UserNotExists/InvalidID to 404.

    The admin routes call ``user_manager.get`` directly; without this the
    not-found path escapes to the catch-all handler as a 500.
    """
    try:
        return await user_manager.get(user_id)
    except (UserNotExists, InvalidID) as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="User not found") from exc


CurrentActiveUserDep = Annotated[User, Security(current_active_user)]
CurrentActiveVerifiedUserDep = Annotated[User, Security(verified_viewer)]
CurrentActiveSuperUserDep = Annotated[User, Security(current_active_superuser)]
CurrentLabUserDep = Annotated[User, Security(current_lab_user)]
OptionalCurrentActiveUserDep = Annotated[User | None, Security(optional_current_active_user)]
UserByIDDep = Annotated[User, Depends(get_user_or_404)]

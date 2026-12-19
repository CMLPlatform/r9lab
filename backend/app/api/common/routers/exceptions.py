"""FastAPI exception handlers for API and framework exceptions."""

import logging
import math
from typing import TYPE_CHECKING

from fastapi import FastAPI, Request, status
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import ValidationError
from sqlalchemy.exc import DBAPIError
from starlette.exceptions import HTTPException as StarletteHTTPException

from app.api.common.audit import AuditAction, AuditContext, audit_event
from app.api.common.exceptions import APIError, BadRequestError, ServiceUnavailableError
from app.api.common.rate_limiting import RateLimitExceededError, rate_limit_exceeded_handler
from app.core.responses import build_problem_response
from app.core.runtime import RequiredServiceUnavailableError

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from starlette.responses import Response

### Generic exception handlers ###

logger = logging.getLogger(__name__)
_INTERNAL_SERVER_ERROR_DETAIL = "Internal server error"
# Values any request can carry that Postgres refuses to store or compare, so they are
# the client's error, not a 500. Keyed by SQLSTATE.
_CLIENT_VALUE_SQLSTATES = {
    # asyncpg refuses to encode an argument, such as an id past the int32 column range.
    "22000": "A value in the request is out of range",
    # character_not_in_repertoire: text holding a NUL byte.
    "22021": "Text values must not contain NUL characters",
}
# CHECK constraints a request body can break, so the client gets a 400 rather than a 500.
# Keyed by constraint name.
_CLIENT_CHECK_CONSTRAINTS = {
    "product_role_invariants": "A component needs an amount_in_parent above 0, and a base product cannot have one",
}


def _client_db_error_detail(exc: DBAPIError) -> str | None:
    """Return the client-facing detail for a database error the request caused, else None."""
    if detail := _CLIENT_VALUE_SQLSTATES.get(getattr(exc.orig, "sqlstate", None)):
        return detail
    # The driver's own exception, chained by the SQLAlchemy adapter, names the constraint.
    constraint = getattr(getattr(exc.orig, "__cause__", None), "constraint_name", None)
    return _CLIENT_CHECK_CONSTRAINTS.get(constraint) if constraint else None


def create_exception_handler(
    default_status_code: int = status.HTTP_500_INTERNAL_SERVER_ERROR,
) -> Callable[[Request, Exception], Awaitable[Response]]:
    """Create a FastAPI exception handler. Can take in a default status code for built-in exceptions."""

    async def handler(request: Request, exc: Exception) -> Response:
        status_code, detail, log_message, code, extra = _response_parts(exc, default_status_code)

        # Log severity scales with status code: server errors are errors, client
        # errors (except the routine 404) are warnings, everything else is informational.
        if status_code >= 500:
            logger.error(
                "%s: %s",
                exc.__class__.__name__,
                log_message,
                exc_info=(type(exc), exc, exc.__traceback__),
            )  # FastAPI gives handlers the exception object outside an except block.
        elif status_code >= 400 and status_code != 404:
            logger.warning("%s: %s", exc.__class__.__name__, log_message)
        else:
            logger.info("%s: %s", exc.__class__.__name__, log_message)

        if status_code == status.HTTP_403_FORBIDDEN:
            audit_event(
                None,
                AuditAction.AUTHORIZATION_DENIED,
                "http_request",
                request.url.path,
                context=AuditContext(outcome="denied", status_code=status_code, error_code=code),
            )

        return build_problem_response(
            request=request,
            status_code=status_code,
            detail=detail,
            code=code,
            extra=extra,
            headers=getattr(exc, "headers", None),
        )

    return handler


def _response_parts(
    exc: Exception,
    default_status_code: int,
) -> tuple[int, str, str, str, dict[str, object]]:
    """Return status, client detail, log message, code, and extra response fields."""
    if isinstance(exc, RequiredServiceUnavailableError):
        # core raises its own error type to stay free of API imports.
        return (
            ServiceUnavailableError.http_status_code,
            exc.message,
            exc.log_message,
            ServiceUnavailableError.__name__,
            {},
        )
    if isinstance(exc, APIError):
        return _api_error_parts(exc)
    if isinstance(exc, DBAPIError) and (detail := _client_db_error_detail(exc)):
        return (
            BadRequestError.http_status_code,
            detail,
            str(exc),
            BadRequestError.__name__,
            {},
        )
    if isinstance(exc, StarletteHTTPException):
        return (
            exc.status_code,
            _safe_http_exception_detail(exc),
            str(exc.detail),
            exc.__class__.__name__,
            {},
        )

    detail = _INTERNAL_SERVER_ERROR_DETAIL if default_status_code >= 500 else str(exc)
    return default_status_code, detail, str(exc), exc.__class__.__name__, {}


def _api_error_parts(exc: APIError) -> tuple[int, str, str, str, dict[str, object]]:
    extra: dict[str, object] = {}
    if exc.details and exc.http_status_code < status.HTTP_500_INTERNAL_SERVER_ERROR:
        extra["errors"] = exc.details

    return exc.http_status_code, exc.message, exc.log_message, exc.__class__.__name__, extra


def _safe_http_exception_detail(exc: StarletteHTTPException) -> str:
    """Return a client-safe detail string for framework HTTP exceptions."""
    if exc.status_code >= status.HTTP_500_INTERNAL_SERVER_ERROR:
        return _INTERNAL_SERVER_ERROR_DETAIL
    if isinstance(exc.detail, str):
        return exc.detail
    return str(exc.detail)


def _json_safe(value: object) -> object:
    """Replace NaN and infinity, which JSON cannot carry, with their names."""
    if isinstance(value, float) and not math.isfinite(value):
        return str(value)
    if isinstance(value, dict):
        return {key: _json_safe(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_safe(item) for item in value]
    return value


async def request_validation_handler(_request: Request, exc: Exception) -> Response:
    """FastAPI's 422 body, safe for a request that sent NaN or Infinity (the default handler fails on them)."""
    errors = exc.errors() if isinstance(exc, RequestValidationError) else []
    return JSONResponse(
        status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, content={"detail": jsonable_encoder(_json_safe(errors))}
    )


### Exception handler registration ###
def register_exception_handlers(app: FastAPI) -> None:
    """Register all exception handlers with the FastAPI app."""
    app.add_exception_handler(APIError, create_exception_handler())
    app.add_exception_handler(StarletteHTTPException, create_exception_handler())
    app.add_exception_handler(RequiredServiceUnavailableError, create_exception_handler())
    # Its own entry, so the 400s above are not re-raised by the catch-all.
    app.add_exception_handler(DBAPIError, create_exception_handler(status.HTTP_500_INTERNAL_SERVER_ERROR))
    app.add_exception_handler(RateLimitExceededError, rate_limit_exceeded_handler)
    app.add_exception_handler(RequestValidationError, request_validation_handler)
    # NOTE: pydantic ValidationError here is internal logic, not user input, hence 500.
    app.add_exception_handler(ValidationError, create_exception_handler(status.HTTP_500_INTERNAL_SERVER_ERROR))
    app.add_exception_handler(Exception, create_exception_handler(status.HTTP_500_INTERNAL_SERVER_ERROR))

"""Unit tests for common exception handlers."""

import inspect
import json
from unittest.mock import MagicMock, patch

from fastapi import FastAPI, HTTPException, Request, status
from fastapi.exceptions import RequestValidationError
from pydantic import ValidationError
from sqlalchemy.exc import DBAPIError

from app.api.common.audit import AuditAction, AuditContext
from app.api.common.exceptions import (
    APIError,
    InternalServerError,
    ServiceUnavailableError,
)
from app.api.common.rate_limiting import RateLimitExceededError, rate_limit_exceeded_handler
from app.api.common.routers.exceptions import create_exception_handler, register_exception_handlers
from app.core.runtime import RequiredServiceUnavailableError


async def test_api_error_without_details() -> None:
    """Test that APIError without details returns correct JSON response."""
    handler = create_exception_handler()
    mock_request = MagicMock()
    mock_request.state.request_id = "req-123"
    exc = APIError("Not found")
    exc.http_status_code = status.HTTP_404_NOT_FOUND

    with patch("app.api.common.routers.exceptions.logger"):
        response = await handler(mock_request, exc)

    assert response.status_code == 404

    body = json.loads(bytes(response.body))
    assert body["detail"] == "Not found"
    assert body["request_id"] == "req-123"
    assert body["code"] == "APIError"
    assert "errors" not in body


async def test_api_error_with_details() -> None:
    """Test that APIError with details includes them in response (line 30)."""
    handler = create_exception_handler()
    mock_request = MagicMock()
    mock_request.state.request_id = "req-456"
    exc = APIError("Bad input", details="field value is wrong")
    exc.http_status_code = status.HTTP_400_BAD_REQUEST

    with patch("app.api.common.routers.exceptions.logger"):
        response = await handler(mock_request, exc)

    body = json.loads(bytes(response.body))
    assert body["detail"] == "Bad input"
    assert body["errors"] == "field value is wrong"


async def test_server_error_logs_at_error_level() -> None:
    """Test that 5xx errors are logged with exception information."""
    handler = create_exception_handler(status.HTTP_500_INTERNAL_SERVER_ERROR)
    mock_request = MagicMock()
    mock_request.state.request_id = "req-500"
    exc = RuntimeError("Something broke")

    mock_logger = MagicMock()
    with patch("app.api.common.routers.exceptions.logger", mock_logger):
        response = await handler(mock_request, exc)

    assert response.status_code == 500
    mock_logger.error.assert_called_once_with(
        "%s: %s",
        "RuntimeError",
        "Something broke",
        exc_info=(RuntimeError, exc, exc.__traceback__),
    )

    body = json.loads(bytes(response.body))
    assert body["detail"] == "Internal server error"
    assert body["request_id"] == "req-500"


async def test_400_error_logs_at_warning_level() -> None:
    """Test that 4xx (non-404) errors are logged at warning level."""
    handler = create_exception_handler(status.HTTP_400_BAD_REQUEST)
    mock_request = MagicMock()
    mock_request.state.request_id = "req-400"
    exc = ValueError("Bad value")

    mock_logger = MagicMock()
    with patch("app.api.common.routers.exceptions.logger", mock_logger):
        response = await handler(mock_request, exc)

    assert response.status_code == 400
    mock_logger.warning.assert_called_once()


async def test_internal_api_error_uses_safe_message_and_custom_log_message() -> None:
    """Test that APIError subclasses can hide internal details from the client."""
    handler = create_exception_handler()
    mock_request = MagicMock()
    mock_request.state.request_id = "req-internal"
    exc = InternalServerError(log_message="Database invariant failed for category link")

    mock_logger = MagicMock()
    with patch("app.api.common.routers.exceptions.logger", mock_logger):
        response = await handler(mock_request, exc)

    body = json.loads(bytes(response.body))
    assert body["detail"] == "Internal server error"
    mock_logger.error.assert_called_once_with(
        "%s: %s",
        "InternalServerError",
        "Database invariant failed for category link",
        exc_info=(InternalServerError, exc, exc.__traceback__),
    )


async def test_http_exception_404_returns_problem_details_with_detail() -> None:
    """HTTPException 404 returns Problem Details and preserves its public detail."""
    handler = create_exception_handler()
    mock_request = MagicMock()
    mock_request.state.request_id = "req-http-404"
    exc = HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Resource missing")

    with patch("app.api.common.routers.exceptions.logger"):
        response = await handler(mock_request, exc)

    assert response.status_code == status.HTTP_404_NOT_FOUND
    assert response.media_type == "application/problem+json"
    body = json.loads(bytes(response.body))
    assert body["detail"] == "Resource missing"
    assert body["code"] == "HTTPException"
    assert body["request_id"] == "req-http-404"


async def test_http_exception_500_returns_generic_problem_details() -> None:
    """HTTPException 500 hides its detail from clients."""
    handler = create_exception_handler()
    mock_request = MagicMock()
    mock_request.state.request_id = "req-http-500"
    exc = HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="database path /srv/db")

    with patch("app.api.common.routers.exceptions.logger"):
        response = await handler(mock_request, exc)

    assert response.status_code == status.HTTP_500_INTERNAL_SERVER_ERROR
    body = json.loads(bytes(response.body))
    assert body["detail"] == "Internal server error"
    assert "database path" not in bytes(response.body).decode()


async def test_http_exception_403_emits_authorization_denied_event() -> None:
    """Authorization failures should be part of the structured security log."""
    handler = create_exception_handler()
    mock_request = MagicMock()
    mock_request.state.request_id = "req-http-403"
    mock_request.method = "POST"
    mock_request.url.path = "/v1/admin/users"
    exc = HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Forbidden")

    with (
        patch("app.api.common.routers.exceptions.logger"),
        patch("app.api.common.routers.exceptions.audit_event") as log_event,
    ):
        response = await handler(mock_request, exc)

    assert response.status_code == status.HTTP_403_FORBIDDEN
    log_event.assert_called_once_with(
        None,
        AuditAction.AUTHORIZATION_DENIED,
        "http_request",
        "/v1/admin/users",
        context=AuditContext(
            outcome="denied",
            status_code=status.HTTP_403_FORBIDDEN,
            error_code="HTTPException",
        ),
    )


async def test_http_exception_401_does_not_emit_authorization_denied_event() -> None:
    """Authentication failures are not authorization decisions."""
    handler = create_exception_handler()
    mock_request = MagicMock()
    mock_request.state.request_id = "req-http-401"
    mock_request.method = "POST"
    mock_request.url.path = "/v1/auth/mfa/challenge"
    exc = HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Unauthorized")

    with (
        patch("app.api.common.routers.exceptions.logger"),
        patch("app.api.common.routers.exceptions.audit_event") as log_event,
    ):
        response = await handler(mock_request, exc)

    assert response.status_code == status.HTTP_401_UNAUTHORIZED
    log_event.assert_not_called()


async def test_api_error_5xx_suppresses_details_in_response() -> None:
    """APIError details on 5xx are kept out of the response body."""
    handler = create_exception_handler()
    mock_request = MagicMock()
    mock_request.state.request_id = "req-api-500"
    exc = ServiceUnavailableError("Temporarily unavailable", details="redis://internal-cache:6379/0")

    with patch("app.api.common.routers.exceptions.logger"):
        response = await handler(mock_request, exc)

    assert response.status_code == status.HTTP_503_SERVICE_UNAVAILABLE
    body = json.loads(bytes(response.body))
    assert body["detail"] == "Temporarily unavailable"
    assert "errors" not in body
    assert "redis://internal-cache" not in bytes(response.body).decode()


async def test_nul_text_database_error_is_a_bad_request() -> None:
    """Postgres refusing a NUL byte from the request is the client's error, not a 500."""
    handler = create_exception_handler(status.HTTP_500_INTERNAL_SERVER_ERROR)
    mock_request = MagicMock()
    mock_request.state.request_id = "req-nul"
    exc = DBAPIError("SELECT 1", None, MagicMock(sqlstate="22021"))

    with patch("app.api.common.routers.exceptions.logger"):
        response = await handler(mock_request, exc)

    assert response.status_code == 400
    body = json.loads(bytes(response.body))
    assert body["detail"] == "Text values must not contain NUL characters"
    assert body["code"] == "BadRequestError"


async def test_out_of_range_database_argument_is_a_bad_request() -> None:
    """Asyncpg refusing an id past the int32 range is the client's error, not a 500."""
    handler = create_exception_handler(status.HTTP_500_INTERNAL_SERVER_ERROR)
    mock_request = MagicMock()
    mock_request.state.request_id = "req-int"
    exc = DBAPIError("SELECT 1", None, MagicMock(sqlstate="22000"))

    with patch("app.api.common.routers.exceptions.logger"):
        response = await handler(mock_request, exc)

    assert response.status_code == 400
    assert json.loads(bytes(response.body))["detail"] == "A value in the request is out of range"


async def test_other_database_error_stays_a_server_error() -> None:
    """A SQLSTATE outside the client-value list stays a server error."""
    handler = create_exception_handler(status.HTTP_500_INTERNAL_SERVER_ERROR)
    mock_request = MagicMock()
    mock_request.state.request_id = "req-db"
    exc = DBAPIError("SELECT 1", None, MagicMock(sqlstate="40001"))

    with patch("app.api.common.routers.exceptions.logger"):
        response = await handler(mock_request, exc)

    assert response.status_code == 500


def test_registers_catch_all_exception_handler() -> None:
    """Plain Exception is registered for centralized generic 500 responses."""
    app = FastAPI()

    register_exception_handlers(app)

    assert Exception in app.exception_handlers


def test_returns_429_with_detail() -> None:
    """Test that handler returns a 429 JSON response."""
    mock_request = MagicMock()
    exc = RateLimitExceededError()

    response = rate_limit_exceeded_handler(mock_request, exc)

    assert response.status_code == 429
    body = json.loads(bytes(response.body))
    assert body["detail"] == "Rate limit exceeded"
    assert body["status"] == 429


def test_custom_detail_message() -> None:
    """Test that a custom detail message is forwarded."""
    mock_request = MagicMock()
    exc = RateLimitExceededError("Too many login attempts")

    response = rate_limit_exceeded_handler(mock_request, exc)

    body = json.loads(bytes(response.body))
    assert body["detail"] == "Too many login attempts"
    assert body["code"] == "RateLimitExceeded"


def test_rate_limit_response_emits_structured_event() -> None:
    """Rate-limit failures should be recorded as security-control events."""
    mock_request = MagicMock()
    mock_request.state.request_id = "req-429"
    mock_request.method = "POST"
    mock_request.url.path = "/v1/auth/bearer/login"
    exc = RateLimitExceededError("Too many login attempts")

    with patch("app.api.common.rate_limiting.audit_event") as log_event:
        response = rate_limit_exceeded_handler(mock_request, exc)

    assert response.status_code == 429
    log_event.assert_called_once_with(
        None,
        AuditAction.RATE_LIMITED,
        "http_request",
        "/v1/auth/bearer/login",
        context=AuditContext(outcome="denied", status_code=429),
    )


async def test_registered_validation_handler_keeps_invalid_values_json_safe() -> None:
    """Preserve the 422 contract even when the rejected input is not JSON-serializable."""
    app = FastAPI()
    register_exception_handlers(app)
    handler = app.exception_handlers[RequestValidationError]
    assert inspect.iscoroutinefunction(handler)
    request = MagicMock(spec=Request)
    errors = [
        {
            "loc": ("body", "weight_g"),
            "msg": "Input should be finite",
            "type": "finite_number",
            "input": float("inf"),
        }
    ]

    response = await handler(request, RequestValidationError(errors))
    assert response.status_code == 422
    assert json.loads(response.body) == {
        "detail": [errors[0] | {"loc": ["body", "weight_g"], "input": "inf"}],
    }
    fallback = await handler(request, ValueError("not a request validation error"))
    assert json.loads(fallback.body) == {"detail": []}


async def test_registered_internal_validation_error_is_a_500() -> None:
    """An invalid backend model is a server error, not a request error."""
    app = FastAPI()
    register_exception_handlers(app)
    assert app.exception_handlers[RequiredServiceUnavailableError] is not None
    handler = app.exception_handlers[ValidationError]
    assert inspect.iscoroutinefunction(handler)
    request = MagicMock(spec=Request)
    request.state.request_id = "req-500"
    response = await handler(request, ValidationError.from_exception_data("Model", []))
    assert response.status_code == 500

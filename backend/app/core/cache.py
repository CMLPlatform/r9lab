"""Cache utilities for async functions and FastAPI endpoints.

This module keeps the app-facing cache API small and stable while using
``cashews`` underneath for storage and TTL handling.
"""

import asyncio
import hashlib
import inspect
import logging
from annotationlib import Format
from functools import wraps
from operator import itemgetter
from typing import TYPE_CHECKING, Any, cast

from cashews import Cache
from cashews.exceptions import UnSecureDataError
from fastapi_pagination.api import resolve_params
from httpx import AsyncClient
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.requests import Request
from starlette.responses import Response

from app.core.config.core import settings
from app.core.http_headers import request_has_auth_material
from app.core.logging import sanitize_log_value

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from fastapi.dependencies.models import Dependant
    from redis.asyncio import Redis

logger = logging.getLogger(__name__)

_MEMORY_CACHE_BACKEND = "mem://"
_ETAG_WILDCARD = "*"
_SUCCESS_STATUS_MAX = 299
_CACHE_SIGNING_DIGEST = "sha256"
_NO_STORE_DIRECTIVE = "no-store"
_MISSING = object()
_REQUEST_PARAM = "cache_request"
_backend = Cache()
# id(route) -> (route, its query param names); holding the route keeps its id from being reused.
_route_query_names: dict[int, tuple[object, frozenset[str]]] = {}
_cache_state = {"initialized": False}


_EXCLUDED_TYPES = (AsyncClient, AsyncSession, Request, Response)


def _setup_cache_backend(backend_location: str) -> None:
    """Set up cashews with signed cache payloads."""
    cast("Any", _backend).setup(
        backend_location,
        secret=settings.cache_signing_secret.get_secret_value(),
        digestmod=_CACHE_SIGNING_DIGEST,
    )


def _get_cache_backend_location(redis_client: Redis | None) -> str:
    """Return the configured cache backend URL for the current runtime."""
    if not settings.enable_caching or redis_client is None:
        return _MEMORY_CACHE_BACKEND
    return settings.redis.cache_url


def _log_cache_backend_selection(redis_client: Redis | None, backend_location: str) -> None:
    """Log the cache backend choice in one place."""
    if backend_location == _MEMORY_CACHE_BACKEND:
        if not settings.enable_caching:
            logger.info(
                "Endpoint cache initialized with in-memory backend - caching disabled in '%s' environment.",
                settings.environment,
            )
        elif redis_client is None:
            logger.warning("Endpoint cache initialized with in-memory backend - Redis unavailable")
        return

    logger.info("Endpoint cache initialized with Redis backend")


def cache_namespace(namespace: str = "") -> str:
    """Build a storage namespace under the configured cache prefix."""
    return f"{settings.cache.prefix}:{namespace}" if namespace else settings.cache.prefix


async def _backend_get[T](key: str, *, default: T) -> T:
    """Read one cache value, treating failed signature checks as misses."""
    try:
        return await _backend.get(key, default=default)
    except UnSecureDataError:
        return default


def _pagination_key_part() -> str:
    """Return the active pagination params as a key fragment, or "" when unpaginated.

    fastapi-pagination reads page/size from a ContextVar rather than the endpoint's
    parameters, so they are invisible to ``kwargs``. Reading the ContextVar keeps the key
    per page for a cached function called without a request.
    """
    try:
        raw = resolve_params().to_raw_params()
    except Exception:  # noqa: BLE001 - unpaginated endpoints raise; they have no page to add
        return ""
    return f"{getattr(raw, 'limit', None)}:{getattr(raw, 'offset', None)}"


def _declared_query_names(dependant: Dependant) -> frozenset[str]:
    """Return the query param names a route reads, across its whole dependency tree."""
    names: set[str] = set()
    pending = [dependant]
    while pending:
        current = pending.pop()
        pending.extend(current.dependencies)
        for field in current.query_params:
            names.add(field.alias)
            model = field.field_info.annotation
            if isinstance(model, type) and issubclass(model, BaseModel):  # a Query() param model
                names.update(info.alias or name for name, info in model.model_fields.items())
    return frozenset(names)


def _query_key_part(request: Request | None) -> str:
    """Return the request's declared query params, sorted by name, as a key fragment.

    The endpoint ignores undeclared params, so they stay out of the key: otherwise any
    client could fill the cache with copies of one response. Without a matched route the
    whole query string is used.
    """
    if request is None:
        return ""
    items = request.query_params.multi_items()
    route = request.scope.get("route")
    dependant = getattr(route, "dependant", None)
    if dependant is not None:
        cached = _route_query_names.get(id(route))
        if cached is None or cached[0] is not route:
            cached = _route_query_names[id(route)] = (route, _declared_query_names(dependant))
        items = [item for item in items if item[0] in cached[1]]
    # Sorted by name only: the order of repeated values can matter to the endpoint.
    return repr(sorted(items, key=itemgetter(0)))


def _cache_key_excluding_dependencies(
    func: Callable[..., Any],
    namespace: str = "",
    *,
    request: Request | None = None,
    response: Response | None = None,
    args: tuple[Any, ...] = (),
    kwargs: dict[str, Any] | None = None,
) -> str:
    """Build cache key excluding dependency injection objects."""
    del response
    if kwargs is None:
        kwargs = {}

    filtered_kwargs = {k: v for k, v in kwargs.items() if not isinstance(v, _EXCLUDED_TYPES)}
    filtered_args = tuple(arg for arg in args if not isinstance(arg, _EXCLUDED_TYPES))
    module_name = getattr(func, "__module__", "")
    function_name = getattr(func, "__name__", func.__class__.__name__)
    # The query string carries inputs outside the endpoint's kwargs, notably
    # fastapi-pagination's page/size (a ContextVar); without it every page shares one key.
    query = _query_key_part(request)
    cache_key_source = (
        f"{module_name}:{function_name}:{filtered_args}:{filtered_kwargs}:{query}:{_pagination_key_part()}"
    )
    cache_key = hashlib.sha1(cache_key_source.encode(), usedforsecurity=False).hexdigest()
    return f"{namespace}:{cache_key}"


def _etag_matches(if_none_match: str | None, current_etag: str | None) -> bool:
    """Return whether the request's ``If-None-Match`` header matches the cached ETag."""
    if if_none_match is None or current_etag is None:
        return False
    candidates = {candidate.strip() for candidate in if_none_match.split(",")}
    return _ETAG_WILDCARD in candidates or current_etag in candidates or f"W/{current_etag}" in candidates


def _cached_not_modified_response(request: Request | None, cached_value: object) -> Response | None:
    """Return a 304 response when a cached response already satisfies the client's ETag."""
    if request is None or not isinstance(cached_value, Response):
        return None

    current_etag = cached_value.headers.get("ETag")
    if not _etag_matches(request.headers.get("if-none-match"), current_etag):
        return None

    return Response(status_code=304, headers=dict(cached_value.headers))


def _response_disables_storage(result: object) -> bool:
    """Return whether a response explicitly opts out of cache storage."""
    if not isinstance(result, Response):
        return False
    directives = {part.strip().lower() for part in result.headers.get("cache-control", "").split(",")}
    return _NO_STORE_DIRECTIVE in directives


def _cacheable_result(result: object, *, has_auth_material: bool = False) -> bool:
    """Return whether a function result should be stored as the canonical cached value."""
    if has_auth_material or _response_disables_storage(result):
        return False
    return not isinstance(result, Response) or result.status_code <= _SUCCESS_STATUS_MAX


def cache[**P, T](
    *,
    expire: int,
    namespace: str = "",
) -> Callable[[Callable[P, Awaitable[T]]], Callable[P, Awaitable[T]]]:
    """Cache async endpoint/function results with ``cashews``."""

    def decorator(func: Callable[P, Awaitable[T]]) -> Callable[P, Awaitable[T]]:
        @wraps(func)
        async def wrapper(*args: P.args, **kwargs: P.kwargs) -> T:
            injected_request = cast("Request | None", kwargs.pop(_REQUEST_PARAM, None))
            request = next((arg for arg in (*args, *kwargs.values()) if isinstance(arg, Request)), None)
            # Only an endpoint that reads the request can vary by its credentials; the
            # injected one is for the key alone, so signed-in clients share the entry.
            has_auth_material = request_has_auth_material(request)

            key = _cache_key_excluding_dependencies(
                func,
                namespace=cache_namespace(namespace),
                request=request or injected_request,
                args=args,
                kwargs=dict(kwargs),
            )
            if not has_auth_material:
                cached_value = await _backend_get(key, default=_MISSING)
                if cached_value is not _MISSING:
                    if response := _cached_not_modified_response(request, cast("T", cached_value)):
                        return cast("T", response)
                    return cast("T", cached_value)

            result = await func(*args, **kwargs)
            if _cacheable_result(result, has_auth_material=has_auth_material):
                await _backend.set(key, result, expire=expire)
            return result

        # FastAPI injects the request through this extra parameter, so every endpoint keys
        # by the query params its route declares even when it declares no Request of its
        # own: filter sets keep their search term in private state that their repr leaves out.
        cast("Any", wrapper).__signature__ = _signature_with_request(func)
        return wrapper

    return decorator


def _signature_with_request(func: Callable[..., Any]) -> inspect.Signature:
    """Return ``func``'s signature plus an optional keyword-only ``Request`` parameter.

    An endpoint that already declares a ``Request`` keeps its signature: FastAPI fills
    only one request parameter per endpoint.
    """
    try:
        signature = inspect.signature(func, eval_str=True)
    except NameError:  # names imported only under TYPE_CHECKING, as FastAPI handles them
        signature = inspect.signature(func, annotation_format=Format.FORWARDREF)
    params = signature.parameters.values()
    if any(isinstance(p.annotation, type) and issubclass(p.annotation, Request) for p in params):
        return signature
    request_param = inspect.Parameter(_REQUEST_PARAM, inspect.Parameter.KEYWORD_ONLY, default=None, annotation=Request)
    return signature.replace(parameters=[*params, request_param])


def init_cache(redis_client: Redis | None) -> None:
    """Initialize the shared cache backend."""
    if _cache_state["initialized"]:
        return

    backend_location = _get_cache_backend_location(redis_client)
    try:
        _setup_cache_backend(backend_location)
        _cache_state["initialized"] = True
        _log_cache_backend_selection(redis_client, backend_location)
    except OSError, RuntimeError, ValueError:
        logger.warning("Endpoint cache fell back to in-memory backend - Redis unavailable", exc_info=True)
        _setup_cache_backend(_MEMORY_CACHE_BACKEND)
        _cache_state["initialized"] = True


async def close_cache() -> None:
    """Close any open cache backend resources."""
    if not _cache_state["initialized"]:
        return

    try:
        await _backend.close()
    except asyncio.CancelledError:
        # cashews' in-memory backend can surface a spurious CancelledError from its expiry
        # task on close. Re-raise only when *this* coroutine is the cancellation target.
        task = asyncio.current_task()
        if task is not None and task.cancelling() > 0:
            raise
        logger.debug("Cache expiry task cancelled during close")
    finally:
        _cache_state["initialized"] = False


async def clear_cache_namespace(namespace: str) -> None:
    """Clear all cache entries for a specific namespace."""
    await _backend.delete_match(f"{cache_namespace(namespace)}:*")
    logger.info("Cleared cache namespace: %s", sanitize_log_value(namespace))

"""Unit tests for the conditional JSON response helper."""

import json
from typing import TYPE_CHECKING
from unittest.mock import MagicMock

import pytest
from fastapi_pagination import Page
from pydantic import BaseModel
from starlette.requests import Request
from starlette.responses import Response

from app.core import responses
from app.core.cache import _cached_not_modified_response

if TYPE_CHECKING:
    from collections.abc import Callable


class _Row(BaseModel):
    id: int
    name: str


def _request(if_none_match: str | None = None) -> Request:
    headers = [] if if_none_match is None else [(b"if-none-match", if_none_match.encode())]
    return Request({"type": "http", "method": "GET", "path": "/", "headers": headers})


def _page() -> Page[_Row]:
    return Page[_Row](items=[_Row(id=i, name=f"row {i}") for i in range(3)], total=3, page=1, size=50, pages=1)


def test_model_payload_is_serialized_once(monkeypatch: pytest.MonkeyPatch) -> None:
    """A pydantic payload skips the generic encoder and keeps a stable ETag and 304 support."""
    spy = MagicMock(wraps=responses.jsonable_encoder)
    monkeypatch.setattr(responses, "jsonable_encoder", spy)

    first = responses.conditional_json_response(_request(), _page())
    second = responses.conditional_json_response(_request(), _page())

    assert spy.call_count == 0
    assert first.status_code == 200
    assert first.media_type == "application/json"
    assert json.loads(bytes(first.body))["items"][0] == {"id": 0, "name": "row 0"}
    assert first.headers["etag"] == second.headers["etag"]

    not_modified = responses.conditional_json_response(_request(first.headers["etag"]), _page())
    assert not_modified.status_code == 304


def test_plain_payload_keeps_generic_encoding() -> None:
    """Dict payloads still go through the generic encoder with a key-order independent ETag."""
    first = responses.conditional_json_response(_request(), {"b": 1, "a": 2})
    second = responses.conditional_json_response(_request(), {"a": 2, "b": 1})

    assert json.loads(bytes(first.body)) == {"a": 2, "b": 1}
    assert first.headers["etag"] == second.headers["etag"]


def _fresh_status(if_none_match: str | None, etag: str) -> int:
    payload = {"a": 1}
    assert responses.conditional_json_response(_request(), payload).headers["etag"] == etag
    return responses.conditional_json_response(_request(if_none_match), payload).status_code


def _cached_status(if_none_match: str | None, etag: str) -> int:
    response = _cached_not_modified_response(_request(if_none_match), Response(headers={"ETag": etag}))
    return 200 if response is None else response.status_code


_FRESH_ETAG = responses.conditional_json_response(_request(), {"a": 1}).headers["etag"]


@pytest.mark.parametrize("status_of", [_fresh_status, _cached_status], ids=["fresh", "cached"])
@pytest.mark.parametrize(
    ("if_none_match", "expected"),
    [
        ("*", 304),
        ("{etag}", 304),
        ('"other", {etag}', 304),
        ("W/{etag}", 304),
        ('"other"', 200),
        (None, 200),
    ],
)
def test_fresh_and_cached_responses_agree_on_if_none_match(
    status_of: Callable[[str | None, str], int], if_none_match: str | None, expected: int
) -> None:
    """A fresh response and a cached one answer the same ``If-None-Match`` with the same status."""
    header = None if if_none_match is None else if_none_match.format(etag=_FRESH_ETAG)
    assert status_of(header, _FRESH_ETAG) == expected


def test_missing_etag_never_matches() -> None:
    """A cached response without an ETag never turns into a 304, even for ``*``."""
    assert not responses.etag_matches("*", None)

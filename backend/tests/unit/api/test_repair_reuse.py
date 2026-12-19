"""Tests for the repair panel's sources: iFixit search and the Open Repair Data summary.

The iFixit responses are fictional, shaped like the API's search results. No test reaches
the network: requests go through the shared client's allowlist into a MockTransport.
"""

import asyncio
import json
import logging
import time
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any

import httpx
import pytest
from fastapi import Response
from fastapi.routing import APIRoute
from opentelemetry.instrumentation.utils import is_http_instrumentation_enabled
from pydantic import SecretStr

from app.api.application import repair_reuse
from app.api.application.repair_reuse import (
    OPEN_REPAIR_SUMMARY_PATH,
    IfixitGuideRead,
    IfixitUnavailableError,
    OpenRepairOutcomesRead,
    _Throttle,
    ifixit_queries,
    open_repair_outcomes,
    relevant_guides,
    search_ifixit_guides,
)
from app.api.application.routers.repair_reuse import get_product_repair_guides
from app.api.application.routers.repair_reuse import router as repair_router
from app.api.auth.services.rate_limiter import API_READ_RATE_LIMIT_DEPENDENCY, API_REPAIR_GUIDES_RATE_LIMIT_DEPENDENCY
from app.core.clients.http import create_http_client
from app.core.config.core import settings
from app.core.constants import DAY
from app.core.logging import RequestContextFilter
from scripts.generate import build_open_repair_summary

if TYPE_CHECKING:
    from collections.abc import AsyncIterator, Callable
    from pathlib import Path


def _guide(guide_id: int, title: str, **extra: object) -> dict[str, object]:
    return {
        "dataType": "guide",
        "guideid": guide_id,
        "url": f"https://www.ifixit.com/Guide/Example/{guide_id}",
        "title": title,
        "username": "Ada Example",
        "difficulty": "Moderate",
        "category": "Example Kettle 3000",
        **extra,
    }


TEST_API_KEY = SecretStr("fictional-ifixit-key")


FICTIONAL_SEARCH = {
    "search": "example kettle",
    "totalResults": 3,
    "results": [
        _guide(101, "Example Kettle 3000 Switch Replacement"),
        _guide(102, "Example Kettle 3000 Lid Hinge Replacement", username="", difficulty=""),
        # A wiki page and an off-site link must not show up as guides.
        {"dataType": "wiki", "title": "Example Kettle 3000", "url": "https://www.ifixit.com/Device/Example"},
        _guide(103, "Mirror", url="https://mirror.example.org/Guide/103"),
        # A loose match: nothing in its title or device is in the query.
        _guide(104, "Yellow Light of Death Repair", category="Games Console 3"),
    ],
}


@pytest.fixture(autouse=True)
async def memory_cache(monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[None]:
    """Start with an empty guide cache and no throttle spacing."""
    monkeypatch.setattr(repair_reuse, "_cached_ifixit_guides", {})
    monkeypatch.setattr(settings, "ifixit_api_key", TEST_API_KEY)
    monkeypatch.setattr(repair_reuse, "_ifixit_throttle", _Throttle(0.0, repair_reuse.IFIXIT_MAX_QUEUE_SECONDS))
    yield
    for _, expiry in repair_reuse._cached_ifixit_guides.values():
        expiry.cancel()


def _client(responses: Callable[[httpx.Request], httpx.Response], seen: list[httpx.Request]) -> httpx.AsyncClient:
    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return responses(request)

    return create_http_client(transport=httpx.MockTransport(handler))


def test_queries_go_from_specific_to_general_without_repeats() -> None:
    """Brand and model first, then name, then type; blanks and case-repeats are dropped."""
    assert ifixit_queries(brand="Acme", model=" K-3000 ", name="acme k-3000", product_type="Kettle") == [
        "Acme K-3000",
        "Kettle",
    ]


def test_queries_skip_a_brand_without_a_model() -> None:
    """A brand alone would match thousands of unrelated guides."""
    assert ifixit_queries(brand="Acme", model=None, name="  ", product_type=None) == []
    assert ifixit_queries(brand="Acme", model="", name="Old kettle", product_type=None) == ["Old kettle"]
    assert ifixit_queries(brand=None, model="K-3000", name="Old kettle", product_type=None) == ["K-3000", "Old kettle"]


def test_queries_skip_wordless_terms_and_cap_length() -> None:
    """Dots alone would leave the search path; a long name is cut, not sent whole."""
    assert ifixit_queries(brand=None, model=None, name="..", product_type="-") == []
    (long_query,) = ifixit_queries(brand=None, model=None, name="Kettle " * 40, product_type=None)
    assert len(long_query) <= repair_reuse.IFIXIT_MAX_QUERY_LENGTH
    assert long_query.startswith("Kettle Kettle")


def _found(title: str, device: str | None) -> IfixitGuideRead:
    return IfixitGuideRead(
        title=title, url="https://www.ifixit.com/Guide/x/1", author=None, difficulty=None, device=device
    )


@pytest.mark.parametrize(
    ("guide", "query", "brand", "kept"),
    [
        (_found("Example Kettle 3000 Switch Replacement", "Example Kettle 3000"), "Example Kettle 3000", None, True),
        # Brand words alone do not make a match: another product of the same brand.
        (_found("Acme Toaster T2 Lever Replacement", "Acme Toaster T2"), "Acme K-3000", "Acme", False),
        (_found("Acme K-3000 Lid Replacement", "Acme K-3000"), "Acme K-3000", "Acme", True),
        # The brand may be missing from iFixit's device name.
        (_found("K-3000 Lid Replacement", "K-3000"), "Acme K-3000", "Acme", True),
        # A part word does not make a match when the device differs.
        (_found("Example Phone 6 Battery Replacement", "Example Phone 6"), "Laptop battery", None, False),
        # One family word ("Pro", "Galaxy") is not enough: the model number must be there too.
        (
            _found("Example Tablet Pro 12.9 Screen Replacement", "Example Tablet Pro 12.9"),
            "Acme Phone 12 Pro",
            "Acme",
            False,
        ),
        (_found("Galaxy S9 Battery Replacement", "Galaxy S9"), "Example Galaxy S10", "Example", False),
        (_found("Acme Phone 12 Pro Screen Replacement", "Acme Phone 12 Pro"), "Acme Phone 12 Pro", "Acme", True),
        (_found("Example Kettle 4 Hinge", "Example Kettle 4"), "Example Kettle 3", None, False),
        (_found("Example Kettle 3+ Hinge", "Example Kettle 3+"), "Example Kettle 3", None, False),
        (_found("Battery replacement", "Kettle"), "Kettle", None, True),
        (_found("Kettle", "Kettle"), "Kettle", None, True),
        (_found("Other device", None), "Northstar", "Northstar", False),
        # No device: the title decides.
        (_found("Example Kettle 3000 Teardown", None), "Example Kettle 3000", None, True),
    ],
)
def test_relevant_guides_drop_loose_matches(guide: IfixitGuideRead, query: str, brand: str | None, kept: bool) -> None:  # noqa: FBT001 # a parametrized expectation
    """Every query word but the brand must be in the guide's device or title."""
    assert relevant_guides([guide], query=query, brand=brand) == ([guide] if kept else [])


@pytest.mark.parametrize(
    ("model", "name", "category"),
    [
        ("Series 7", "Series", "Series 7 Plus"),
        ("Series 7 Plus", "Series", "Series 7"),
        ("Series 8", "Series", "Series 7"),
        ("Series 7", "Series", None),
        (None, "Northstar Series 7", "Series 7 Pro"),
    ],
)
async def test_endpoint_never_shows_a_different_model_through_a_fallback(
    model: str | None, name: str, category: str | None
) -> None:
    """A title or a broader fallback cannot confirm a known device model or name."""
    seen: list[httpx.Request] = []
    search = {"results": [_guide(101, "Series 7 Series 8 Switch Replacement", category=category)]}
    async with _client(lambda request: httpx.Response(200, json=search, request=request), seen) as client:
        result = await get_product_repair_guides(
            product=_product(brand="Northstar", model=model, name=name),
            session=_Session("Kettle"),  # ty: ignore[invalid-argument-type]
            http_client=client,
            response=Response(),
        )

    assert result is not None
    assert result.status == "available"
    assert result.guides == []
    assert len(seen) == (3 if model else 2)


@pytest.mark.parametrize("name", ["Kettle", None])
async def test_endpoint_shows_type_guides_if_the_record_only_names_the_type(name: str | None) -> None:
    """A generic record can show guides for devices of that type."""
    async with _client(lambda request: httpx.Response(200, json=FICTIONAL_SEARCH, request=request), []) as client:
        result = await get_product_repair_guides(
            product=_product(name=name),
            session=_Session("Kettle"),  # ty: ignore[invalid-argument-type]
            http_client=client,
            response=Response(),
        )

    assert result is not None
    assert result.query == "Kettle"
    assert len(result.guides) == 2


@pytest.mark.parametrize("device", ["Northstar Series 7 Plus", "Series 7+", "Series " + chr(0xFF17) + " Plus"])
def test_relevant_guides_allow_the_same_model_with_provider_spelling(device: str) -> None:
    """Brand, plus spelling, and full-width digits do not change the device model."""
    guide = _found("Hinge replacement", device)
    assert relevant_guides([guide], query="Series", brand="Northstar", model="Series 7+") == [guide]


def test_relevant_guides_reject_a_model_without_identifying_words() -> None:
    """A placeholder model and a placeholder device category are not a match."""
    guide = _found("Hinge replacement", "???")
    assert relevant_guides([guide], query="Series", brand=None, model="...") == []


async def test_search_does_not_read_or_write_the_shared_cache(monkeypatch: pytest.MonkeyPatch) -> None:
    """Deployments can put the shared cache on durable Redis."""

    def reject_shared_cache(*_args: object, **_kwargs: object) -> None:
        pytest.fail("iFixit content must not use the shared cache")

    monkeypatch.setattr("app.core.cache._backend_get", reject_shared_cache)
    monkeypatch.setattr("app.core.cache._backend.set", reject_shared_cache)
    async with _client(lambda request: httpx.Response(200, json=FICTIONAL_SEARCH, request=request), []) as client:
        assert await search_ifixit_guides("Example Kettle 3000", api_key=TEST_API_KEY, http_client=client)


async def test_search_does_not_redirect_or_put_private_text_in_telemetry() -> None:
    """Send the bearer only to iFixit and keep product search text out of telemetry."""
    seen: list[httpx.Request] = []
    observability: list[tuple[bool, bool]] = []
    next_url = "https://api.pwnedpasswords.com/range/"

    def reply(request: httpx.Request) -> httpx.Response:
        record = logging.LogRecord("httpx", logging.INFO, __file__, 1, str(request.url), (), None)
        observability.append((RequestContextFilter().filter(record), is_http_instrumentation_enabled()))
        if request.url.host == "www.ifixit.com":
            return httpx.Response(302, headers={"Location": next_url})
        return httpx.Response(200)

    async with _client(reply, seen) as client:
        client.follow_redirects = True
        with pytest.raises(httpx.HTTPStatusError):
            await search_ifixit_guides("Example Kettle", api_key=TEST_API_KEY, http_client=client)
        assert len(seen) == 1
        await client.get(next_url)

    assert observability == [(False, False), (True, True)]
    assert seen[0].headers.get("Authorization") == "Bearer fictional-ifixit-key"
    assert "Authorization" not in seen[1].headers


async def test_search_keeps_only_ifixit_guides_with_their_credit() -> None:
    """Wiki pages and off-site URLs are dropped; empty author and difficulty become None."""
    seen: list[httpx.Request] = []
    async with _client(lambda request: httpx.Response(200, json=FICTIONAL_SEARCH, request=request), seen) as client:
        client.timeout = httpx.Timeout(30.0)
        guides = await search_ifixit_guides("Example Kettle/3000", api_key=TEST_API_KEY, http_client=client)

    assert [guide.title for guide in guides] == [
        "Example Kettle 3000 Switch Replacement",
        "Example Kettle 3000 Lid Hinge Replacement",
        "Yellow Light of Death Repair",
    ]
    assert guides[0].author == "Ada Example"
    assert guides[0].difficulty == "Moderate"
    assert guides[1].author is None
    assert guides[1].difficulty is None
    assert seen[0].url.raw_path.startswith(b"/api/2.0/search/Example%20Kettle%2F3000?")
    assert seen[0].url.params["filter"] == "guide"
    assert seen[0].url.params["limit"] == "5"
    assert seen[0].extensions["timeout"] == dict.fromkeys(("connect", "read", "write", "pool"), 5.0)
    assert seen[0].headers["User-Agent"] == "r9lab-backend"
    assert seen[0].headers.get("Authorization") == "Bearer fictional-ifixit-key"


async def test_search_results_are_cached_and_failures_are_not() -> None:
    """A success is served from the cache; a failure raises and the next call tries again."""
    seen: list[httpx.Request] = []
    # A 400 rather than a 503, which would also pause searches for a minute.
    replies = iter([httpx.Response(400), httpx.Response(200, json=FICTIONAL_SEARCH)])
    async with _client(lambda _request: next(replies), seen) as client:
        with pytest.raises(httpx.HTTPStatusError):
            await search_ifixit_guides("Example Kettle 3000", api_key=TEST_API_KEY, http_client=client)
        first = await search_ifixit_guides("Example Kettle 3000", api_key=TEST_API_KEY, http_client=client)
        second = await search_ifixit_guides("Example Kettle 3000", api_key=TEST_API_KEY, http_client=client)

    assert len(seen) == 2
    assert first == second


@pytest.mark.parametrize(
    "body",
    [
        b"<html>Down for maintenance</html>",
        b"{}",
        b'{"results": null}',
        b"[]",
        b'{"results": [{"dataType": "guide", "title": "Example", "url": null}]}',
    ],
)
async def test_search_reports_an_unreadable_response_as_unavailable(body: bytes) -> None:
    """A 200 that is not a search response raises the error the endpoint handles, not a 500."""
    seen: list[httpx.Request] = []
    async with _client(lambda request: httpx.Response(200, content=body, request=request), seen) as client:
        with pytest.raises(IfixitUnavailableError, match=r"^iFixit sent a search response R9lab cannot read$"):
            await search_ifixit_guides("Example Kettle 3000", api_key=TEST_API_KEY, http_client=client)
        # It also pauses searching, as a challenge page in place of JSON usually means a block.
        with pytest.raises(IfixitUnavailableError):
            await search_ifixit_guides("Another Kettle", api_key=TEST_API_KEY, http_client=client)
    assert len(seen) == 1


def _timeout(request: httpx.Request) -> httpx.Response:
    msg = "fictional timeout"
    raise httpx.ReadTimeout(msg, request=request)


@pytest.mark.parametrize(
    ("reply", "pauses"),
    [
        (lambda request: httpx.Response(429, request=request), True),
        (lambda request: httpx.Response(503, request=request), True),
        (lambda request: httpx.Response(401, request=request), True),
        (lambda request: httpx.Response(403, request=request), True),
        (_timeout, True),
        # One bad query says nothing about iFixit itself, and a product name could provoke
        # either, so neither may switch the search off for everyone.
        (lambda request: httpx.Response(414, request=request), False),
        (lambda request: httpx.Response(500, request=request), False),
    ],
)
async def test_rate_limits_and_outages_pause_every_search(
    reply: Callable[[httpx.Request], httpx.Response],
    pauses: bool,  # noqa: FBT001 # a parametrized expectation
) -> None:
    """Pause when iFixit rejects the credential, rate-limits or fails."""
    seen: list[httpx.Request] = []
    async with _client(reply, seen) as client:
        with pytest.raises(httpx.HTTPError):
            await search_ifixit_guides("Example Kettle 3000", api_key=TEST_API_KEY, http_client=client)
        if pauses:
            with pytest.raises(IfixitUnavailableError):
                await search_ifixit_guides("Another Kettle", api_key=TEST_API_KEY, http_client=client)
            assert len(seen) == 1
        else:
            with pytest.raises(httpx.HTTPError):
                await search_ifixit_guides("Another Kettle", api_key=TEST_API_KEY, http_client=client)
            assert len(seen) == 2


async def test_ifixit_cache_evicts_at_its_bound_and_expires_unused_entries(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep the per-process cache bounded and delete expired results even without another lookup."""
    assert repair_reuse.IFIXIT_CACHE_SECONDS < DAY
    monkeypatch.setattr(repair_reuse, "IFIXIT_CACHE_LIMIT", 1)
    monkeypatch.setattr(repair_reuse, "IFIXIT_CACHE_SECONDS", 0.01)
    seen: list[httpx.Request] = []
    async with _client(lambda request: httpx.Response(200, json=FICTIONAL_SEARCH, request=request), seen) as client:
        for query in ("first", "second", "first"):
            await search_ifixit_guides(query, api_key=TEST_API_KEY, http_client=client)
            assert len(repair_reuse._cached_ifixit_guides) == 1
        await asyncio.sleep(0.02)

    assert len(seen) == 3
    assert not repair_reuse._cached_ifixit_guides


async def test_ifixit_cache_misses_at_the_exact_expiry_before_the_timer_runs(monkeypatch: pytest.MonkeyPatch) -> None:
    """A pending timer does not make an expired result fresh again."""
    loop = asyncio.get_running_loop()
    expiry = loop.call_later(300, lambda: None)
    query = "Kettle"
    repair_reuse._cached_ifixit_guides[query] = ([], expiry)
    fake_loop = SimpleNamespace(time=expiry.when, call_later=loop.call_later)
    monkeypatch.setattr(repair_reuse, "asyncio", SimpleNamespace(get_running_loop=lambda: fake_loop))
    async with _client(lambda request: httpx.Response(200, json=FICTIONAL_SEARCH, request=request), []) as client:
        assert await search_ifixit_guides(query, api_key=TEST_API_KEY, http_client=client)

    assert expiry.cancelled()


async def test_ifixit_cache_replaces_the_timer_for_concurrent_misses() -> None:
    """An earlier result cannot expire a newer result for the same query."""
    started = asyncio.Event()
    release = asyncio.Event()

    async def reply(request: httpx.Request) -> httpx.Response:
        if not started.is_set():
            started.set()
            await release.wait()
        return httpx.Response(200, json=FICTIONAL_SEARCH, request=request)

    async with create_http_client(transport=httpx.MockTransport(reply)) as client:
        first = asyncio.create_task(search_ifixit_guides("Kettle", api_key=TEST_API_KEY, http_client=client))
        await started.wait()
        await search_ifixit_guides("Kettle", api_key=TEST_API_KEY, http_client=client)
        earlier_timer = repair_reuse._cached_ifixit_guides["Kettle"][1]
        release.set()
        await first

    assert earlier_timer.cancelled()
    assert not repair_reuse._cached_ifixit_guides["Kettle"][1].cancelled()


async def test_throttle_spaces_calls() -> None:
    """Two calls through the throttle are at least its interval apart."""
    throttle = _Throttle(0.05, max_wait=1.0)
    start = time.monotonic()
    await throttle.wait()
    await throttle.wait()
    assert time.monotonic() - start >= 0.05


async def test_throttle_books_exact_slots_and_recovers_after_pause(monkeypatch: pytest.MonkeyPatch) -> None:
    """The queue allows its boundary slot, refuses the next, then resumes at the pause deadline."""
    sleeps: list[float] = []
    now = -10.0
    throttle = _Throttle(2.0, max_wait=4.0)

    async def record_sleep(delay: float) -> None:
        sleeps.append(delay)

    monkeypatch.setattr(repair_reuse, "time", SimpleNamespace(monotonic=lambda: now))
    monkeypatch.setattr(repair_reuse, "asyncio", SimpleNamespace(sleep=record_sleep))
    await throttle.wait()
    await throttle.wait()
    await throttle.wait()
    assert sleeps == [2.0, 4.0]
    with pytest.raises(IfixitUnavailableError, match="too many iFixit searches queued"):
        await throttle.wait()

    now = 20.0
    throttle.pause(6.0)
    throttle.pause(1.0)
    now = 25.0
    with pytest.raises(IfixitUnavailableError, match="holding off after an iFixit failure"):
        await throttle.wait()
    now = 26.0
    await throttle.wait()
    await throttle.wait()
    assert sleeps == [2.0, 4.0, 2.0]


async def test_a_pause_stops_calls_already_waiting_for_their_slot() -> None:
    """A call booked before a 429 must not go out after it."""
    throttle = _Throttle(0.05, max_wait=1.0)
    await throttle.wait()
    waiting = asyncio.create_task(throttle.wait())
    await asyncio.sleep(0)
    throttle.pause(60)
    with pytest.raises(IfixitUnavailableError, match=r"^holding off after an iFixit failure$"):
        await waiting


async def test_throttle_refuses_rather_than_queues_too_long() -> None:
    """A call whose slot is further away than the cap is refused at once."""
    throttle = _Throttle(1.0, max_wait=2.0)
    # Three concurrent callers book the slots now, in 1 s and in 2 s.
    queued = [asyncio.create_task(throttle.wait()) for _ in range(3)]
    await asyncio.sleep(0)
    with pytest.raises(IfixitUnavailableError):
        await throttle.wait()  # in 3 s: over the cap
    for task in queued:
        task.cancel()


@pytest.mark.parametrize(
    ("type_name", "category"),
    [
        ("Kettle", "Kettle"),
        ("  laptop ", "Laptop"),
        ("Smartphone", "Mobile"),
        ("electric kettle", "Kettle"),
        ("electric  kettle", "Kettle"),
        (chr(0xFF2B) + "ettle", "Kettle"),  # a full-width capital K
    ],
)
def test_open_repair_matches_by_name_or_alias(type_name: str, category: str) -> None:
    """ORDS category names match case-insensitively; known R9lab names go through aliases."""
    outcomes = open_repair_outcomes(type_name)
    assert outcomes is not None
    assert outcomes.category == category
    assert outcomes.source.licence == "CC BY-SA 4.0"


@pytest.mark.parametrize("type_name", [None, "", "Printed circuit board assembly"])
def test_open_repair_returns_none_without_a_match(type_name: str | None) -> None:
    """No type, or a type with no ORDS category, gives no outcomes rather than a guess."""
    assert open_repair_outcomes(type_name) is None


def test_open_repair_ignores_an_alias_whose_category_was_removed(monkeypatch: pytest.MonkeyPatch) -> None:
    """An old alias must not break the panel when the upstream category is renamed."""
    monkeypatch.setitem(repair_reuse.ORDS_CATEGORY_ALIASES, "example device", "removed category")
    assert open_repair_outcomes("Example device") is None


def test_every_alias_points_at_a_category_in_the_summary() -> None:
    """A rebuilt summary that drops or renames a category breaks an alias silently otherwise."""
    categories = json.loads(OPEN_REPAIR_SUMMARY_PATH.read_text(encoding="utf-8"))["categories"]
    assert set(repair_reuse.ORDS_CATEGORY_ALIASES.values()) <= set(categories)


def test_committed_summary_parses_for_every_category() -> None:
    """Every category in the committed summary fits the response schema."""
    summary = json.loads(OPEN_REPAIR_SUMMARY_PATH.read_text(encoding="utf-8"))
    for category, counts in summary["categories"].items():
        outcomes = OpenRepairOutcomesRead(category=category, **counts, source=summary["source"])
        assert outcomes.fixed + outcomes.repairable + outcomes.end_of_life <= outcomes.records


class _Session:
    """Stands in for the database session: the endpoint only looks up the product type."""

    def __init__(self, type_name: str | None) -> None:
        self.type_name = type_name
        self.closed = False

    async def get(self, _model: object, _id: int) -> Any:
        return SimpleNamespace(name=self.type_name)

    async def close(self) -> None:
        self.closed = True


def _product(**fields: object) -> Any:
    return SimpleNamespace(**{"brand": None, "model": None, "name": None, "product_type_id": 7} | fields)


async def test_endpoint_falls_back_to_the_next_query_when_one_finds_nothing() -> None:
    """Brand and model find nothing here, so the product name's guides are shown."""
    seen: list[httpx.Request] = []

    def reply(request: httpx.Request) -> httpx.Response:
        found = FICTIONAL_SEARCH if "Kettle 3000" not in request.url.path else {"results": []}
        return httpx.Response(200, json=found, request=request)

    async with _client(reply, seen) as client:
        result = await get_product_repair_guides(
            product=_product(brand="Example", model="Kettle 3000", name="Old kettle"),
            session=_Session("Kettle"),  # ty: ignore[invalid-argument-type]
            http_client=client,
            response=Response(),
        )

    assert result is not None
    assert result.query == "Old kettle"
    assert result.status == "available"
    assert result.search_url == "https://www.ifixit.com/Search?query=Old+kettle"
    assert len(result.guides) == 2
    assert result.source.licence == "CC BY-NC-SA 3.0"
    assert len(seen) == 2


async def test_endpoint_offers_the_search_link_when_ifixit_is_down() -> None:
    """The search link still works during an outage."""
    seen: list[httpx.Request] = []
    async with _client(lambda request: httpx.Response(502, request=request), seen) as client:
        result = await get_product_repair_guides(
            product=_product(name="Example Kettle 3000"),
            session=_Session("Kettle"),  # ty: ignore[invalid-argument-type]
            http_client=client,
            response=Response(),
        )

    assert result is not None
    assert result.status == "unavailable"
    assert result.guides == []


async def test_endpoint_returns_its_database_connection_before_calling_ifixit() -> None:
    """A page view waiting on iFixit must not hold a pooled database connection."""
    session = _Session("Kettle")
    closed_at_call: list[bool] = []

    def reply(request: httpx.Request) -> httpx.Response:
        closed_at_call.append(session.closed)
        return httpx.Response(200, json=FICTIONAL_SEARCH, request=request)

    async with _client(reply, []) as client:
        await get_product_repair_guides(
            product=_product(name="Example Kettle 3000"),
            session=session,  # ty: ignore[invalid-argument-type]
            http_client=client,
            response=Response(),
        )

    assert closed_at_call == [True]


async def test_endpoint_survives_an_unreadable_ifixit_response() -> None:
    """A 200 that is not a search response degrades like an outage."""
    async with _client(lambda request: httpx.Response(200, content=b"<html></html>", request=request), []) as client:
        result = await get_product_repair_guides(
            product=_product(name="Example Kettle 3000"),
            session=_Session("Kettle"),  # ty: ignore[invalid-argument-type]
            http_client=client,
            response=Response(),
        )

    assert result is not None
    assert result.status == "unavailable"


def test_repair_guide_lookups_do_not_spend_the_other_read_routes_budget() -> None:
    """Guide retries draw from a separate bucket from local outcome reads."""
    routes = {route.path: route for route in repair_router.routes if isinstance(route, APIRoute)}
    assert API_READ_RATE_LIMIT_DEPENDENCY in routes["/products/{product_id}/repair-outcomes"].dependencies
    guide_dependencies = routes["/products/{product_id}/repair-guides"].dependencies
    assert API_REPAIR_GUIDES_RATE_LIMIT_DEPENDENCY in guide_dependencies
    assert API_READ_RATE_LIMIT_DEPENDENCY not in guide_dependencies


async def test_without_an_api_key_offer_only_the_search_link(monkeypatch: pytest.MonkeyPatch) -> None:
    """No configured key means no upstream call, even on a cold search."""
    monkeypatch.setattr(settings, "ifixit_api_key", SecretStr(""))
    seen: list[httpx.Request] = []
    response = Response()
    async with _client(lambda request: httpx.Response(500, request=request), seen) as client:
        guides = await get_product_repair_guides(
            product=_product(name="Example Kettle 3000"),
            session=_Session("Kettle"),  # ty: ignore[invalid-argument-type]
            http_client=client,
            response=response,
        )

    assert guides is not None
    assert guides.status == "link_only"
    assert guides.guides == []
    assert guides.search_url == "https://www.ifixit.com/Search?query=Example+Kettle+3000"
    assert seen == []
    assert "no-store" in response.headers["Cache-Control"]


async def test_endpoint_with_nothing_to_search_returns_no_ifixit_block() -> None:
    """A product with no name, model or type makes no outside request."""
    seen: list[httpx.Request] = []
    async with _client(lambda request: httpx.Response(500, request=request), seen) as client:
        result = await get_product_repair_guides(
            product=_product(product_type_id=None),
            session=_Session(None),  # ty: ignore[invalid-argument-type]
            http_client=client,
            response=Response(),
        )

    assert result is None
    assert seen == []


def test_build_script_counts_outcomes_barriers_and_coded_faults(tmp_path: Path) -> None:
    """The summary holds counts only, and uninformative fault codes stay out of the top list."""
    aggregate = tmp_path / "aggregate.csv"
    aggregate.write_text(
        "id,product_category,repair_status,repair_barrier_if_end_of_life\n"
        "a1,Kettle,Fixed,\n"
        "a2,Kettle,End of life,Spare parts not available\n"
        "a3,Kettle,End of life,\n"
        "a4,Kettle,Unknown,\n"
        "a5,Mobile,Repairable,\n",
        encoding="utf-8",
    )
    quest = tmp_path / "mobifix.csv"
    quest.write_text(
        "id,fault_type,repair_status\nm1,Screen,Fixed\nm2,Screen,Fixed\nm3,Unknown,Fixed\nm4,Other,Fixed\n",
        encoding="utf-8",
    )

    categories = build_open_repair_summary.summarise(aggregate, {"Mobile": quest})

    assert categories["Kettle"] == {
        "records": 4,
        "fixed": 1,
        "repairable": 0,
        "end_of_life": 2,
        "top_barriers": [{"label": "Spare parts not available", "count": 1}],
        "faults": None,
    }
    assert categories["Mobile"]["faults"] == {
        "source": "MobiFix",
        "records": 4,
        "top": [{"label": "Screen", "count": 2}],
    }


def test_build_script_reads_a_byte_order_mark_and_rejects_an_unknown_quest_category(tmp_path: Path) -> None:
    """A BOM must not hide the first column, and a quest for a category with no records is an error."""
    aggregate = tmp_path / "aggregate.csv"
    aggregate.write_text(
        "product_category,repair_status,repair_barrier_if_end_of_life\nKettle,Fixed,\n", encoding="utf-8-sig"
    )
    quest = tmp_path / "mobifix.csv"
    quest.write_text("id,fault_type\nm1,Screen\n", encoding="utf-8")

    assert build_open_repair_summary.summarise(aggregate, {})["Kettle"]["fixed"] == 1
    with pytest.raises(ValueError, match="Mobile"):
        build_open_repair_summary.summarise(aggregate, {"Mobile": quest})


@pytest.mark.parametrize("quest", ["Mobile", "=mobifix.csv"])
def test_build_script_refuses_a_quest_without_category_and_file(
    quest: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """--quest takes CATEGORY=CSV; anything else stops with a usage error, not a traceback."""
    aggregate = tmp_path / "aggregate.csv"
    aggregate.write_text("product_category,repair_status,repair_barrier_if_end_of_life\n", encoding="utf-8")
    argv = [
        "build",
        "--aggregate",
        str(aggregate),
        "--quest",
        quest,
        "--dataset-version",
        "v",
        "--output",
        str(tmp_path / "o.json"),
    ]
    monkeypatch.setattr("sys.argv", argv)
    with pytest.raises(SystemExit) as exit_info:
        build_open_repair_summary.main()
    assert exit_info.value.code == 2

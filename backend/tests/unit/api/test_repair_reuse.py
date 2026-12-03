"""Tests for the repair panel's sources: iFixit search and the Open Repair Data summary.

The iFixit responses are fictional, shaped like the API's search results. No test reaches
the network: requests go through the shared client's allowlist into a MockTransport.
"""

import json
import time
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any

import httpx
import pytest

from app.api.application import repair_reuse
from app.api.application.repair_reuse import (
    OPEN_REPAIR_SUMMARY_PATH,
    OpenRepairOutcomesRead,
    _Throttle,
    ifixit_queries,
    open_repair_outcomes,
    search_ifixit_guides,
)
from app.api.application.routers.repair_reuse import get_product_repair_resources
from app.core.cache import clear_cache_namespace, init_cache
from app.core.clients.http import create_http_client
from app.core.config.models import CacheNamespace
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
    """Use the in-memory cache, start each test with it empty, and drop the 1 s spacing."""
    init_cache(None)
    await clear_cache_namespace(CacheNamespace.EXTERNAL_DATA)
    monkeypatch.setattr(repair_reuse._ifixit_throttle, "interval", 0.0)
    yield
    await clear_cache_namespace(CacheNamespace.EXTERNAL_DATA)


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


async def test_search_keeps_only_ifixit_guides_with_their_credit() -> None:
    """Wiki pages, off-site URLs and loose matches are dropped; empty author and difficulty become None."""
    seen: list[httpx.Request] = []
    async with _client(lambda request: httpx.Response(200, json=FICTIONAL_SEARCH, request=request), seen) as client:
        guides = await search_ifixit_guides("Example Kettle 3000", http_client=client)

    assert [guide.title for guide in guides] == [
        "Example Kettle 3000 Switch Replacement",
        "Example Kettle 3000 Lid Hinge Replacement",
    ]
    assert guides[0].author == "Ada Example"
    assert guides[1].author is None
    assert guides[1].difficulty is None
    assert seen[0].url.raw_path.startswith(b"/api/2.0/search/Example%20Kettle%203000?")
    assert seen[0].url.params["filter"] == "guide"
    assert seen[0].headers["User-Agent"] == "r9lab-backend"


async def test_search_results_are_cached_and_failures_are_not() -> None:
    """A success is served from the cache; a failure raises and the next call tries again."""
    seen: list[httpx.Request] = []
    replies = iter([httpx.Response(503), httpx.Response(200, json=FICTIONAL_SEARCH)])
    async with _client(lambda _request: next(replies), seen) as client:
        with pytest.raises(httpx.HTTPStatusError):
            await search_ifixit_guides("Example Kettle 3000", http_client=client)
        first = await search_ifixit_guides("Example Kettle 3000", http_client=client)
        second = await search_ifixit_guides("Example Kettle 3000", http_client=client)

    assert len(seen) == 2
    assert first == second


async def test_throttle_spaces_calls() -> None:
    """Two calls through the throttle are at least its interval apart."""
    throttle = _Throttle(0.05)
    start = time.monotonic()
    await throttle.wait()
    await throttle.wait()
    assert time.monotonic() - start >= 0.05


@pytest.mark.parametrize(
    ("type_name", "category"),
    [("Kettle", "Kettle"), ("  laptop ", "Laptop"), ("Smartphone", "Mobile"), ("electric kettle", "Kettle")],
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

    async def get(self, _model: object, _id: int) -> Any:
        return SimpleNamespace(name=self.type_name)


def _product(**fields: object) -> Any:
    return SimpleNamespace(**{"brand": None, "model": None, "name": None, "product_type_id": 7} | fields)


async def test_endpoint_falls_back_to_the_next_query_when_one_finds_nothing() -> None:
    """Brand and model find nothing here, so the product name's guides are shown."""
    seen: list[httpx.Request] = []

    def reply(request: httpx.Request) -> httpx.Response:
        found = FICTIONAL_SEARCH if "Example" in request.url.path else {"results": []}
        return httpx.Response(200, json=found, request=request)

    async with _client(reply, seen) as client:
        result = await get_product_repair_resources(
            product=_product(brand="Acme", model="K1", name="Example Kettle 3000"),
            session=_Session("Kettle"),  # ty: ignore[invalid-argument-type]
            http_client=client,
        )

    assert result.ifixit is not None
    assert result.ifixit.query == "Example Kettle 3000"
    assert result.ifixit.available is True
    assert result.ifixit.search_url == "https://www.ifixit.com/Search?query=Example+Kettle+3000"
    assert len(result.ifixit.guides) == 2
    assert result.ifixit.source.licence == "CC BY-NC-SA 3.0"
    assert result.open_repair is not None
    assert result.open_repair.category == "Kettle"
    assert len(seen) == 2


async def test_endpoint_offers_the_search_link_when_ifixit_is_down() -> None:
    """An outage leaves the search link and the Open Repair block in place."""
    seen: list[httpx.Request] = []
    async with _client(lambda request: httpx.Response(502, request=request), seen) as client:
        result = await get_product_repair_resources(
            product=_product(name="Example Kettle 3000"),
            session=_Session("Kettle"),  # ty: ignore[invalid-argument-type]
            http_client=client,
        )

    assert result.ifixit is not None
    assert result.ifixit.available is False
    assert result.ifixit.guides == []
    assert result.open_repair is not None


async def test_endpoint_with_nothing_to_search_returns_no_ifixit_block() -> None:
    """A product with no name, model or type makes no outside request."""
    seen: list[httpx.Request] = []
    async with _client(lambda request: httpx.Response(500, request=request), seen) as client:
        result = await get_product_repair_resources(
            product=_product(product_type_id=None),
            session=_Session(None),  # ty: ignore[invalid-argument-type]
            http_client=client,
        )

    assert result.ifixit is None
    assert result.open_repair is None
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

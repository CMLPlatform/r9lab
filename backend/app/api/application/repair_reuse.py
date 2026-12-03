"""Repair guides and repair outcomes from public sources, for a product page.

None of this is R9lab data. Every block carries its source and licence, and nothing here is
written to the database or to the dataset release.

- iFixit guides come from its public search API, fetched by the server so a visitor's
  browser never contacts iFixit until they open a link. The API terms allow caching a
  response for up to 24 hours and forbid storing content permanently.
- Open Repair Data outcomes come from a precomputed summary of counts per ORDS category
  (CC BY-SA 4.0), built by ``scripts/generate/build_open_repair_summary.py``.
"""

import asyncio
import json
import re
import time
import unicodedata
from functools import cache as memoize
from http import HTTPStatus
from pathlib import Path
from typing import Any  # noqa: TC003 # same as AsyncClient below
from urllib.parse import quote

from httpx import (
    AsyncClient,  # the cache decorator evaluates the signature at runtime
    HTTPError,
    HTTPStatusError,
    TransportError,
)
from pydantic import BaseModel, ValidationError

from app.core.cache import cache
from app.core.config.core import settings
from app.core.config.models import CacheNamespace

OPEN_REPAIR_SUMMARY_PATH = Path(__file__).parent / "resources" / "open_repair_summary.json"

IFIXIT_SEARCH_URL = "https://www.ifixit.com/api/2.0/search/"
IFIXIT_SITE_SEARCH_URL = "https://www.ifixit.com/Search?query="
IFIXIT_GUIDE_LIMIT = 5
IFIXIT_GUIDE_TYPE = "guide"
# One request a second per worker, so a burst of page views never floods the API.
IFIXIT_MIN_INTERVAL_SECONDS = 1.0
# A search that would wait longer than this for its slot is refused, so the queue stays short.
IFIXIT_MAX_QUEUE_SECONDS = 2.0
# After a rate limit, block, outage or timeout, no search for this long.
IFIXIT_BACKOFF_SECONDS = 60.0
IFIXIT_MAX_QUERY_LENGTH = 100

IFIXIT_SOURCE = {
    "name": "iFixit",
    "publisher": "iFixit and the guide authors",
    "url": "https://www.ifixit.com",
    "licence": "CC BY-NC-SA 3.0",
    "licence_url": "https://creativecommons.org/licenses/by-nc-sa/3.0/",
}

# Product type names that differ from their ORDS category name. From the rows of the
# r9lab-vocabulary ORDS crosswalk marked exact or close, plus phones: ORDS files every
# mobile phone under "Mobile".
ORDS_CATEGORY_ALIASES = {
    "clothes iron": "Iron",
    "docking station": "PC accessory",
    "electric kettle": "Kettle",
    "luminaire": "Lamp",
    "mobile phone": "Mobile",
    "radio": "Portable radio",
    "smartphone": "Mobile",
    "speaker": "Hi-Fi separates",
}


class SourceRead(BaseModel):
    """Who published the data and under which licence."""

    name: str
    publisher: str
    url: str
    licence: str
    licence_url: str
    version: str | None = None


class IfixitGuideRead(BaseModel):
    """One iFixit guide, as a link with its credit."""

    title: str
    url: str
    author: str | None
    difficulty: str | None
    device: str | None


class IfixitGuidesRead(BaseModel):
    """iFixit guides that match the product, and the search to see more."""

    query: str
    search_url: str
    # False when iFixit could not be reached: the page still offers the search link.
    available: bool
    guides: list[IfixitGuideRead]
    source: SourceRead


class CountRead(BaseModel):
    """A coded value and how many records carry it."""

    label: str
    count: int


class FaultsRead(BaseModel):
    """The most frequent coded faults from an Open Repair fault-coding quest."""

    source: str
    records: int
    top: list[CountRead]


class OpenRepairOutcomesRead(BaseModel):
    """Repair outcomes at community repair events for the product's ORDS category."""

    category: str
    records: int
    fixed: int
    repairable: int
    end_of_life: int
    top_barriers: list[CountRead]
    faults: FaultsRead | None
    source: SourceRead


class RepairResourcesRead(BaseModel):
    """Public repair information about products like this one. Not R9lab data."""

    ifixit: IfixitGuidesRead | None
    open_repair: OpenRepairOutcomesRead | None


@memoize
def _open_repair_summary() -> dict[str, Any]:
    return json.loads(OPEN_REPAIR_SUMMARY_PATH.read_text(encoding="utf-8"))


def _name_key(text: str) -> str:
    return " ".join(unicodedata.normalize("NFKC", text).split()).casefold()


def open_repair_outcomes(product_type_name: str | None) -> OpenRepairOutcomesRead | None:
    """Return the ORDS outcomes for a product type, matched by name or alias."""
    if not product_type_name:
        return None
    summary = _open_repair_summary()
    by_name = {_name_key(name): name for name in summary["categories"]}
    key = _name_key(product_type_name)
    category = by_name.get(key) or ORDS_CATEGORY_ALIASES.get(key)
    if category is None or category not in summary["categories"]:
        return None
    return OpenRepairOutcomesRead(category=category, **summary["categories"][category], source=summary["source"])


class IfixitUnavailableError(Exception):
    """iFixit gave no usable answer, or R9lab is holding off calling it."""


class _Throttle:
    """Space calls to one outside service ``interval`` seconds apart, without an unbounded queue.

    A call whose slot is more than ``max_wait`` seconds away is refused rather than queued,
    and after ``pause()`` every call is refused until the pause ends.
    """

    def __init__(self, interval: float, max_wait: float) -> None:
        self.interval = interval
        self.max_wait = max_wait
        self._next = float("-inf")
        self._paused_until = float("-inf")

    async def wait(self) -> None:
        # No lock needed: nothing awaits between reading and booking the slot.
        now = time.monotonic()
        if now < self._paused_until:
            msg = "holding off after an iFixit failure"
            raise IfixitUnavailableError(msg)
        slot = max(now, self._next)
        if slot - now > self.max_wait:
            msg = "too many iFixit searches queued"
            raise IfixitUnavailableError(msg)
        self._next = slot + self.interval
        if slot > now:
            await asyncio.sleep(slot - now)
            # A pause that started while this call waited covers it too.
            if time.monotonic() < self._paused_until:
                msg = "holding off after an iFixit failure"
                raise IfixitUnavailableError(msg)

    def pause(self, seconds: float) -> None:
        self._paused_until = max(self._paused_until, time.monotonic() + seconds)


_ifixit_throttle = _Throttle(IFIXIT_MIN_INTERVAL_SECONDS, IFIXIT_MAX_QUEUE_SECONDS)


# Answers that say iFixit is down, limiting or blocking R9lab. A plain 500 is left out: a
# query in a product name could provoke one, and it must not switch the search off for all.
_BACK_OFF_STATUSES = frozenset(
    {
        HTTPStatus.FORBIDDEN,
        HTTPStatus.TOO_MANY_REQUESTS,
        HTTPStatus.BAD_GATEWAY,
        HTTPStatus.SERVICE_UNAVAILABLE,
        HTTPStatus.GATEWAY_TIMEOUT,
    }
)


def _is_upstream_trouble(error: HTTPError) -> bool:
    """Return whether a failure says iFixit is down or limiting us, not that one query was bad."""
    if isinstance(error, HTTPStatusError):
        return error.response.status_code in _BACK_OFF_STATUSES
    return isinstance(error, TransportError)


@cache(expire=settings.cache.ttls[CacheNamespace.EXTERNAL_DATA], namespace=CacheNamespace.EXTERNAL_DATA)
async def search_ifixit_guides(query: str, *, http_client: AsyncClient) -> list[IfixitGuideRead]:
    """Return up to five iFixit guides for a search, unfiltered for relevance.

    Raises ``httpx.HTTPError`` or ``IfixitUnavailableError`` on failure rather than
    returning an empty list, so a failure is never cached. A rate limit, block, outage,
    timeout or unreadable answer also pauses every search for ``IFIXIT_BACKOFF_SECONDS``.
    """
    await _ifixit_throttle.wait()
    try:
        response = await http_client.get(
            f"{IFIXIT_SEARCH_URL}{quote(query, safe='')}",
            params={"filter": "guide", "limit": IFIXIT_GUIDE_LIMIT},
            timeout=5.0,
        )
        response.raise_for_status()
    except HTTPError as error:
        if _is_upstream_trouble(error):
            _ifixit_throttle.pause(IFIXIT_BACKOFF_SECONDS)
        raise
    try:
        results = _IfixitSearchResponse.model_validate_json(response.content).results
    except ValidationError as error:
        # Usually a challenge or maintenance page in place of JSON: back off as for a 503.
        _ifixit_throttle.pause(IFIXIT_BACKOFF_SECONDS)
        msg = "iFixit sent a search response R9lab cannot read"
        raise IfixitUnavailableError(msg) from error
    return [
        IfixitGuideRead(
            title=item.title,
            url=item.url,
            author=item.username or None,
            difficulty=item.difficulty or None,
            device=item.category or None,
        )
        for item in results
        if item.dataType == IFIXIT_GUIDE_TYPE and item.title and item.url.startswith("https://www.ifixit.com/")
    ]


class _IfixitSearchResult(BaseModel):
    dataType: str = ""  # noqa: N815 # iFixit's field name
    title: str = ""
    url: str = ""
    username: str | None = None
    difficulty: str | None = None
    category: str | None = None


class _IfixitSearchResponse(BaseModel):
    results: list[_IfixitSearchResult] = []


def _words(text: str) -> set[str]:
    # One-letter tokens ("3" in "Games Console 3") match too much to count.
    return {word for word in re.findall(r"\w+", text.casefold()) if len(word) > 1}


def relevant_guides(guides: list[IfixitGuideRead], *, query: str, brand: str | None) -> list[IfixitGuideRead]:
    """Drop the search's loose matches: every query word must be in the guide's device or title.

    The search also returns guides for other devices: a PlayStation guide for a laptop
    model, an iPad Pro guide for an "iPhone 12 Pro". One shared word is not enough, since
    "Pro" or "Galaxy" names a whole family. Brand words may be missing, as iFixit often
    leaves the brand out of a device name.
    """
    wanted = _words(query) - _words(brand or "") or _words(query)
    return [guide for guide in guides if wanted <= _words(f"{guide.device or ''} {guide.title}")]


def ifixit_queries(*, brand: str | None, model: str | None, name: str | None, product_type: str | None) -> list[str]:
    """Return search terms from most to least specific, without blanks, repeats or word-less terms."""
    # A brand alone matches thousands of guides, so it only counts with a model.
    brand_model = f"{brand} {model}" if brand and brand.strip() and model and model.strip() else None
    candidates = [brand_model, name, product_type]
    queries: list[str] = []
    for candidate in candidates:
        term = " ".join((candidate or "").split())[:IFIXIT_MAX_QUERY_LENGTH].strip()
        if _words(term) and term.casefold() not in (q.casefold() for q in queries):
            queries.append(term)
    return queries

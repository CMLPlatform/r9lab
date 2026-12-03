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
from functools import cache as memoize
from pathlib import Path
from typing import Any  # noqa: TC003 # same as AsyncClient below
from urllib.parse import quote

from httpx import AsyncClient  # noqa: TC002 # the cache decorator evaluates the signature at runtime
from pydantic import BaseModel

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


def open_repair_outcomes(product_type_name: str | None) -> OpenRepairOutcomesRead | None:
    """Return the ORDS outcomes for a product type, matched by name or alias."""
    if not product_type_name:
        return None
    summary = _open_repair_summary()
    by_name = {name.casefold(): name for name in summary["categories"]}
    key = product_type_name.strip().casefold()
    category = by_name.get(key) or ORDS_CATEGORY_ALIASES.get(key)
    if category is None or category not in summary["categories"]:
        return None
    return OpenRepairOutcomesRead(category=category, **summary["categories"][category], source=summary["source"])


class _Throttle:
    """Space calls to one outside service at least ``interval`` seconds apart."""

    def __init__(self, interval: float) -> None:
        self.interval = interval
        self._lock = asyncio.Lock()
        self._last = float("-inf")

    async def wait(self) -> None:
        async with self._lock:
            delay = self._last + self.interval - time.monotonic()
            if delay > 0:
                await asyncio.sleep(delay)
            self._last = time.monotonic()


_ifixit_throttle = _Throttle(IFIXIT_MIN_INTERVAL_SECONDS)


@cache(expire=settings.cache.ttls[CacheNamespace.EXTERNAL_DATA], namespace=CacheNamespace.EXTERNAL_DATA)
async def search_ifixit_guides(query: str, *, http_client: AsyncClient) -> list[IfixitGuideRead]:
    """Return up to five iFixit guides for a search. Raises ``httpx.HTTPError`` on failure.

    A failure raises rather than returning an empty list, so it is never cached.
    """
    await _ifixit_throttle.wait()
    response = await http_client.get(
        f"{IFIXIT_SEARCH_URL}{quote(query, safe='')}",
        params={"filter": "guide", "limit": IFIXIT_GUIDE_LIMIT},
        timeout=5.0,
    )
    response.raise_for_status()
    guides = [
        IfixitGuideRead(
            title=item["title"],
            url=item["url"],
            author=item.get("username") or None,
            difficulty=item.get("difficulty") or None,
            device=item.get("category") or None,
        )
        for item in response.json().get("results", [])
        if item.get("dataType") == IFIXIT_GUIDE_TYPE and item.get("url", "").startswith("https://www.ifixit.com/")
    ]
    # The search also returns loose matches (a PlayStation guide for a laptop model), so a
    # guide must share a word with the query in its title or device.
    query_words = _words(query)
    return [guide for guide in guides if query_words & _words(f"{guide.title} {guide.device or ''}")]


def _words(text: str) -> set[str]:
    return set(re.findall(r"\w+", text.casefold()))


def ifixit_queries(*, brand: str | None, model: str | None, name: str | None, product_type: str | None) -> list[str]:
    """Return search terms from most to least specific, without blanks or repeats."""
    # A brand alone matches thousands of guides, so it only counts with a model.
    brand_model = f"{brand} {model}" if brand and brand.strip() and model and model.strip() else None
    candidates = [brand_model, name, product_type]
    queries: list[str] = []
    for candidate in candidates:
        term = " ".join((candidate or "").split())
        if term and term.casefold() not in (q.casefold() for q in queries):
            queries.append(term)
    return queries

"""The product page's repair panel: public repair guides and repair outcomes for the product.

It lives in the application layer because it reads a product and its reference-data type.
"""

import logging
from urllib.parse import quote_plus

from fastapi import Response
from httpx import HTTPError

from app.api.application.repair_reuse import (
    IFIXIT_SITE_SEARCH_URL,
    IFIXIT_SOURCE,
    IfixitGuideRead,
    IfixitGuidesRead,
    IfixitGuideStatus,
    IfixitUnavailableError,
    OpenRepairOutcomesRead,
    ifixit_queries,
    open_repair_outcomes,
    relevant_guides,
    search_ifixit_guides,
)
from app.api.auth.services.rate_limiter import API_READ_RATE_LIMIT_DEPENDENCY, API_REPAIR_GUIDES_RATE_LIMIT_DEPENDENCY
from app.api.common.audiences import PublicAPIRouter
from app.api.common.routers.dependencies import AsyncSessionDep, ExternalHTTPClientDep
from app.api.data_collection.dependencies import BaseProductDep
from app.api.reference_data.models import ProductType
from app.core.config.core import settings
from app.core.http_headers import NO_STORE

logger = logging.getLogger(__name__)

router = PublicAPIRouter(prefix="/products", tags=["products"])


@router.get(
    "/{product_id}/repair-outcomes",
    summary="Get Open Repair Data outcomes for a base product type",
    dependencies=[API_READ_RATE_LIMIT_DEPENDENCY],
)
async def get_product_repair_outcomes(
    product: BaseProductDep,
    session: AsyncSessionDep,
    response: Response,
) -> OpenRepairOutcomesRead | None:
    """Return outcomes from repair events for the product type, or null if no category matches."""
    response.headers["Cache-Control"] = NO_STORE
    product_type = await session.get(ProductType, product.product_type_id) if product.product_type_id else None
    return open_repair_outcomes(product_type.name if product_type else None)


@router.get(
    "/{product_id}/repair-guides",
    summary="Get iFixit guides for a base product",
    dependencies=[API_REPAIR_GUIDES_RATE_LIMIT_DEPENDENCY],
)
async def get_product_repair_guides(
    product: BaseProductDep,
    session: AsyncSessionDep,
    http_client: ExternalHTTPClientDep,
    response: Response,
) -> IfixitGuidesRead | None:
    """Return the first matches by brand and model, product name, or type.

    A known model or specific name must match the guide's device. The result is null if
    there is no search term. The search link is available even when iFixit is down
    (`unavailable`) or the server has no API key (`link_only`).
    """
    response.headers["Cache-Control"] = NO_STORE
    product_type = await session.get(ProductType, product.product_type_id) if product.product_type_id else None
    type_name = product_type.name if product_type else None
    brand = product.brand
    model = (product.model or "").strip() or None
    name = (product.name or "").strip()
    match_model = model or (name if name and name.casefold() != (type_name or "").casefold() else None)
    queries = ifixit_queries(brand=brand, model=model, name=name, product_type=type_name)
    if not queries:
        return None

    guides: list[IfixitGuideRead] = []
    query = queries[0]
    status: IfixitGuideStatus = "link_only"
    api_key = settings.ifixit_api_key
    if api_key:
        # Do not keep a database connection while waiting on iFixit.
        await session.close()
        status = "available"
        try:
            for candidate in queries:
                found = await search_ifixit_guides(candidate, api_key=api_key, http_client=http_client)
                guides = relevant_guides(found, query=candidate, brand=brand, model=match_model)
                if guides:
                    query = candidate
                    break
        except HTTPError, IfixitUnavailableError:
            logger.warning("iFixit search unavailable, offering the search link only")
            status = "unavailable"
    return IfixitGuidesRead(
        query=query,
        search_url=f"{IFIXIT_SITE_SEARCH_URL}{quote_plus(query)}",
        status=status,
        guides=guides,
        source=IFIXIT_SOURCE,
    )

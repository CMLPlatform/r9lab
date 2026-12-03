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
    IfixitUnavailableError,
    RepairResourcesRead,
    ifixit_queries,
    open_repair_outcomes,
    relevant_guides,
    search_ifixit_guides,
)
from app.api.auth.services.rate_limiter import API_READ_RATE_LIMIT_DEPENDENCY
from app.api.common.audiences import PublicAPIRouter
from app.api.common.routers.dependencies import AsyncSessionDep, ExternalHTTPClientDep
from app.api.data_collection.dependencies import BaseProductDep
from app.api.reference_data.models import ProductType
from app.core.http_headers import NO_STORE

logger = logging.getLogger(__name__)

router = PublicAPIRouter(prefix="/products", tags=["products"])


@router.get(
    "/{product_id}/repair-resources",
    response_model=RepairResourcesRead,
    summary="Get public repair guides and repair outcomes for a base product",
    dependencies=[API_READ_RATE_LIMIT_DEPENDENCY],
)
async def get_product_repair_resources(
    product: BaseProductDep,
    session: AsyncSessionDep,
    http_client: ExternalHTTPClientDep,
    response: Response,
) -> RepairResourcesRead:
    """Return iFixit guides and Open Repair Data outcomes for products like this one.

    Neither is R9lab data: each block names its source and licence. iFixit is searched by
    brand and model, then the product name, then the product type. The first search with
    matching guides wins. For a model or a name more specific than the type, guides
    must match the device. When iFixit cannot be reached, `ifixit.available` is false
    and the search link still works.
    """
    product_type = await session.get(ProductType, product.product_type_id) if product.product_type_id else None
    type_name = product_type.name if product_type else None
    brand = product.brand
    model = (product.model or "").strip() or None
    name = (product.name or "").strip()
    match_model = model or (name if name and name.casefold() != (type_name or "").casefold() else None)
    queries = ifixit_queries(brand=brand, model=model, name=name, product_type=type_name)
    response.headers["Cache-Control"] = NO_STORE
    # Hand the connection back before waiting on iFixit: a held one per queued page view
    # would drain the pool for every other request.
    await session.close()

    ifixit = None
    if queries:
        guides: list[IfixitGuideRead] = []
        query = queries[0]
        available = True
        try:
            for candidate in queries:
                found = await search_ifixit_guides(candidate, http_client=http_client)
                guides = relevant_guides(found, query=candidate, brand=brand, model=match_model)
                if guides:
                    query = candidate
                    break
        except HTTPError, IfixitUnavailableError:
            logger.warning("iFixit search unavailable, offering the search link only")
            available = False
        ifixit = IfixitGuidesRead(
            query=query,
            search_url=f"{IFIXIT_SITE_SEARCH_URL}{quote_plus(query)}",
            available=available,
            guides=guides,
            source=IFIXIT_SOURCE,
        )

    return RepairResourcesRead(ifixit=ifixit, open_repair=open_repair_outcomes(type_name))

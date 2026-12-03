"""The product page's repair panel: public repair guides and repair outcomes for the product.

It lives in the application layer because it reads a product and its reference-data type.
"""

import logging
from urllib.parse import quote_plus

from httpx import HTTPError

from app.api.application.repair_reuse import (
    IFIXIT_SITE_SEARCH_URL,
    IFIXIT_SOURCE,
    IfixitGuideRead,
    IfixitGuidesRead,
    RepairResourcesRead,
    ifixit_queries,
    open_repair_outcomes,
    search_ifixit_guides,
)
from app.api.common.audiences import PublicAPIRouter
from app.api.common.routers.dependencies import AsyncSessionDep, ExternalHTTPClientDep
from app.api.data_collection.dependencies import BaseProductDep
from app.api.reference_data.models import ProductType

logger = logging.getLogger(__name__)

router = PublicAPIRouter(prefix="/products", tags=["products"])


@router.get(
    "/{product_id}/repair-resources",
    response_model=RepairResourcesRead,
    summary="Get public repair guides and repair outcomes for a base product",
)
async def get_product_repair_resources(
    product: BaseProductDep,
    session: AsyncSessionDep,
    http_client: ExternalHTTPClientDep,
) -> RepairResourcesRead:
    """Return iFixit guides and Open Repair Data outcomes for products like this one.

    Neither is R9lab data: each block names its source and licence. iFixit is searched by
    brand and model, then the product name, then the product type, and the first search
    with results wins. When iFixit cannot be reached, `ifixit.available` is false and the
    search link still works.
    """
    product_type = await session.get(ProductType, product.product_type_id) if product.product_type_id else None
    type_name = product_type.name if product_type else None
    queries = ifixit_queries(brand=product.brand, model=product.model, name=product.name, product_type=type_name)

    ifixit = None
    if queries:
        guides: list[IfixitGuideRead] = []
        query = queries[0]
        available = True
        try:
            for candidate in queries:
                guides = await search_ifixit_guides(candidate, http_client=http_client)
                if guides:
                    query = candidate
                    break
        except HTTPError:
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

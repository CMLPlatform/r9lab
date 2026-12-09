"""Query helpers for bounded product tree reads."""

from collections import defaultdict
from dataclasses import dataclass
from typing import TYPE_CHECKING

from sqlalchemy import func, literal, select
from sqlalchemy.orm import load_only, noload, selectinload

from app.api.auth.models import User
from app.api.common.crud.filtering import apply_filter
from app.api.common.crud.loading import apply_loader_profile
from app.api.common.crud.utils import ensure_model_exists
from app.api.common.sa_typing import orm_attr
from app.api.data_collection.exceptions import ComponentTreeTooLargeError, ProductExportTooLargeError
from app.api.data_collection.filters import ProductFilterWithRelationships
from app.api.data_collection.models.product import MaterialProductLink, Product

# Bulk pulls belong to the dataset release; components do not count toward this.
EXPORT_MAX_BASE_PRODUCTS = 100
# Components across all exported trees; keeps one export request bounded in time and memory.
EXPORT_MAX_COMPONENTS = 5_000
# Components in one component tree read (all levels together); deeper data pages through
# /components or comes from the export.
COMPONENT_TREE_MAX_COMPONENTS = 1_000
# Levels of components below a base product, enforced on create and on export.
MAX_COMPONENT_DEPTH = 10

COMPONENTS_RELATIONSHIP = "components"
OWNER_RELATIONSHIP = "owner"
PRODUCT_READ_SUMMARY_RELATIONSHIPS: frozenset[str] = frozenset({OWNER_RELATIONSHIP})
PRODUCT_READ_DETAIL_RELATIONSHIPS: frozenset[str] = frozenset(
    {"owner", "product_type", "videos", "files", "images", "bill_of_materials", COMPONENTS_RELATIONSHIP}
)
# Export walks the tree level by level itself, so it loads no ``components`` per row.
PRODUCT_EXPORT_RELATIONSHIPS: frozenset[str] = PRODUCT_READ_DETAIL_RELATIONSHIPS - {COMPONENTS_RELATIONSHIP}
# The mass checks read the product rows and their bills of materials, nothing else.
PRODUCT_MASS_CHECK_RELATIONSHIPS: frozenset[str] = frozenset({"bill_of_materials"})

if TYPE_CHECKING:
    from collections.abc import Callable, Iterable

    from sqlalchemy import Select
    from sqlalchemy.ext.asyncio import AsyncSession
    from sqlalchemy.orm.strategy_options import _AbstractLoad


@dataclass(slots=True)
class ProductTreeData:
    """Loaded tree roots plus an explicit child adjacency map."""

    roots: list[Product]
    children_by_parent_id: dict[int, list[Product]]


def _owner_columns_only[LoaderT: _AbstractLoad](loader: LoaderT) -> LoaderT:
    """Limit an owner loader to the columns owner attribution and its privacy check read.

    The rest of the user row stays unloaded, the MFA secret (decrypted on every load)
    and the joined OAuth accounts included; reading another column raises.
    """
    return loader.options(
        load_only(orm_attr(User.id), orm_attr(User.username), orm_attr(User.preferences), raiseload=True),
        noload(orm_attr(User.oauth_accounts)),
    )


def apply_product_read_loaders(
    statement: Select[tuple[Product]],
    relationships: frozenset[str] = PRODUCT_READ_SUMMARY_RELATIONSHIPS,
) -> Select[tuple[Product]]:
    """Apply a product loader profile, loading only the owner columns that reads render."""
    statement = apply_loader_profile(statement, Product, relationships - {OWNER_RELATIONSHIP})
    if OWNER_RELATIONSHIP in relationships:
        statement = statement.options(_owner_columns_only(selectinload(orm_attr(Product.owner))))
    return statement


def apply_product_detail_loaders(
    statement: Select[tuple[Product]],
    relationships: frozenset[str] = PRODUCT_READ_DETAIL_RELATIONSHIPS,
) -> Select[tuple[Product]]:
    """Apply relationship loaders required by product detail responses.

    ``Product``'s components, parent and images are all eagerly loaded at class
    level, so this looks like it should walk a whole subtree; it does not. The
    ``raiseload("*")`` that ``apply_loader_profile`` puts on the statement
    propagates to sub-loaders, which stops the loaded components from firing
    their own defaults. Measured on a five-deep tree: eight queries, and a
    component's own components come back unloaded. See
    ``test_product_detail_load_stops_below_the_first_component_level``.
    """
    statement = apply_product_read_loaders(statement, relationships)
    if COMPONENTS_RELATIONSHIP in relationships:
        statement = statement.options(
            _owner_columns_only(selectinload(orm_attr(Product.components)).selectinload(orm_attr(Product.owner)))
        )
    return statement.options(
        selectinload(orm_attr(Product.bill_of_materials)).selectinload(orm_attr(MaterialProductLink.material)),
    )


async def require_product_detail(db: AsyncSession, product_id: int) -> Product:
    """Load one product or component with the relationships needed for a detail read.

    The single entry point for detail reads so base-product and component routes
    load the same nested relationships (e.g. each flat component's ``owner``).
    """
    statement = apply_product_detail_loaders(select(Product).where(Product.id == product_id))
    product = (await db.execute(statement)).scalars().unique().one_or_none()
    return ensure_model_exists(product, Product, product_id)


async def _load_levels(
    db: AsyncSession,
    parent_ids: list[int],
    child_statement: Callable[[list[int]], Select[tuple[Product]]],
    *,
    levels: int,
    max_nodes: int | None = None,
) -> tuple[dict[int, list[Product]], list[int]]:
    """Load up to ``levels`` levels of components below ``parent_ids``, one query per level.

    Returns the children keyed by parent id and the ids on the last level loaded, which is
    empty when the walk reached the bottom of the tree. With ``max_nodes``, each level
    query is limited to one row past what is left, and going past it raises
    ``ProductExportTooLargeError`` before the rest of the tree is loaded.
    """
    children_by_parent_id: defaultdict[int, list[Product]] = defaultdict(list)
    frontier = parent_ids
    loaded = 0
    for _ in range(levels):
        if not frontier:
            break
        statement = child_statement(frontier)
        if max_nodes is not None:
            statement = statement.limit(max_nodes - loaded + 1)
        children = list((await db.execute(statement)).scalars().unique().all())
        loaded += len(children)
        if max_nodes is not None and loaded > max_nodes:
            raise ProductExportTooLargeError(MAX_COMPONENT_DEPTH, max_nodes)
        for child in children:
            if child.parent_id is not None:
                children_by_parent_id[child.parent_id].append(child)
        frontier = [child.id for child in children if child.id is not None]
    return children_by_parent_id, frontier


async def load_component_subtree(
    db: AsyncSession,
    *,
    parent_id: int,
    recursion_depth: int = 1,
    product_filter: ProductFilterWithRelationships | None = None,
    max_nodes: int,
) -> ProductTreeData:
    """Load a bounded component subtree for the given parent.

    Callers are expected to have already verified ``parent_id`` exists
    (e.g. via the summary loader on the read route). Raises
    ``ComponentTreeTooLargeError`` once more than ``max_nodes`` components load,
    counting every level, before the rest of the tree is fetched. ``product_filter``
    selects only the direct components; each one comes back with all its descendants.
    """
    # Components render as ComponentRead, which needs only the owner: the summary profile
    # keeps the class-level eager loads (components, images, bill of materials) from firing.
    root_statement = apply_product_read_loaders(select(Product).where(Product.parent_id == parent_id))
    root_statement = apply_filter(root_statement, product_filter).limit(max_nodes + 1)

    roots = list((await db.execute(root_statement)).scalars().unique().all())
    if len(roots) > max_nodes:
        raise ComponentTreeTooLargeError(max_nodes)
    try:
        children_by_parent_id, _ = await _load_levels(
            db,
            [product.id for product in roots if product.id is not None],
            lambda frontier: apply_product_read_loaders(select(Product).where(Product.parent_id.in_(frontier))),
            levels=max(recursion_depth - 1, 0),
            max_nodes=max_nodes - len(roots),
        )
    except ProductExportTooLargeError:
        raise ComponentTreeTooLargeError(max_nodes) from None
    return ProductTreeData(roots=roots, children_by_parent_id=children_by_parent_id)


async def load_all_descendants(
    db: AsyncSession,
    root_ids: Iterable[int],
    *,
    max_components: int | None = None,
    relationships: frozenset[str] = PRODUCT_EXPORT_RELATIONSHIPS,
) -> dict[int, list[Product]]:
    """Load every component below ``root_ids`` with ``relationships`` (default: the export's), keyed by parent id.

    One query batch per tree level, however many roots or components there are. Raises
    ``ProductExportTooLargeError`` past ``MAX_COMPONENT_DEPTH`` levels or ``max_components``
    components (default ``EXPORT_MAX_COMPONENTS``), checked as each level loads.
    """
    if max_components is None:
        max_components = EXPORT_MAX_COMPONENTS
    # One level past the limit: anything found there means the tree is too deep.
    children_by_parent_id, too_deep = await _load_levels(
        db,
        list(root_ids),
        lambda frontier: apply_product_detail_loaders(
            select(Product).where(Product.parent_id.in_(frontier)).order_by(Product.id),
            relationships,
        ),
        levels=MAX_COMPONENT_DEPTH + 1,
        max_nodes=max_components,
    )
    if too_deep:
        raise ProductExportTooLargeError(MAX_COMPONENT_DEPTH, max_components)
    return children_by_parent_id


async def component_depth(db: AsyncSession, product_id: int) -> int:
    """Return how many levels below its base product ``product_id`` sits (a base product is 0).

    One recursive query up the ``parent_id`` chain, cut off one step past ``MAX_COMPONENT_DEPTH``.
    """
    ancestors = (
        select(Product.parent_id, literal(0).label("depth"))
        .where(Product.id == product_id)
        .cte("product_ancestors", recursive=True)
    )
    ancestors = ancestors.union_all(
        select(Product.parent_id, ancestors.c.depth + 1).where(
            Product.id == ancestors.c.parent_id, ancestors.c.depth <= MAX_COMPONENT_DEPTH
        )
    )
    return (await db.execute(select(func.max(ancestors.c.depth)))).scalar_one()

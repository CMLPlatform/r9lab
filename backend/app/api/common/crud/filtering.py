"""Filtering integration boundary for CRUD queries."""

from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING, Annotated, Any, ClassVar, Self, cast

from fastapi import Depends, Query
from fastapi_filters import FilterField, FilterOperator, FilterSet, SortingValues, create_sorting
from fastapi_filters.ext.sqlalchemy import apply_filters as apply_fastapi_filters
from fastapi_filters.ext.sqlalchemy import apply_sorting
from fastapi_filters.schemas import csv_separator_config
from pydantic import TypeAdapter
from sqlalchemy import ColumnElement, Select, or_
from sqlalchemy.orm.attributes import InstrumentedAttribute

from app.api.common.search_utils import apply_ts_rank_ordering, build_contains_clause, build_text_search_clause
from app.api.common.validation import FILTER_CSV_SEPARATOR, BoundedQueryText, BoundedQueryTextList

if TYPE_CHECKING:
    from collections.abc import Awaitable, Sequence

    from fastapi_filters.types import AbstractFilterOperator

    from app.api.common.models.base import Base
    from app.api.common.search_utils import SearchIdentity

SUB_RESOURCE_LIMIT: int = 200

# Set at import so every request context inherits the separator before any query param is parsed.
csv_separator_config.set(FILTER_CSV_SEPARATOR)

_QUERY_TEXT_ADAPTER = TypeAdapter(BoundedQueryText)


def filter_field(operators: Sequence[AbstractFilterOperator]) -> FilterField[Any]:
    """FilterField defaulting its operator to the first listed.

    fastapi-filters requires ``default_op`` to be a member of ``operators``; without this
    a text field limited to ``ilike`` would fall back to ``eq`` and raise at import time.
    """
    return FilterField(operators=list(operators), default_op=operators[0])


@dataclass(frozen=True)
class RelationshipFilterJoin:
    """Explicit join metadata for a relationship-backed public filter field."""

    field: str
    joins: tuple[InstrumentedAttribute[Any], ...]
    column: ColumnElement[Any] | InstrumentedAttribute[Any]
    isouter: bool = False


SearchColumns = tuple[ColumnElement[Any] | InstrumentedAttribute[Any], ...]


class BaseFilterSet(FilterSet):
    """Base FilterSet with R9lab-specific search, sorting, and join metadata."""

    filter_model: ClassVar[type[Any]]
    relationship_joins: ClassVar[tuple[RelationshipFilterJoin, ...]] = ()
    sortable_fields: ClassVar[tuple[str, ...]] = ()
    search_columns: ClassVar[SearchColumns] = ()
    # Filter fields with no column behind them: field name -> WHERE clause for the parsed
    # value. Declare such a field with only ``eq``: fastapi-filters creates no parameter for
    # undeclared operators, so they are ignored, and a second declared operator would reach
    # the column lookup and fail there.
    condition_fields: ClassVar[Mapping[str, Callable[[Any], ColumnElement[bool]]]] = {}

    _search: str | None = None
    _sorting: SortingValues | None = None

    @classmethod
    def __filter_field_adapt_type__(
        cls, field: FilterField[Any], tp: type[Any], op: AbstractFilterOperator
    ) -> object | None:
        """Apply shared query bounds to generated FastAPI filter parameters."""
        if tp is str:
            if op in {FilterOperator.in_, FilterOperator.not_in}:
                return BoundedQueryTextList
            return BoundedQueryText
        return None

    @property
    def search(self) -> str | None:
        """Normalized free-text search term, separate from structured FilterSet fields."""
        return self._search

    @property
    def sorting(self) -> SortingValues:
        """Parsed sorting values."""
        return self._sorting or []

    def with_search(self, search: str | None) -> Self:
        """Attach normalized free-text search to this filter set."""
        self._search = _QUERY_TEXT_ADAPTER.validate_python(search)
        return self

    def with_sorting(self, sorting: SortingValues | None) -> Self:
        """Attach parsed sorting values from fastapi-filters."""
        self._sorting = sorting or []
        return self

    @classmethod
    def search_vector_column(cls) -> ColumnElement[Any]:
        """Return the tsvector column for this filter, when search is supported."""
        msg = f"{cls.__name__} must implement search_vector_column()"
        raise NotImplementedError(msg)

    @classmethod
    def trigram_columns(cls) -> list[Any]:
        """Return text columns used for trigram fallback search."""
        return []

    def build_search_clause(self) -> ColumnElement[bool] | None:
        """Build the free-text search clause for this filter."""
        if not self.search:
            return None
        if self.search_columns:
            return build_contains_clause(self.search, *self.search_columns)
        return build_text_search_clause(
            self.search,
            self.search_vector_column(),
            *self.trigram_columns(),
        )

    def search_identity(self) -> SearchIdentity | None:
        """Return a model-specific identity match, if available."""
        return None

    def should_apply_rank_ordering(self) -> bool:
        """Return whether active search should add ts_rank ordering."""
        return bool(self.search and not self.search_columns and not self.sorting)


def _relationship_join_lookup(model_filter: BaseFilterSet) -> dict[str, RelationshipFilterJoin]:
    return {join.field: join for join in model_filter.relationship_joins}


def _relationship_columns(
    model_filter: BaseFilterSet,
) -> dict[str | FilterField[Any], ColumnElement[Any] | InstrumentedAttribute[Any]]:
    return {join.field: join.column for join in model_filter.relationship_joins}


def _apply_relationship_joins[MT: Base](statement: Select[tuple[MT]], model_filter: BaseFilterSet) -> Select[tuple[MT]]:
    filter_fields = set(model_filter.filter_values)
    sorting_fields = {field for field, _direction, _nulls in model_filter.sorting}
    join_lookup = _relationship_join_lookup(model_filter)

    # Several fields may share one relationship. A sort-only field needs an outer join
    # so rows with no related row still sort; a filtered field keeps an inner join, and
    # filter wins when a field is both.
    join_order: list[InstrumentedAttribute[Any]] = []
    join_isouter: dict[InstrumentedAttribute[Any], bool] = {}
    for field in filter_fields | sorting_fields:
        join = join_lookup.get(field)
        if join is None:
            continue
        effective_isouter = join.isouter or field not in filter_fields
        for relationship in join.joins:
            if relationship not in join_isouter:
                join_isouter[relationship] = effective_isouter
                join_order.append(relationship)
            elif not effective_isouter:
                join_isouter[relationship] = False

    for relationship in join_order:
        statement = statement.join(relationship, isouter=join_isouter[relationship])
    return statement


def apply_filter[MT: Base](
    statement: Select[tuple[MT]],
    model_filter: BaseFilterSet | None,
) -> Select[tuple[MT]]:
    """Apply R9lab FilterSet filtering, explicit relationship joins, search, and sorting."""
    if model_filter is None:
        return statement

    def condition_field_clause(
        _stmt: object, _ns: object, field: str, op: object, value: object
    ) -> ColumnElement[bool]:
        build = model_filter.condition_fields.get(field)
        if build is None or op is not FilterOperator.eq:
            # Non-condition fields fall back to the column lookup; see condition_fields.
            raise NotImplementedError
        return build(value)

    statement = _apply_relationship_joins(statement, model_filter)

    statement = apply_fastapi_filters(
        statement,
        model_filter,
        additional=_relationship_columns(model_filter),
        # NOTE: the hook returns a WHERE clause; fastapi-filters types it as returning the statement.
        apply_filter=cast("Any", condition_field_clause),
    )

    search_clause = model_filter.build_search_clause()
    identity = None if model_filter.search_columns else model_filter.search_identity()
    if search_clause is not None:
        statement = statement.where(or_(search_clause, identity.matches) if identity is not None else search_clause)

    if model_filter.search and model_filter.should_apply_rank_ordering():
        statement = apply_ts_rank_ordering(
            statement, model_filter.search_vector_column(), model_filter.search, identity=identity
        )

    if model_filter.sorting:
        relationship_columns = _relationship_columns(model_filter)
        # SELECT DISTINCT (applied by paginate_select to joined queries) requires every
        # ORDER BY expression in the select list, else 42P10. Same as apply_ts_rank_ordering.
        sorted_relationship_columns = [
            column
            for field, _direction, _nulls in model_filter.sorting
            if (column := relationship_columns.get(field)) is not None
        ]
        if sorted_relationship_columns:
            statement = statement.add_columns(*sorted_relationship_columns)
        statement = apply_sorting(statement, model_filter.sorting, additional=relationship_columns)
    return statement


def create_filter_dependency(
    filter_cls: type[BaseFilterSet],
) -> Callable[..., Awaitable[BaseFilterSet]]:
    """Create a FastAPI dependency returning a configured R9lab filter set."""
    if not filter_cls.sortable_fields:

        async def dependency_without_sorting(
            filters: BaseFilterSet = Depends(filter_cls),
            search: Annotated[BoundedQueryText, Query()] = None,
        ) -> BaseFilterSet:
            return filters.with_search(search).with_sorting([])

        return dependency_without_sorting

    sorting_dependency = create_sorting(*filter_cls.sortable_fields, alias="order_by")

    async def dependency(
        filters: BaseFilterSet = Depends(filter_cls),
        search: Annotated[BoundedQueryText, Query()] = None,
        sorting: SortingValues = Depends(sorting_dependency),
    ) -> BaseFilterSet:
        return filters.with_search(search).with_sorting(sorting)

    return dependency

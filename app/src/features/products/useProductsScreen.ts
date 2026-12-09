import { useQuery } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useMemo, useState } from 'react';
import { useDebounce } from 'use-debounce';
import { useDialog } from '@/components/base/dialogContext';
import { useAuth } from '@/context/auth';
import { productTypeLabelMap } from '@/services/api/productTypes';
import { createProductAction, useProductsActions } from './actions';
import {
  brandsSearchQueryOptions,
  productsListQuery,
  productTypeLabelsQueryOptions,
  productTypesSearchQueryOptions,
} from './queries';
import {
  normalizeProductsParams,
  type ProductsSearchParams,
  type RouterSetParams,
  useProductsInfiniteListQuery,
  useProductsParamsSync,
} from './screenData';
import { useProductsFilterUiState, useProductsHeaderState, useSlowLoading } from './state';
import { useProductsWelcomeCard } from './useProductsWelcomeCard';

export type { ProductFilter } from './screenData';

// biome-ignore lint/complexity/noExcessiveLinesPerFunction: products-screen orchestration is intentionally exposed through one screen hook.
export function useProductsScreen() {
  const dialog = useDialog();
  const router = useRouter();
  const { user: currentUser, refetch: refetchUser } = useAuth();
  const params = useLocalSearchParams<ProductsSearchParams>();
  const {
    filterMode,
    searchQueryURL,
    sortBy,
    activeDatePreset,
    activeBrands,
    activeProductTypes,
    hasComponents,
    complete,
  } = useMemo(() => normalizeProductsParams(params), [params]);
  const createdAfter = useMemo(() => {
    if (!activeDatePreset) return undefined;
    const d = new Date();
    d.setUTCHours(0, 0, 0, 0);
    d.setUTCDate(d.getUTCDate() - activeDatePreset);
    return d;
  }, [activeDatePreset]);
  const [searchQuery, setSearchQuery] = useState(searchQueryURL);
  const [debouncedSearchQuery] = useDebounce(searchQuery, 500);
  // Re-sync the buffer when `q` changes from outside (browser back/forward),
  // not when the URL caught up to our own debounced write.
  const [lastSearchQueryURL, setLastSearchQueryURL] = useState(searchQueryURL);
  if (searchQueryURL !== lastSearchQueryURL) {
    setLastSearchQueryURL(searchQueryURL);
    if (searchQueryURL !== debouncedSearchQuery) {
      setSearchQuery(searchQueryURL);
    }
  }
  const isAuthenticated = !!currentUser;
  const activeFilterCount =
    (isAuthenticated && filterMode === 'mine' ? 1 : 0) +
    (activeDatePreset !== null ? 1 : 0) +
    (activeBrands.length > 0 ? 1 : 0) +
    (activeProductTypes.length > 0 ? 1 : 0) +
    (hasComponents ? 1 : 0) +
    (complete ? 1 : 0);
  // A sort-only link still opens the row so the chosen order is visible.
  const filterUi = useProductsFilterUiState(activeFilterCount > 0 || Boolean(params.sort));
  const header = useProductsHeaderState();
  const newProduct = useCallback(
    () => createProductAction({ dialog, router, currentUser }),
    [dialog, router, currentUser],
  );
  const updateParams = useCallback(
    (newParams: RouterSetParams) => router.setParams(newParams),
    [router],
  );

  useProductsParamsSync({
    currentUser,
    debouncedSearchQuery,
    filterMode,
    searchQuery,
    searchQueryURL,
    updateParams,
  });

  const {
    data: brandResults,
    isLoading: brandsLoading,
    isError: brandsFailed,
    refetch: refetchBrands,
  } = useQuery(brandsSearchQueryOptions(filterUi.brandSearch));
  const {
    data: typeOptions,
    isLoading: typesLoading,
    isError: typesFailed,
    refetch: refetchTypes,
  } = useQuery(productTypesSearchQueryOptions(filterUi.typeSearch));
  // Selections are stored by `name`; only the label shown differs. Selected
  // names are resolved separately because they arrive from the URL.
  const { data: selectedTypeOptions } = useQuery(productTypeLabelsQueryOptions(activeProductTypes));
  const typeResults = useMemo(() => (typeOptions ?? []).map((type) => type.name), [typeOptions]);
  const typeLabels = useMemo(
    () => productTypeLabelMap([...(selectedTypeOptions ?? []), ...(typeOptions ?? [])]),
    [typeOptions, selectedTypeOptions],
  );
  const filterSummary = [
    ...activeProductTypes.map((name) => typeLabels[name] ?? name),
    ...activeBrands,
    createdAfter && `Last ${activeDatePreset}d`,
    isAuthenticated && filterMode === 'mine' && 'Mine',
    hasComponents && 'Has components',
    complete && 'Complete records',
  ]
    .filter(Boolean)
    .join(' · ');
  const {
    products,
    total,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
    isFetching,
    isLoading,
    error,
    refetch,
  } = useProductsInfiniteListQuery({
    filterMode,
    searchQueryURL,
    sortBy,
    activeBrands,
    createdAfter,
    activeProductTypes,
    hasComponents,
    complete,
  });
  // Same filters the list sends, for "Export results".
  const exportQuery = useMemo(
    () =>
      productsListQuery(filterMode, searchQueryURL, sortBy, {
        brands: activeBrands,
        createdAfter,
        productTypeNames: activeProductTypes,
        hasComponents,
        complete,
      }),
    [
      filterMode,
      searchQueryURL,
      sortBy,
      activeBrands,
      createdAfter,
      activeProductTypes,
      hasComponents,
      complete,
    ],
  );
  const slowLoading = useSlowLoading(isLoading);
  const { showInfoCard, dismissInfoCard } = useProductsWelcomeCard({
    isAuthenticated,
    currentUser,
    refetchUser,
  });
  const actions = useProductsActions({
    filterMode,
    hasComponents,
    complete,
    // Mine and All have different defaults. Clearing Mine keeps its current order.
    sortOnFilterClear:
      isAuthenticated && filterMode === 'mine' && !params.sort ? sortBy.join(',') : undefined,
    router,
    updateParams,
  });

  return {
    screen: {
      params,
      filterMode,
      activeDatePreset,
      activeBrands,
      activeProductTypes,
      hasComponents,
      complete,
      isAuthenticated,
      currentUser,
      headerBottom: header.headerBottom,
      fabExtended: header.fabExtended,
      // Verified users get no card; the FAB says it all.
      showWelcomeCard: Boolean(showInfoCard) && !currentUser?.isVerified,
      slowLoading,
    },
    search: {
      query: searchQuery,
      queryFromUrl: searchQueryURL,
      debouncedQuery: debouncedSearchQuery,
      sortBy,
      sortMenuVisible: filterUi.sortMenuVisible,
      setQuery: setSearchQuery,
      setSortMenuVisible: filterUi.setSortMenuVisible,
      clearQuery: actions.clearQuery,
      applySort: actions.applySort,
    },
    filters: {
      expanded: filterUi.expanded,
      activeCount: activeFilterCount,
      summary: filterSummary,
      clearFilters: actions.clearFilters,
      toggleExpanded: filterUi.toggleExpanded,
      brandResults,
      brandsLoading,
      retryBrands: brandsFailed ? () => void refetchBrands() : undefined,
      typeResults,
      typeLabels,
      typesLoading,
      retryTypes: typesFailed ? () => void refetchTypes() : undefined,
      dateMenuVisible: filterUi.dateMenuVisible,
      brandModalVisible: filterUi.brandModalVisible,
      typeModalVisible: filterUi.typeModalVisible,
      brandSearch: filterUi.brandSearch,
      typeSearch: filterUi.typeSearch,
      setDateMenuVisible: filterUi.setDateMenuVisible,
      setBrandModalVisible: filterUi.setBrandModalVisible,
      setTypeModalVisible: filterUi.setTypeModalVisible,
      setBrandSearch: filterUi.setBrandSearch,
      setTypeSearch: filterUi.setTypeSearch,
      toggleMine: actions.toggleMine,
      clearMine: actions.clearMine,
      toggleHasComponents: actions.toggleHasComponents,
      toggleComplete: actions.toggleComplete,
      applyDatePreset: actions.applyDatePreset,
      applyBrandSelection: actions.applyBrandSelection,
      clearBrands: actions.clearBrands,
      applyTypeSelection: actions.applyTypeSelection,
      clearTypes: actions.clearTypes,
    },
    list: {
      products,
      total,
      hasNextPage,
      isFetchingNextPage,
      fetchNextPage,
      isFetching,
      isLoading,
      error,
      refetch,
      exportQuery,
      onScroll: header.onScroll,
      setHeaderBottom: header.setHeaderBottom,
    },
    actions: {
      dismissWelcomeCard: dismissInfoCard,
      createProduct: newProduct,
      goToLogin: actions.goToLogin,
      goToProfile: actions.goToProfile,
      updateParams: actions.updateParams,
    },
  };
}

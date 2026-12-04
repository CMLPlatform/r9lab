import Head from 'expo-router/head';
import { useCallback, useRef } from 'react';
import {
  AccessibilityInfo,
  type LayoutChangeEvent,
  Platform,
  type TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { AppButton } from '@/components/base/AppButton';
import { AppText } from '@/components/base/AppText';
import { PageContainer } from '@/components/base/PageContainer';
import { ScreenTitle } from '@/components/base/ScreenTitle';
import { ExportMenu } from '@/components/product/ExportMenu';
import {
  ProductsErrorBanner,
  ProductsFab,
} from '@/components/product/products-screen/FeedbackControls';
import { ProductsFilterBar } from '@/components/product/products-screen/FilterBar';
import {
  ProductsHeaderFade,
  ProductsListContent,
} from '@/components/product/products-screen/ListContent';
import { ProductsSearchToolbar } from '@/components/product/products-screen/Toolbar';
import { ProductsWelcomeCard } from '@/components/product/products-screen/WelcomeCard';
import { useEffectiveColorScheme } from '@/context/themeMode';
import { productGridColumns } from '@/features/products/productGridColumns';
import { PRODUCT_SORT_OPTIONS } from '@/features/products/queries';
import { useProductsListShortcuts } from '@/features/products/useProductsListShortcuts';
import { useProductsScreen } from '@/features/products/useProductsScreen';
import { getAppTheme } from '@/theme/themes';

const SORT_OPTIONS = PRODUCT_SORT_OPTIONS;

// biome-ignore lint/complexity/noExcessiveLinesPerFunction: the filter bar's props are one flat list by design; grouping them to save lines would only add a pass-through.
export default function Products() {
  const colorScheme = useEffectiveColorScheme();
  const bgOverlay = getAppTheme(colorScheme).colors.background;
  const { width } = useWindowDimensions();
  const numColumns = productGridColumns(width);

  const { screen, search, filters, list, actions } = useProductsScreen();
  const searchRef = useRef<TextInput>(null);
  const filtersRef = useRef<View>(null);
  useProductsListShortcuts({
    searchRef,
    onNewProduct: actions.createProduct,
    onToggleFilters: filters.toggleExpanded,
  });
  const handleGoToLogin = async () => {
    await actions.dismissWelcomeCard();
    actions.goToLogin();
  };
  const handleGoToProfile = async () => {
    await actions.dismissWelcomeCard();
    actions.goToProfile();
  };
  const handleLayout = useCallback(
    (event: LayoutChangeEvent) =>
      list.setHeaderBottom(event.nativeEvent.layout.y + event.nativeEvent.layout.height),
    [list],
  );
  const handleRetry = useCallback(() => list.refetch(), [list]);
  const clearFilters = filters.clearFilters;
  const handleClearFilters = useCallback(() => {
    // The clear button disappears after the URL updates.
    const toggle = filtersRef.current;
    if (toggle) {
      if (Platform.OS === 'web') toggle.focus();
      else AccessibilityInfo.sendAccessibilityEvent(toggle, 'focus');
    }
    clearFilters();
  }, [clearFilters]);
  const creationState = !screen.currentUser
    ? 'guest'
    : screen.currentUser.isVerified
      ? 'verified'
      : 'unverified';

  return (
    <>
      <Head>
        <title>Products · R9lab</title>
        <meta
          name="description"
          content="Browse products documented for circular-economy research, with their parts, materials and photos."
        />
      </Head>
      <PageContainer phoneFullBleed>
        <ScreenTitle>Products</ScreenTitle>
        <View className="p-3" style={{ gap: 10 }} onLayout={handleLayout}>
          <ProductsWelcomeCard
            visible={screen.showWelcomeCard}
            isAuthenticated={screen.isAuthenticated}
            onDismiss={actions.dismissWelcomeCard}
            onSignIn={handleGoToLogin}
            onGoToProfile={handleGoToProfile}
          />

          <ProductsSearchToolbar
            searchRef={searchRef}
            filtersRef={filtersRef}
            searchQuery={search.query}
            debouncedSearchQuery={search.debouncedQuery}
            isFetching={list.isFetching}
            filtersExpanded={filters.expanded}
            activeFilterCount={filters.activeCount}
            filterSummary={filters.summary}
            onSearchChange={search.setQuery}
            onClearSearch={search.clearQuery}
            onClearFilters={handleClearFilters}
            onToggleFilters={filters.toggleExpanded}
          />

          {filters.expanded ? (
            <ProductsFilterBar
              isAuthenticated={screen.isAuthenticated}
              filterMode={screen.filterMode}
              searchQueryURL={search.queryFromUrl}
              sortBy={search.sortBy}
              sortOptions={SORT_OPTIONS}
              sortMenuVisible={search.sortMenuVisible}
              onSortChange={search.applySort}
              onSetSortMenuVisible={search.setSortMenuVisible}
              activeDatePreset={screen.activeDatePreset}
              activeBrands={screen.activeBrands}
              activeProductTypes={screen.activeProductTypes}
              hasComponents={screen.hasComponents}
              complete={screen.complete}
              dateMenuVisible={filters.dateMenuVisible}
              brandModalVisible={filters.brandModalVisible}
              typeModalVisible={filters.typeModalVisible}
              brandResults={filters.brandResults}
              brandsLoading={filters.brandsLoading}
              typeResults={filters.typeResults}
              typeLabels={filters.typeLabels}
              typesLoading={filters.typesLoading}
              brandSearch={filters.brandSearch}
              typeSearch={filters.typeSearch}
              onToggleMine={filters.toggleMine}
              onClearMine={filters.clearMine}
              onToggleHasComponents={filters.toggleHasComponents}
              onToggleComplete={filters.toggleComplete}
              onSetDateMenuVisible={filters.setDateMenuVisible}
              onDateChange={filters.applyDatePreset}
              onSetBrandModalVisible={filters.setBrandModalVisible}
              onBrandSelectionChange={filters.applyBrandSelection}
              onSetBrandSearch={filters.setBrandSearch}
              onClearBrands={filters.clearBrands}
              onSetTypeModalVisible={filters.setTypeModalVisible}
              onTypeSelectionChange={filters.applyTypeSelection}
              onSetTypeSearch={filters.setTypeSearch}
              onClearTypes={filters.clearTypes}
            />
          ) : null}

          {filters.expanded && (list.total > 0 || filters.summary) ? (
            <View className="gap-1">
              <View className="flex-row flex-wrap items-center gap-2">
                {list.total > 0 ? (
                  <ExportMenu label="Export results" query={list.exportQuery} />
                ) : null}
                {filters.summary ? (
                  <AppButton variant="ghost" onPress={handleClearFilters}>
                    Clear filters
                  </AppButton>
                ) : null}
              </View>
              {list.total > 0 ? (
                <AppText variant="caption" className="text-muted-foreground">
                  Includes matching products and their components, not just this page.
                </AppText>
              ) : null}
            </View>
          ) : null}

          <ProductsErrorBanner error={list.error} onRetry={handleRetry} />
        </View>

        <View style={{ flex: 1 }}>
          <ProductsListContent
            numColumns={numColumns}
            products={list.products}
            filterMode={screen.filterMode}
            isLoading={list.isLoading}
            isFetchingNextPage={list.isFetchingNextPage}
            slowLoading={screen.slowLoading}
            total={list.total}
            hasNextPage={list.hasNextPage}
            searchQuery={search.query}
            isFiltered={
              screen.activeDatePreset !== null ||
              screen.activeBrands.length > 0 ||
              screen.activeProductTypes.length > 0 ||
              screen.hasComponents ||
              screen.complete
            }
            isAuthenticated={screen.isAuthenticated}
            hasError={Boolean(list.error)}
            onScroll={list.onScroll}
            onRefresh={handleRetry}
            onFetchNextPage={list.fetchNextPage}
          />
        </View>
      </PageContainer>

      <ProductsHeaderFade
        headerBottom={screen.headerBottom}
        overlayColor={bgOverlay}
        // The FAB collapses exactly when the list leaves the top.
        scrolled={!screen.fabExtended}
      />

      <ProductsFab
        extended={screen.fabExtended}
        creationState={creationState}
        onPress={actions.createProduct}
      />
    </>
  );
}

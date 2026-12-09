import type { RefObject } from 'react';
import { useCallback } from 'react';
import { type TextInput, View } from 'react-native';
import { AppButton } from '@/components/base/AppButton';
import { AppText } from '@/components/base/AppText';
import { VARIANT_FOREGROUND_COLOR } from '@/components/base/appButtonVariants';
import { Icon } from '@/components/base/Icon';
import { Searchbar } from '@/components/base/Searchbar';
import { useAppTheme } from '@/theme/appThemeContext';

type ProductsSearchToolbarProps = {
  searchRef?: RefObject<TextInput | null>;
  filtersRef?: RefObject<View | null>;
  searchQuery: string;
  debouncedSearchQuery: string;
  isFetching: boolean;
  filtersExpanded: boolean;
  activeFilterCount: number;
  filterSummary: string;
  onSearchChange: (value: string) => void;
  onClearSearch: () => void;
  onClearFilters: () => void;
  onToggleFilters: () => void;
};

/** Search plus one disclosure that opens the sort/filter chip row. */
export function ProductsSearchToolbar({
  searchRef,
  filtersRef,
  searchQuery,
  debouncedSearchQuery,
  isFetching,
  filtersExpanded,
  activeFilterCount,
  filterSummary,
  onSearchChange,
  onClearSearch,
  onClearFilters,
  onToggleFilters,
}: ProductsSearchToolbarProps) {
  const { colors } = useAppTheme();
  const filterVariant = activeFilterCount > 0 ? 'tonal' : 'ghost';
  const filterForeground = VARIANT_FOREGROUND_COLOR[filterVariant](colors);
  const handleSearchChange = useCallback(
    (text: string) => {
      onSearchChange(text);
      if (!text) {
        onClearSearch();
      }
    },
    [onSearchChange, onClearSearch],
  );

  return (
    <>
      <View className="flex-row items-center gap-1">
        <Searchbar
          ref={searchRef}
          placeholder="Search products"
          accessibilityLabel="Search products"
          onChangeText={handleSearchChange}
          value={searchQuery}
          loading={isFetching && !!debouncedSearchQuery}
          style={{ flex: 1 }}
        />
        <AppButton
          ref={filtersRef}
          variant={filterVariant}
          className="px-3"
          onPress={onToggleFilters}
          accessibilityLabel={
            activeFilterCount > 0 ? `Filters, ${activeFilterCount} active` : 'Filters'
          }
          // aria-* rather than accessibilityState: RN maps it to the native state,
          // and react-native-web only paints aria-expanded from this spelling.
          aria-expanded={filtersExpanded}
        >
          <Icon name="sliders-horizontal" size="sm" color={filterForeground} />
          Filters
        </AppButton>
      </View>
      {!filtersExpanded && filterSummary ? (
        <View className="flex-row items-center gap-2">
          <AppText variant="caption" className="min-w-0 flex-1 wrap-anywhere text-muted-foreground">
            Filtered by {filterSummary}
          </AppText>
          <AppButton variant="ghost" onPress={onClearFilters}>
            Clear filters
          </AppButton>
        </View>
      ) : null}
    </>
  );
}

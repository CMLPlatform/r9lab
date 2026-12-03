import type { RefObject } from 'react';
import { useCallback, useRef } from 'react';
import { AccessibilityInfo, Platform, type TextInput, View } from 'react-native';
import { AppButton } from '@/components/base/AppButton';
import { AppText } from '@/components/base/AppText';
import { VARIANT_FOREGROUND_COLOR } from '@/components/base/appButtonVariants';
import { Icon } from '@/components/base/Icon';
import { Searchbar } from '@/components/base/Searchbar';
import { useAppTheme } from '@/theme/appThemeContext';

type ProductsSearchToolbarProps = {
  searchRef?: RefObject<TextInput | null>;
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
  const toggleRef = useRef<View>(null);
  const clearFilters = useCallback(() => {
    // The clear button disappears after the URL updates.
    const toggle = toggleRef.current;
    if (toggle) {
      if (Platform.OS === 'web') toggle.focus();
      else AccessibilityInfo.sendAccessibilityEvent(toggle, 'focus');
    }
    onClearFilters();
  }, [onClearFilters]);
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
          ref={toggleRef}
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
          <AppText variant="caption" className="flex-1 text-muted-foreground">
            Filtered by {filterSummary}
          </AppText>
          <AppButton variant="ghost" onPress={clearFilters}>
            Clear filters
          </AppButton>
        </View>
      ) : null}
    </>
  );
}

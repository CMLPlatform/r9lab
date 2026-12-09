import { type ComponentProps, useCallback, useRef } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { AppText } from '@/components/base/AppText';
import FilterSelectionModal from '@/components/base/FilterSelectionModal';
import { Icon, type IconName } from '@/components/base/Icon';
import { Menu } from '@/components/base/Menu';
import { PRESS_TINT } from '@/components/base/pressFeedback';
import { MIN_TAP_TARGET } from '@/constants';
import type { ProductFilter } from '@/features/products/useProductsScreen';
import { useAppTheme } from '@/theme/appThemeContext';
import { cn } from '@/utils/cn';
import { focusFilterTrigger, PRODUCTS_DATE_PRESETS } from './shared';

type FilterChipIcon = IconName;

/**
 * Filter pill: leading icon, label, selected state, optional trailing clear.
 * NOTE: not the base Chip: Chip is a two-segment title/value pill with no toggle
 * state or trailing clear; this one is a toggle (aria-pressed). It shares Chip's
 * radius and the press language (PRESS_TINT) instead.
 */
function FilterChip({
  icon,
  selected,
  onPress,
  onClose,
  accessibilityLabel,
  popup,
  expanded,
  children,
}: {
  icon: FilterChipIcon;
  selected: boolean;
  onPress: () => void;
  onClose?: () => void;
  accessibilityLabel?: string;
  popup?: 'menu' | 'dialog';
  expanded?: boolean;
  children: string;
}) {
  const { colors, tokens } = useAppTheme();
  const triggerRef = useRef<View>(null);
  const clear = useCallback(() => {
    focusFilterTrigger(triggerRef.current);
    onClose?.();
  }, [onClose]);
  const foreground = selected ? colors.primary : colors.onSurface;

  return (
    <View
      className="flex-row items-center rounded-md border pl-3 pr-2"
      style={{
        backgroundColor: selected ? tokens.surface.accent : 'transparent',
        borderColor: selected ? colors.primary : colors.outline,
      }}
    >
      <Pressable
        ref={triggerRef}
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel ?? children}
        accessibilityState={popup ? undefined : { selected }}
        aria-pressed={popup ? undefined : selected}
        aria-haspopup={popup}
        aria-expanded={expanded}
        className={cn('max-w-48 flex-row items-center gap-1.5 rounded-md py-2', PRESS_TINT)}
        style={{ minHeight: MIN_TAP_TARGET }}
      >
        <Icon name={icon} size="sm" color={foreground} />
        <AppText
          variant="caption"
          numberOfLines={1}
          className="min-w-0 shrink"
          style={{ color: foreground }}
        >
          {children}
        </AppText>
      </Pressable>
      {onClose ? (
        <Pressable
          onPress={clear}
          accessibilityRole="button"
          accessibilityLabel={`Clear ${children} filter`}
          hitSlop={12}
          // hitSlop is native-only; on web the box itself carries the 44 floor.
          className={cn('min-w-11 items-center justify-center rounded-md', PRESS_TINT)}
          style={{ minHeight: MIN_TAP_TARGET }}
        >
          <Icon name="x" size={14} color={foreground} />
        </Pressable>
      ) : null}
    </View>
  );
}

type DatePreset = (typeof PRODUCTS_DATE_PRESETS)[number];

function DatePresetItem({
  preset,
  active,
  onDateChange,
  onCloseMenu,
}: {
  preset: DatePreset;
  active: boolean;
  onDateChange: (days?: string) => void;
  onCloseMenu: () => void;
}) {
  const handlePress = useCallback(() => {
    onDateChange(active ? undefined : String(preset.days));
    onCloseMenu();
  }, [active, preset.days, onDateChange, onCloseMenu]);

  return (
    <Menu.Item
      title={preset.label}
      checked={active}
      trailingIcon={active ? 'check' : undefined}
      onPress={handlePress}
    />
  );
}

function SortMenuItem({
  option,
  active,
  onSortChange,
  onCloseMenu,
}: {
  option: SortOption;
  active: boolean;
  onSortChange: (sort: readonly string[]) => void;
  onCloseMenu: () => void;
}) {
  const handlePress = useCallback(() => {
    onSortChange(option.value);
    onCloseMenu();
  }, [onSortChange, onCloseMenu, option.value]);

  return (
    <Menu.Item
      title={option.label}
      trailingIcon={active ? 'check' : undefined}
      checked={active}
      onPress={handlePress}
    />
  );
}

/** Sort lives in the chip row so the toolbar stays search + one toggle. */
function SortChip({
  searchQueryURL,
  sortBy,
  sortOptions,
  menuVisible,
  onSortChange,
  onSetMenuVisible,
}: {
  searchQueryURL: string;
  sortBy: string[];
  sortOptions: readonly SortOption[];
  menuVisible: boolean;
  onSortChange: (sort: readonly string[]) => void;
  onSetMenuVisible: (visible: boolean) => void;
}) {
  const closeMenu = useCallback(() => onSetMenuVisible(false), [onSetMenuVisible]);
  const openMenu = useCallback(() => onSetMenuVisible(true), [onSetMenuVisible]);
  const currentSort = sortOptions.find((option) => sortBy.join(',') === option.value.join(','));

  return (
    <Menu
      visible={menuVisible}
      onDismiss={closeMenu}
      anchor={
        <FilterChip
          icon="arrow-down-up"
          popup="menu"
          expanded={menuVisible}
          selected={false}
          onPress={openMenu}
          accessibilityLabel={currentSort ? `Sort: ${currentSort.label}` : 'Sort products'}
        >
          {currentSort?.label ?? 'Sort'}
        </FilterChip>
      }
    >
      {sortOptions
        .filter((option) => searchQueryURL || option.value.length > 0)
        .map((option) => (
          <SortMenuItem
            key={option.label}
            option={option}
            active={sortBy.join(',') === option.value.join(',')}
            onSortChange={onSortChange}
            onCloseMenu={closeMenu}
          />
        ))}
    </Menu>
  );
}

type SelectionModalProps = ComponentProps<typeof FilterSelectionModal>;

type SortOption = {
  label: string;
  value: readonly string[];
};

type ProductsFilterBarProps = {
  isAuthenticated: boolean;
  filterMode: ProductFilter;
  searchQueryURL: string;
  sortBy: string[];
  sortOptions: readonly SortOption[];
  sortMenuVisible: boolean;
  onSortChange: (sort: readonly string[]) => void;
  onSetSortMenuVisible: (visible: boolean) => void;
  activeDatePreset: number | null;
  activeBrands: string[];
  activeProductTypes: string[];
  hasComponents: boolean;
  complete: boolean;
  dateMenuVisible: boolean;
  brandModalVisible: boolean;
  typeModalVisible: boolean;
  brandResults?: SelectionModalProps['items'];
  brandsLoading: boolean;
  retryBrands?: () => void;
  typeResults?: SelectionModalProps['items'];
  /** Stored name -> label, for CPV-coded types. Values stay names everywhere else. */
  typeLabels?: SelectionModalProps['labels'];
  typesLoading: boolean;
  retryTypes?: () => void;
  brandSearch: string;
  typeSearch: string;
  onToggleMine: () => void;
  onClearMine: () => void;
  onToggleHasComponents: () => void;
  onToggleComplete: () => void;
  onSetDateMenuVisible: (visible: boolean) => void;
  onDateChange: (days?: string) => void;
  onSetBrandModalVisible: (visible: boolean) => void;
  onBrandSelectionChange: (values: string[]) => void;
  onSetBrandSearch: (value: string) => void;
  onClearBrands: () => void;
  onSetTypeModalVisible: (visible: boolean) => void;
  onTypeSelectionChange: (values: string[]) => void;
  onSetTypeSearch: (value: string) => void;
  onClearTypes: () => void;
};

function selectionLabel(facet: string, values: string[], labels?: Record<string, string>) {
  if (values.length === 0) return facet;
  if (values.length === 1) return labels?.[values[0]] ?? values[0];
  return `${facet} (${values.length})`;
}

function RecordFilterChips({
  hasComponents,
  complete,
  onToggleHasComponents,
  onToggleComplete,
}: {
  hasComponents: boolean;
  complete: boolean;
  onToggleHasComponents: () => void;
  onToggleComplete: () => void;
}) {
  return (
    <>
      <FilterChip
        icon="package"
        selected={hasComponents}
        onPress={onToggleHasComponents}
        onClose={hasComponents ? onToggleHasComponents : undefined}
      >
        Has components
      </FilterChip>
      <FilterChip
        icon="circle-check-big"
        selected={complete}
        onPress={onToggleComplete}
        onClose={complete ? onToggleComplete : undefined}
      >
        Complete records
      </FilterChip>
    </>
  );
}

export function ProductsFilterBar({
  isAuthenticated,
  filterMode,
  searchQueryURL,
  sortBy,
  sortOptions,
  sortMenuVisible,
  onSortChange,
  onSetSortMenuVisible,
  activeDatePreset,
  activeBrands,
  activeProductTypes,
  hasComponents,
  complete,
  dateMenuVisible,
  brandModalVisible,
  typeModalVisible,
  brandResults,
  brandsLoading,
  retryBrands,
  typeResults,
  typeLabels,
  typesLoading,
  retryTypes,
  brandSearch,
  typeSearch,
  onToggleMine,
  onClearMine,
  onToggleHasComponents,
  onToggleComplete,
  onSetDateMenuVisible,
  onDateChange,
  onSetBrandModalVisible,
  onBrandSelectionChange,
  onSetBrandSearch,
  onClearBrands,
  onSetTypeModalVisible,
  onTypeSelectionChange,
  onSetTypeSearch,
  onClearTypes,
}: ProductsFilterBarProps) {
  const closeDateMenu = useCallback(() => onSetDateMenuVisible(false), [onSetDateMenuVisible]);
  const openDateMenu = useCallback(() => onSetDateMenuVisible(true), [onSetDateMenuVisible]);
  const clearDate = useCallback(() => onDateChange(undefined), [onDateChange]);
  const openBrandModal = useCallback(() => onSetBrandModalVisible(true), [onSetBrandModalVisible]);
  const closeBrandModal = useCallback(
    () => onSetBrandModalVisible(false),
    [onSetBrandModalVisible],
  );
  const openTypeModal = useCallback(() => onSetTypeModalVisible(true), [onSetTypeModalVisible]);
  const closeTypeModal = useCallback(() => onSetTypeModalVisible(false), [onSetTypeModalVisible]);

  return (
    <>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerClassName="gap-2 py-0.5"
      >
        <SortChip
          searchQueryURL={searchQueryURL}
          sortBy={sortBy}
          sortOptions={sortOptions}
          menuVisible={sortMenuVisible}
          onSortChange={onSortChange}
          onSetMenuVisible={onSetSortMenuVisible}
        />

        <FilterChip
          icon="shapes"
          popup="dialog"
          expanded={typeModalVisible}
          selected={activeProductTypes.length > 0}
          onPress={openTypeModal}
          onClose={activeProductTypes.length > 0 ? onClearTypes : undefined}
        >
          {selectionLabel('Product type', activeProductTypes, typeLabels)}
        </FilterChip>

        {isAuthenticated ? (
          <FilterChip
            icon="user"
            selected={filterMode === 'mine'}
            onPress={onToggleMine}
            onClose={filterMode === 'mine' ? onClearMine : undefined}
            accessibilityLabel={
              filterMode === 'mine' ? 'Show all products' : 'Show only my products'
            }
          >
            Mine
          </FilterChip>
        ) : null}

        <Menu
          visible={dateMenuVisible}
          onDismiss={closeDateMenu}
          anchor={
            <FilterChip
              icon="calendar"
              popup="menu"
              expanded={dateMenuVisible}
              selected={activeDatePreset !== null}
              onPress={openDateMenu}
              onClose={activeDatePreset !== null ? clearDate : undefined}
            >
              {activeDatePreset === null ? 'Date' : `Last ${activeDatePreset}d`}
            </FilterChip>
          }
        >
          {PRODUCTS_DATE_PRESETS.map((preset) => (
            <DatePresetItem
              key={preset.days}
              preset={preset}
              active={activeDatePreset === preset.days}
              onDateChange={onDateChange}
              onCloseMenu={closeDateMenu}
            />
          ))}
        </Menu>

        <RecordFilterChips
          hasComponents={hasComponents}
          complete={complete}
          onToggleHasComponents={onToggleHasComponents}
          onToggleComplete={onToggleComplete}
        />

        <FilterChip
          icon="tag"
          popup="dialog"
          expanded={brandModalVisible}
          selected={activeBrands.length > 0}
          onPress={openBrandModal}
          onClose={activeBrands.length > 0 ? onClearBrands : undefined}
        >
          {selectionLabel('Brand', activeBrands)}
        </FilterChip>
      </ScrollView>

      <FilterSelectionModal
        visible={brandModalVisible}
        onDismiss={closeBrandModal}
        title="Filter by brand"
        items={brandResults ?? []}
        isLoading={brandsLoading}
        lookupError={retryBrands && { title: "Couldn't load brands", onRetry: retryBrands }}
        selectedValues={activeBrands}
        onSelectionChange={onBrandSelectionChange}
        searchQuery={brandSearch}
        onSearchChange={onSetBrandSearch}
        searchPlaceholder="Search brands…"
      />

      <FilterSelectionModal
        visible={typeModalVisible}
        onDismiss={closeTypeModal}
        title="Filter by product type"
        items={typeResults ?? []}
        labels={typeLabels}
        isLoading={typesLoading}
        lookupError={retryTypes && { title: "Couldn't load product types", onRetry: retryTypes }}
        selectedValues={activeProductTypes}
        onSelectionChange={onTypeSelectionChange}
        searchQuery={typeSearch}
        onSearchChange={onSetTypeSearch}
        searchPlaceholder="Search types…"
      />
    </>
  );
}

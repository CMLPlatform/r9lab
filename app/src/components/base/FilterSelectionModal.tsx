import { type ReactNode, useCallback } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import Animated from 'react-native-reanimated';
import { swallowKey, useModalPresence } from '@/hooks/useModalPresence';
import { useReturnFocus } from '@/hooks/useReturnFocus';
import { useAppTheme } from '@/theme/appThemeContext';
import { heading } from '@/utils/a11y';
import { AppButton } from './AppButton';
import { AppText } from './AppText';
import { CenteredSpinner } from './CenteredSpinner';
import { Chip } from './Chip';
import { ErrorState } from './ErrorState';
import { OverlaySurface } from './OverlaySurface';
import { TextInput } from './TextInput';

// Swallow presses so tapping inside the dialog does not dismiss it.
function stopPropagation(e: { stopPropagation: () => void }) {
  e.stopPropagation();
}

function SelectableChip({
  item,
  label,
  selected,
  onToggle,
}: {
  item: string;
  label?: string;
  selected: boolean;
  onToggle: (value: string) => void;
}) {
  const { colors } = useAppTheme();
  const handlePress = useCallback(() => onToggle(item), [onToggle, item]);
  return (
    <Chip
      onPress={handlePress}
      style={selected ? { borderWidth: 2, borderColor: colors.primary } : undefined}
      accessibilityRole="button"
      // See FilterBar: aria-pressed, not aria-selected, on a role=button chip.
      accessibilityState={{ selected }}
      aria-pressed={selected}
    >
      {label ?? item}
    </Chip>
  );
}

type ShellProps = {
  visible: boolean;
  onDismiss: () => void;
  title: string;
  /** Items to display; controlled by the parent (parent owns the search query + fetch). */
  items: string[];
  /** Optional value -> display text. Only changes what the chip reads (CPV codes). */
  labels?: Record<string, string>;
  isLoading?: boolean;
  lookupError?: { title: string; onRetry: () => void };
  selectedValues: string[];
  onToggle: (value: string) => void;
  /** Controlled search query; parent owns it so it can debounce/fetch. */
  searchQuery: string;
  onSearchChange: (q: string) => void;
  searchPlaceholder?: string;
  /** Extra leading chip that lets the user add a value not present in `items`. */
  addNewChip?: { label: string; onPress: () => void };
  footer: ReactNode;
};

/** Presentational core of the filter modals: search field, chip list, loading/empty states. */
function FilterModalShell({
  visible,
  onDismiss,
  title,
  items,
  labels,
  isLoading,
  lookupError,
  selectedValues,
  onToggle,
  searchQuery,
  onSearchChange,
  searchPlaceholder = 'Search…',
  addNewChip,
  footer,
}: ShellProps) {
  const theme = useAppTheme();
  const { mounted, fadeStyle } = useModalPresence(visible);
  useReturnFocus(mounted);

  // Always show selected values at the top, even if not in the current search results.
  const selectedNotInResults = selectedValues.filter((v) => !items.includes(v));
  const visibleItems = [...selectedNotInResults, ...items];

  return (
    <Modal
      visible={mounted}
      transparent
      animationType="none"
      onRequestClose={onDismiss}
      aria-label={title}
    >
      <Animated.View
        style={[styles.fill, fadeStyle]}
        pointerEvents={visible ? 'auto' : 'none'}
        // Focus stays on the last chip through the exit; Enter there must not toggle it again.
        // Spread: RN's TypeScript types omit onKeyDownCapture; RN-Web and native both take it.
        {...{ onKeyDownCapture: visible ? undefined : swallowKey }}
      >
        {/* Scrim and card wrapper, neither of them a control: see AppDialog. */}
        <Pressable
          accessible={false}
          tabIndex={-1}
          className="flex-1 items-center justify-center p-4"
          style={{ backgroundColor: theme.tokens.overlay.scrim }}
          onPress={onDismiss}
        >
          <Pressable
            accessible={false}
            tabIndex={-1}
            onPress={stopPropagation}
            className="w-full"
            style={styles.dialogWrapper}
          >
            {/* Floats over the page, so it takes the one overlay shadow, like AppDialog. */}
            <OverlaySurface className="p-4" style={theme.tokens.elevation.overlay} tone="surface">
              <AppText variant="title" {...heading(2)} className="mb-2 font-semibold">
                {title}
              </AppText>
              <TextInput
                placeholder={searchPlaceholder}
                value={searchQuery}
                onChangeText={onSearchChange}
                accessibilityLabel={searchPlaceholder}
                className="mb-4 border px-2 py-2"
                style={{ borderColor: theme.colors.outline }}
              />
              {lookupError ? (
                <ErrorState
                  compact
                  {...lookupError}
                  message="Check your connection and try again."
                />
              ) : null}
              {isLoading ? (
                <CenteredSpinner />
              ) : visibleItems.length === 0 && !addNewChip && !lookupError ? (
                <AppText className="pb-2 text-muted-foreground">No results</AppText>
              ) : (
                <ScrollView style={styles.scroll}>
                  <View className="flex-row flex-wrap gap-2 pb-2">
                    {addNewChip ? (
                      // NOTE: Chip's icon prop renders inside the same AppText node
                      // as the label, which breaks exact getByText(searchQuery) matches
                      // in callers/tests.
                      <Chip
                        key="__new__"
                        onPress={addNewChip.onPress}
                        accessibilityLabel={`Add "${addNewChip.label}"`}
                      >
                        {addNewChip.label}
                      </Chip>
                    ) : null}
                    {visibleItems.map((item) => (
                      <SelectableChip
                        key={item}
                        item={item}
                        label={labels?.[item]}
                        selected={selectedValues.includes(item)}
                        onToggle={onToggle}
                      />
                    ))}
                  </View>
                </ScrollView>
              )}
              <View className="mt-2 flex-row justify-end gap-1">{footer}</View>
            </OverlaySurface>
          </Pressable>
        </Pressable>
      </Animated.View>
    </Modal>
  );
}

type Props = {
  visible: boolean;
  onDismiss: () => void;
  title: string;
  items: string[];
  labels?: Record<string, string>;
  isLoading?: boolean;
  lookupError?: ShellProps['lookupError'];
  selectedValues: string[];
  onSelectionChange: (values: string[]) => void;
  searchQuery: string;
  onSearchChange: (q: string) => void;
  searchPlaceholder?: string;
};

/** Multi-select filter modal: tapping a chip toggles it in `selectedValues`. */
export default function FilterSelectionModal({
  visible,
  onDismiss,
  title,
  items,
  labels,
  isLoading,
  lookupError,
  selectedValues,
  onSelectionChange,
  searchQuery,
  onSearchChange,
  searchPlaceholder,
}: Props) {
  const toggle = useCallback(
    (value: string) => {
      if (selectedValues.includes(value)) {
        onSelectionChange(selectedValues.filter((v) => v !== value));
      } else {
        onSelectionChange([...selectedValues, value]);
      }
    },
    [onSelectionChange, selectedValues],
  );
  const handleClearAll = useCallback(() => onSelectionChange([]), [onSelectionChange]);

  return (
    <FilterModalShell
      visible={visible}
      onDismiss={onDismiss}
      title={title}
      items={items}
      labels={labels}
      isLoading={isLoading}
      lookupError={lookupError}
      selectedValues={selectedValues}
      onToggle={toggle}
      searchQuery={searchQuery}
      onSearchChange={onSearchChange}
      searchPlaceholder={searchPlaceholder}
      footer={
        <>
          {selectedValues.length > 0 ? (
            <AppButton variant="ghost" onPress={handleClearAll}>
              Clear all
            </AppButton>
          ) : null}
          <AppButton variant="ghost" onPress={onDismiss}>
            Done
          </AppButton>
        </>
      }
    />
  );
}

type SingleSelectProps = {
  visible: boolean;
  onDismiss: () => void;
  title: string;
  items: string[];
  labels?: Record<string, string>;
  isLoading?: boolean;
  /** Currently selected value, or '' when none is set. */
  value: string;
  onValueChange: (value: string) => void;
  searchQuery: string;
  onSearchChange: (q: string) => void;
  searchPlaceholder?: string;
  /** Offer the typed text as a new value. Off for closed lists such as materials. Defaults to true. */
  allowNew?: boolean;
};

/** Single-select filter modal: a tap confirms and closes. Typed values not in `items` can be added unless `allowNew` is false. */
export function SingleSelectFilterModal({
  visible,
  onDismiss,
  title,
  items,
  labels,
  isLoading,
  value,
  onValueChange,
  searchQuery,
  onSearchChange,
  searchPlaceholder,
  allowNew = true,
}: SingleSelectProps) {
  const selectedValues = value ? [value] : [];
  const selectValue = useCallback(
    (next: string) => {
      onValueChange(next);
      onDismiss();
    },
    [onValueChange, onDismiss],
  );
  const handleClear = useCallback(() => {
    onValueChange('');
    onDismiss();
  }, [onValueChange, onDismiss]);

  const trimmedQuery = searchQuery.trim();
  const canAddNew =
    allowNew &&
    trimmedQuery.length > 0 &&
    !items.some((v) => v.toLowerCase() === trimmedQuery.toLowerCase()) &&
    trimmedQuery.toLowerCase() !== value.toLowerCase();
  const addNew = useCallback(() => selectValue(trimmedQuery), [selectValue, trimmedQuery]);

  return (
    <FilterModalShell
      visible={visible}
      onDismiss={onDismiss}
      title={title}
      items={items}
      labels={labels}
      isLoading={isLoading}
      selectedValues={selectedValues}
      onToggle={selectValue}
      searchQuery={searchQuery}
      onSearchChange={onSearchChange}
      searchPlaceholder={searchPlaceholder}
      addNewChip={canAddNew ? { label: trimmedQuery, onPress: addNew } : undefined}
      footer={
        <>
          {value ? (
            <AppButton variant="ghost" onPress={handleClear}>
              Clear
            </AppButton>
          ) : null}
          <AppButton variant="ghost" onPress={onDismiss}>
            Cancel
          </AppButton>
        </>
      }
    />
  );
}

const styles = StyleSheet.create({
  fill: {
    flex: 1,
  },
  dialogWrapper: {
    maxWidth: 480,
    maxHeight: '85%',
  },
  scroll: {
    // No exact Tailwind step for 320.
    maxHeight: 320,
  },
});

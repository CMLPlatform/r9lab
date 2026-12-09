import { useQuery } from '@tanstack/react-query';
import { Image } from 'expo-image';
import { Link } from 'expo-router';
import type { ReactNode } from 'react';
import { useCallback, useState } from 'react';
import { Pressable, View } from 'react-native';
import Animated, { FadeInUp, ReduceMotion } from 'react-native-reanimated';
import { AppText } from '@/components/base/AppText';
import { DisclosureChevron } from '@/components/base/DisclosureChevron';
import { ErrorState } from '@/components/base/ErrorState';
import { Icon } from '@/components/base/Icon';
import ImagePlaceholder from '@/components/base/ImagePlaceholder';
import { FADE_ENTER, ROW_MOVE } from '@/components/base/motion';
import { PRESS_TINT } from '@/components/base/pressFeedback';
import { Badge } from '@/components/base/ui/badge';
import { IMAGE_FADE_MS, radius, WEB_FOCUS_RING } from '@/constants';
import { componentQueryOptions } from '@/features/product-entity/queries';
import { useAppTheme } from '@/theme/appThemeContext';
import { palette } from '@/theme/palette.generated';
import { componentDisplayName, type Product } from '@/types/Product';
import { cn } from '@/utils/cn';
import { getErrorMessage } from '@/utils/errors';

interface Props {
  component: Product;
  enabled: boolean;
  /** Edit mode only: copy this row into a new sibling component. */
  onDuplicate?: () => void;
}

const THUMBNAIL_SIZE = 44;

/** Component row. Expands to its children, and they to theirs, to any depth; children absent from the parent payload are fetched on first expand. */
export function ComponentRow({
  visible,
  animateListChanges,
  ...props
}: Props & {
  /** Direct rows have list semantics. Nested rows follow their parent's disclosure. */
  visible?: boolean;
  animateListChanges?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const toggleExpanded = useCallback(() => setExpanded((current) => !current), []);
  // Keep the entire open branch when filtering hides it, including expanded grandchildren.
  if (visible === false && !expanded) return null;
  const row = <RowContent {...props} expanded={expanded} toggleExpanded={toggleExpanded} />;
  if (visible === undefined) return row;
  return (
    <Animated.View
      role="listitem"
      style={visible ? undefined : { display: 'none' }}
      entering={animateListChanges ? FADE_ENTER : undefined}
      // Exiting rows must leave the tab order as soon as the finder hides them.
      layout={animateListChanges ? ROW_MOVE : undefined}
    >
      {row}
    </Animated.View>
  );
}

function RowContent({
  component,
  enabled,
  onDuplicate,
  expanded,
  toggleExpanded,
}: Props & { expanded: boolean; toggleExpanded: () => void }) {
  const theme = useAppTheme();
  const displayName = componentDisplayName(component);

  const wasUnknown = component.components === undefined;
  const query = useQuery({
    ...componentQueryOptions(component.id),
    enabled: expanded && wasUnknown && typeof component.id === 'number',
  });
  const children = component.components ?? query.data?.components;
  const typeName = component.productTypeName ?? query.data?.productTypeName;
  const childCount = children?.length ?? 0;
  // A fetch we triggered resolved to zero children, distinct from a payload
  // that already told us the count was zero (which never shows a chevron).
  const fetchedEmpty = wasUnknown && query.isSuccess && childCount === 0;
  // Chevron when children exist, are not loaded yet, or the row is
  // expanded-but-empty (so it can still be collapsed).
  const canExpand = children === undefined || childCount > 0 || fetchedEmpty;

  const retry = useCallback(() => void query.refetch(), [query]);

  const expandedBody =
    expanded && canExpand ? (
      <ExpandedBody
        items={children}
        enabled={enabled}
        fetchedEmpty={fetchedEmpty}
        isError={query.isError}
        error={query.error}
        onRetry={retry}
      />
    ) : null;

  return (
    <View>
      <View className="flex-row items-center">
        <ComponentDetails
          component={component}
          enabled={enabled}
          typeName={typeName}
          childCount={childCount}
        />
        {onDuplicate ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Duplicate ${displayName}`}
            onPress={onDuplicate}
            className={cn(
              'h-11 w-11 items-center justify-center rounded-md',
              PRESS_TINT,
              WEB_FOCUS_RING,
            )}
          >
            <Icon name="copy" size={20} color={palette[theme.scheme].mutedForeground} />
          </Pressable>
        ) : null}
        {canExpand ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${expanded ? 'Hide' : 'Show'} components of ${displayName}`}
            // aria-*, not accessibilityState: only the aria props reach the DOM on web.
            aria-expanded={expanded}
            onPress={toggleExpanded}
            className={cn(
              'h-11 w-11 items-center justify-center rounded-md',
              PRESS_TINT,
              WEB_FOCUS_RING,
            )}
          >
            <DisclosureChevron
              expanded={expanded}
              size={20}
              color={palette[theme.scheme].mutedForeground}
            />
          </Pressable>
        ) : null}
      </View>
      {expandedBody ? <ChildrenReveal>{expandedBody}</ChildrenReveal> : null}
    </View>
  );
}

function ComponentDetails({
  component,
  enabled,
  typeName,
  childCount,
}: Pick<Props, 'component' | 'enabled'> & { typeName?: string; childCount: number }) {
  const canNavigate = enabled && typeof component.id === 'number';
  const details = (
    <Pressable
      accessibilityRole={canNavigate ? 'link' : undefined}
      disabled={!canNavigate}
      className={cn(
        'min-h-11 flex-1 flex-row items-center gap-3 rounded-md py-1.5',
        canNavigate && PRESS_TINT,
        WEB_FOCUS_RING,
      )}
    >
      {component.thumbnailUrl ? (
        // Decorative: the row button carries the name. expo-image drops an
        // empty alt, so hide the subtree (same treatment as StaticBackground).
        <View aria-hidden>
          <Image
            accessibilityIgnoresInvertColors
            source={{ uri: component.thumbnailUrl }}
            style={{ width: THUMBNAIL_SIZE, height: THUMBNAIL_SIZE, borderRadius: radius.card }}
            contentFit="cover"
            transition={IMAGE_FADE_MS}
            cachePolicy="memory-disk"
            testID="component-thumbnail"
          />
        </View>
      ) : (
        <ImagePlaceholder
          width={THUMBNAIL_SIZE}
          height={THUMBNAIL_SIZE}
          testID="component-thumbnail"
        />
      )}
      <View className="flex-1">
        <AppText variant="body" className="font-medium">
          {componentDisplayName(component)}
        </AppText>
        {typeName ? (
          <AppText variant="caption" className="text-muted-foreground">
            {typeName}
          </AppText>
        ) : null}
      </View>
      {childCount > 0 ? (
        <Badge variant="secondary">
          <AppText variant="data" className="text-secondary-foreground">
            {childCount}
          </AppText>
        </Badge>
      ) : null}
    </Pressable>
  );
  return canNavigate ? (
    <Link
      href={{ pathname: '/components/[id]', params: { id: String(component.id) } }}
      push
      asChild
    >
      {details}
    </Link>
  ) : (
    details
  );
}

// Starts just above, under the row it hangs from, and drops into place.
// NOTE: a stock preset, no custom initial values (see no-custom-entering-animations.test.ts).
const CHILDREN_ENTER = FadeInUp.duration(200).reduceMotion(ReduceMotion.System);

/** Drops down out of the row it belongs to, so the new rows read as its children. */
function ChildrenReveal({ children }: { children: ReactNode }) {
  return (
    <Animated.View entering={CHILDREN_ENTER}>
      <View className="pl-6">{children}</View>
    </Animated.View>
  );
}

function ExpandedNote({ text }: { text: string }) {
  return (
    <View className="min-h-11 justify-center">
      <AppText variant="caption" className="text-muted-foreground">
        {text}
      </AppText>
    </View>
  );
}

/** The rows under an expanded component: its children, or why there are none yet. */
function ExpandedBody({
  items,
  enabled,
  fetchedEmpty,
  isError,
  error,
  onRetry,
}: {
  items: Product['components'];
  enabled: boolean;
  fetchedEmpty: boolean;
  isError: boolean;
  error: unknown;
  onRetry: () => void;
}): ReactNode {
  if (items && items.length > 0) {
    return items.map((child) => (
      <ComponentRow key={child.id} component={child} enabled={enabled} />
    ));
  }
  if (fetchedEmpty) return <ExpandedNote text="No subcomponents" />;
  if (isError) {
    return (
      <ErrorState
        compact
        title="Couldn't load components"
        message={getErrorMessage(error, 'Check your connection and try again.')}
        onRetry={onRetry}
        actionAccessibilityLabel="Retry loading components"
      />
    );
  }
  return <ExpandedNote text="Loading components…" />;
}

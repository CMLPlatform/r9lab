import {
  type Dispatch,
  memo,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  type GestureResponderEvent,
  type LayoutChangeEvent,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated, {
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useDebouncedCallback } from 'use-debounce';
import { AppText } from '@/components/base/AppText';
import { Icon } from '@/components/base/Icon';
import ImagePlaceholder from '@/components/base/ImagePlaceholder';
import { type PressState, pressFill } from '@/components/base/pressFeedback';
import ZoomableImage, { type ZoomableImageHandle } from '@/components/product/ZoomableImage';
import { radius } from '@/constants';
import { type PresenceTiming, useModalPresence } from '@/hooks/useModalPresence';
import { useAppTheme } from '@/theme/appThemeContext';
import { memoizeByTheme } from '@/theme/memoizeByTheme';
import type { AppTheme } from '@/theme/types';
import { cn } from '@/utils/cn';
import {
  clampIndex as clampIndexIn,
  GalleryFlatList,
  type GalleryItem,
  galleryItemAltText,
  galleryItemKeyExtractor,
  getTouchPointX,
  makeHorizontalItemLayout,
  type ScrollableListHandle,
  type ScrollEvent,
  scrollListToIndex,
} from './shared';
import { MEDIA_PRESSED_FILL } from './styles';

const chevronPressableStyle = (state: PressState) => [
  { borderRadius: radius.control },
  pressFill(state, MEDIA_PRESSED_FILL),
];

// The focal moment: the photo grows into view with a confident settle, and closing
// gets out of the way faster than it arrived.
// NOTE: ReduceMotion.Never departs from the ReduceMotion.System default on
// purpose. Reduced motion keeps this fade and drops only the scale term (see
// `photoStyle`), the opacity-only path the motion brief asks for.
const LIGHTBOX_TIMING: PresenceTiming = {
  open: { duration: 250, easing: Easing.bezier(0.16, 1, 0.3, 1), reduceMotion: ReduceMotion.Never },
  close: { duration: 150, easing: Easing.in(Easing.quad), reduceMotion: ReduceMotion.Never },
};
const CLOSED_SCALE = 0.96;

type Props = {
  visible: boolean;
  items: GalleryItem[];
  startIndex: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
  /** Product/component name, the alt-text fallback when an image has no description. */
  fallbackLabel: string;
};

// biome-ignore lint/complexity/noExcessiveLinesPerFunction: the lightbox render logic is intentionally centralized for one complex modal surface.
export function ProductImageLightbox({
  visible,
  items,
  startIndex,
  onIndexChange,
  onClose,
  fallbackLabel,
}: Props) {
  const theme = useAppTheme();
  const styles = createStyles(theme);
  const insets = useSafeAreaInsets();
  const reduceMotion = useReducedMotion();
  // Reactive: a non-subscribing read measured against the pre-rotation screen.
  const { width: screenWidth, height: screenHeight } = useWindowDimensions();
  const [photoHeight, setPhotoHeight] = useState(screenHeight);
  const measurePhotoArea = useCallback(
    (event: LayoutChangeEvent) => setPhotoHeight(event.nativeEvent.layout.height),
    [],
  );
  const [isZoomed, setIsZoomed] = useState(false);
  const scrollRef = useRef<ScrollableListHandle | null>(null);
  const targetIndexRef = useRef(startIndex);
  const dragStartIndexRef = useRef(startIndex);
  const touchStartXRef = useRef<number | null>(null);
  const zoomRef = useRef<ZoomableImageHandle | null>(null);
  const isWeb = Platform.OS === 'web';
  const isTouchWeb =
    isWeb && typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;
  const index = startIndex;
  const caption = items[index]?.image.description.trim();

  const { mounted, progress, fadeStyle } = useModalPresence(visible, LIGHTBOX_TIMING);
  // The backdrop and controls fade; only the photo grows, so the edges never show through.
  const photoStyle = useAnimatedStyle(() => ({
    transform: [{ scale: reduceMotion ? 1 : CLOSED_SCALE + (1 - CLOSED_SCALE) * progress.value }],
  }));

  const clampIndex = useCallback(
    (nextIndex: number) => clampIndexIn(nextIndex, items.length),
    [items.length],
  );

  const scrollToIndex = useCallback(
    (nextIndex: number, animated: boolean) => {
      scrollListToIndex(scrollRef.current, nextIndex, screenWidth, animated && !reduceMotion);
    },
    [screenWidth, reduceMotion],
  );

  const setActiveIndex = useCallback(
    (nextIndex: number, animated: boolean) => {
      const clampedIndex = clampIndex(nextIndex);
      targetIndexRef.current = clampedIndex;
      dragStartIndexRef.current = clampedIndex;
      onIndexChange(clampedIndex);
      scrollToIndex(clampedIndex, animated);
    },
    [clampIndex, onIndexChange, scrollToIndex],
  );

  // Reset zoom on every navigation: `isZoomed` gates paging, and a stale
  // value disabled it on the next slide.
  const navigateBy = useCallback(
    (delta: number, animated: boolean = true) => {
      const nextIndex = clampIndex(targetIndexRef.current + delta);
      if (nextIndex !== targetIndexRef.current) {
        setIsZoomed(false);
        setActiveIndex(nextIndex, animated);
      }
    },
    [clampIndex, setActiveIndex],
  );

  const handleClose = useCallback(() => {
    setIsZoomed(false);
    onIndexChange(targetIndexRef.current);
    onClose();
  }, [onClose, onIndexChange]);

  // +/-/0 is the keyboard route to zoom (WCAG 2.1.1).
  const handleWindowKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'ArrowLeft') {
      navigateBy(-1);
    } else if (event.key === 'ArrowRight') {
      navigateBy(1);
    } else if (event.key === 'Escape') {
      handleClose();
    } else if (event.key === '+' || event.key === '=') {
      zoomRef.current?.zoomBy(1);
    } else if (event.key === '-') {
      zoomRef.current?.zoomBy(-1);
    } else if (event.key === '0') {
      zoomRef.current?.reset();
    }
  });

  const openingIndex = useEffectEvent(() => {
    targetIndexRef.current = startIndex;
    dragStartIndexRef.current = startIndex;
    return startIndex;
  });

  // Reopening or rotating needs an immediate alignment. A selection made inside
  // the lightbox already scrolls itself and must be allowed to finish its slide.
  useEffect(() => {
    if (!visible) return;
    const frame = requestAnimationFrame(() => scrollToIndex(openingIndex(), false));
    return () => cancelAnimationFrame(frame);
  }, [visible, scrollToIndex]);

  useEffect(() => {
    if (!(visible && isWeb)) return;
    window.addEventListener('keydown', handleWindowKeyDown);
    return () => window.removeEventListener('keydown', handleWindowKeyDown);
  }, [isWeb, visible]);

  const handleScrollBeginDrag = useCallback(
    (event: ScrollEvent) => {
      const nextIndex = clampIndex(Math.round(event.nativeEvent.contentOffset.x / screenWidth));
      dragStartIndexRef.current = nextIndex;
      targetIndexRef.current = nextIndex;
    },
    [clampIndex, screenWidth],
  );

  const handleScrollEnd = useCallback(
    (event: ScrollEvent) => {
      const rawIndex = event.nativeEvent.contentOffset.x / screenWidth;
      const roundedIndex = clampIndex(Math.round(rawIndex));

      if (isWeb && !isZoomed) {
        const delta = roundedIndex - dragStartIndexRef.current;
        const limitedIndex =
          delta === 0
            ? dragStartIndexRef.current
            : clampIndex(dragStartIndexRef.current + Math.sign(delta));

        if (limitedIndex !== targetIndexRef.current || limitedIndex !== roundedIndex) {
          setActiveIndex(limitedIndex, false);
          return;
        }
      }

      if (targetIndexRef.current !== roundedIndex) {
        targetIndexRef.current = roundedIndex;
        dragStartIndexRef.current = roundedIndex;
        onIndexChange(roundedIndex);
      }
    },
    [clampIndex, isWeb, isZoomed, onIndexChange, screenWidth, setActiveIndex],
  );

  // React Native Web reports trackpad paging through onScroll.
  const settleWebScroll = useDebouncedCallback(handleScrollEnd, 120);
  useEffect(() => {
    if (!visible) settleWebScroll.cancel();
    return () => settleWebScroll.cancel();
  }, [settleWebScroll, visible]);

  const handleTouchStart = useCallback(
    (event: GestureResponderEvent) => {
      if (!isTouchWeb || isZoomed) return;
      touchStartXRef.current = getTouchPointX(event, 'start');
    },
    [isTouchWeb, isZoomed],
  );

  const handleTouchEnd = useCallback(
    (event: GestureResponderEvent) => {
      if (!isTouchWeb || isZoomed) return;
      const startX = touchStartXRef.current;
      touchStartXRef.current = null;
      if (startX === null) return;
      const endX = getTouchPointX(event, 'end');
      if (typeof endX !== 'number') return;
      const deltaX = endX - startX;
      const swipeThreshold = Math.min(80, screenWidth * 0.12);
      if (Math.abs(deltaX) < swipeThreshold) return;
      navigateBy(deltaX > 0 ? -1 : 1, true);
    },
    [isTouchWeb, isZoomed, navigateBy, screenWidth],
  );

  const setScrollRef = useCallback((instance: ScrollableListHandle | null) => {
    scrollRef.current = instance;
  }, []);
  const getItemLayout = useMemo(() => makeHorizontalItemLayout(screenWidth), [screenWidth]);
  const renderItem = useCallback(
    ({ item, index: itemIndex }: { item: GalleryItem; index: number }) => (
      <LightboxSlide
        uri={item.largeUrl}
        originalUri={item.originalUrl}
        altText={galleryItemAltText(item, itemIndex, items.length, fallbackLabel)}
        screenWidth={screenWidth}
        photoHeight={photoHeight}
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEnd}
        setIsZoomed={setIsZoomed}
        navigateBy={navigateBy}
        active={itemIndex === index}
        zoomRef={itemIndex === index ? zoomRef : undefined}
      />
    ),
    [
      items,
      fallbackLabel,
      screenWidth,
      photoHeight,
      handleTouchStart,
      handleTouchEnd,
      navigateBy,
      index,
    ],
  );
  const goPrev = useCallback(() => navigateBy(-1), [navigateBy]);
  const goNext = useCallback(() => navigateBy(1), [navigateBy]);
  const closeButtonStyle = useCallback(
    (state: PressState) => [
      styles.closeButton,
      { top: insets.top + 8 },
      pressFill(state, MEDIA_PRESSED_FILL),
    ],
    [styles, insets.top],
  );

  if (!mounted) return null;

  return (
    <Modal
      visible
      transparent
      // The sheet runs its own open and close (LIGHTBOX_TIMING).
      animationType="none"
      onRequestClose={handleClose}
      statusBarTranslucent={true}
      aria-label="Image gallery"
    >
      <GestureHandlerRootView style={styles.gestureRoot}>
        <Animated.View style={[styles.root, fadeStyle]} pointerEvents={visible ? 'auto' : 'none'}>
          <Pressable
            onPress={handleClose}
            hitSlop={20}
            accessibilityRole="button"
            accessibilityLabel="Close lightbox"
            className="absolute right-5 z-10 rounded-md w-11 h-11 justify-center items-center"
            style={closeButtonStyle}
          >
            <Icon name="x" size={28} color={theme.tokens.text.onMedia} />
          </Pressable>

          <Animated.View style={[styles.list, photoStyle]} onLayout={measurePhotoArea}>
            <GalleryFlatList
              ref={setScrollRef}
              testID="lightbox-pager"
              data={items}
              initialScrollIndex={index}
              horizontal
              pagingEnabled
              disableIntervalMomentum={true}
              bounces={false}
              scrollEnabled={!(isZoomed || isTouchWeb)}
              style={styles.list}
              snapToInterval={screenWidth}
              snapToAlignment="center"
              decelerationRate="fast"
              showsHorizontalScrollIndicator={false}
              keyExtractor={galleryItemKeyExtractor}
              getItemLayout={getItemLayout}
              onScroll={isWeb && !isTouchWeb ? settleWebScroll : undefined}
              onScrollBeginDrag={handleScrollBeginDrag}
              onScrollEndDrag={handleScrollEnd}
              onMomentumScrollEnd={handleScrollEnd}
              renderItem={renderItem}
            />
          </Animated.View>

          {caption || items.length > 1 ? (
            <View
              className="w-full items-center px-4 pt-2"
              style={{ paddingBottom: Math.max(insets.bottom, 8) }}
            >
              {caption ? (
                <ScrollView
                  key={items[index].key}
                  className="w-full max-w-2xl grow-0"
                  style={{ maxHeight: screenHeight * 0.25 }}
                >
                  <AppText
                    variant="caption"
                    selectable
                    className="self-center py-1"
                    style={{ color: theme.tokens.text.onMedia }}
                  >
                    {caption}
                  </AppText>
                </ScrollView>
              ) : null}
              {items.length > 1 ? (
                <View className="flex-row items-center px-4">
                  {/* NOTE: the one place a disabled control fades instead of taking the muted
                    fill: these chevrons sit bare on the photo's dark bar, where a muted
                    fill would read as a lit button. The disabled state still reaches
                    assistive tech through `disabled`. */}
                  <Pressable
                    onPress={goPrev}
                    hitSlop={15}
                    className={cn('p-2', index === 0 && 'opacity-30')}
                    style={chevronPressableStyle}
                    disabled={index === 0}
                    accessibilityRole="button"
                    accessibilityLabel="Previous image"
                  >
                    <Icon name="chevron-left" size={32} color={theme.tokens.text.onMedia} />
                  </Pressable>

                  <AppText
                    variant="data"
                    aria-live="polite"
                    className="mx-5 min-w-[60px] text-center"
                    style={{ color: theme.tokens.text.onMedia }}
                  >
                    {index + 1} / {items.length}
                  </AppText>

                  <Pressable
                    onPress={goNext}
                    hitSlop={15}
                    className={cn('p-2', index === items.length - 1 && 'opacity-30')}
                    style={chevronPressableStyle}
                    disabled={index === items.length - 1}
                    accessibilityRole="button"
                    accessibilityLabel="Next image"
                  >
                    <Icon name="chevron-right" size={32} color={theme.tokens.text.onMedia} />
                  </Pressable>
                </View>
              ) : null}
            </View>
          ) : null}
        </Animated.View>
      </GestureHandlerRootView>
    </Modal>
  );
}

/** Zoom factor past which the large tier (picked to cover the screen at 1x) runs out of pixels. */
const ORIGINAL_AT_SCALE = 1.8;

const LightboxSlide = memo(function LightboxSlide({
  uri,
  originalUri,
  altText,
  screenWidth,
  photoHeight,
  onTouchStart,
  onTouchEnd,
  setIsZoomed,
  navigateBy,
  active,
  zoomRef,
}: {
  uri: string | null;
  originalUri: string | null;
  altText: string;
  screenWidth: number;
  photoHeight: number;
  onTouchStart: (event: GestureResponderEvent) => void;
  onTouchEnd: (event: GestureResponderEvent) => void;
  setIsZoomed: Dispatch<SetStateAction<boolean>>;
  navigateBy: (delta: number, animated?: boolean) => void;
  active: boolean;
  zoomRef?: RefObject<ZoomableImageHandle | null>;
}) {
  const handleSwipe = useCallback(
    (direction: number) => {
      setIsZoomed(false);
      navigateBy(direction);
    },
    [setIsZoomed, navigateBy],
  );

  // Latched while mounted; dropping back would re-download the original on the next pinch.
  const [wantsOriginal, setWantsOriginal] = useState(false);
  const handleScaleChange = useCallback((scale: number) => {
    if (scale >= ORIGINAL_AT_SCALE) {
      setWantsOriginal(true);
    }
  }, []);
  // Paging away resets, so the next visit starts on the cheap file.
  const [wasActive, setWasActive] = useState(active);
  if (active !== wasActive) {
    setWasActive(active);
    if (!active) {
      setWantsOriginal(false);
    }
  }
  const shownUri = wantsOriginal ? (originalUri ?? uri) : uri;

  return (
    <View
      aria-hidden={!active}
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
      className="justify-center items-center"
      style={{ width: screenWidth, height: photoHeight }}
    >
      {shownUri ? (
        <ZoomableImage
          uri={shownUri}
          accessibilityLabel={altText}
          setIsZoomed={setIsZoomed}
          onScaleChange={handleScaleChange}
          onSwipe={handleSwipe}
          active={active}
          zoomRef={zoomRef}
        />
      ) : (
        <ImagePlaceholder width={screenWidth} height={photoHeight} borderRadius={0} />
      )}
    </View>
  );
});

const createStyles = memoizeByTheme((theme: AppTheme) =>
  StyleSheet.create({
    // GestureHandlerRootView ignores className. Transparent, so the backdrop
    // fades with the sheet rather than snapping in under it.
    gestureRoot: {
      flex: 1,
    },
    root: {
      flex: 1,
      // An opaque backdrop keeps the inline photo and its caption from showing through.
      backgroundColor: theme.colors.scrim,
    },
    // Only the dynamic background color; static layout moved to className.
    closeButton: {
      backgroundColor: theme.tokens.overlay.media,
    },
    // GalleryFlatList wraps gesture-handler's FlatList, which ignores className.
    list: {
      flex: 1,
    },
  }),
);

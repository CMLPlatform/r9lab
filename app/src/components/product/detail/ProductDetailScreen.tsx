import Head from 'expo-router/head';
import { type ReactNode, useCallback, useRef, useState } from 'react';
import {
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollView,
  StyleSheet,
  type View,
} from 'react-native';
import Animated, { FadeIn, ReduceMotion } from 'react-native-reanimated';
import { AppText } from '@/components/base/AppText';
import { PageHeaderRow } from '@/components/base/PageHeaderRow';
import type { SectionKey } from '@/components/base/SectionNavContext';
import { SectionNavContext } from '@/components/base/SectionNavContext';
import { SectionNavLayout } from '@/components/base/SectionNavLayout';
import ProductDetailsSkeleton from '@/components/product/ProductDetailsSkeleton';
import {
  AmountDraftFlushContext,
  MeasurementDraftChangeContext,
  WeightDraftFlushContext,
} from '@/features/products/amountDraftFlush';
import { productMetaDescription } from '@/features/products/productPageHelpers';
import { useProductFiles } from '@/features/products/useProductFiles';
import type { UseProductFormOptions } from '@/features/products/useProductForm';
import { useProductPageScreen } from '@/features/products/useProductPageScreen';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useSectionNav } from '@/hooks/useSectionNav';
import { isProductNotFoundError } from '@/services/api/products';
import { entityLabelTitle, type Product } from '@/types/Product';
import { ProductPageContent } from './Content';
import { visibleSections } from './content-sections';
import { ProductFabControls } from './FabControls';
import { findingDescription } from './massFieldFeedback';
import { ProductPageErrorState, ProductPageLoadingState } from './States';

function useErrorSummaryPressHandler(
  scrollTo: (key: SectionKey) => void,
  firstErrorSection: SectionKey | undefined,
) {
  return useCallback(
    () => scrollTo(firstErrorSection ?? 'overview'),
    [scrollTo, firstErrorSection],
  );
}

function useFabPressHandler({
  saveAndExit,
  enterEditMode,
  editMode,
}: {
  saveAndExit: () => void;
  enterEditMode: () => void;
  editMode: boolean;
}) {
  return useCallback(() => {
    if (!editMode) {
      enterEditMode();
      return;
    }
    saveAndExit();
  }, [editMode, enterEditMode, saveAndExit]);
}

/** Document title plus the "Saved" live region (always mounted, so the text change announces). */
function DocumentChrome({ product, justSaved }: { product: Product; justSaved: boolean }) {
  return (
    <>
      <Head>
        <title>{`${product.name?.trim() || entityLabelTitle(product)} · R9lab`}</title>
        <meta name="description" content={productMetaDescription(product)} />
      </Head>
      <AppText accessibilityLiveRegion="polite" style={styles.srOnly}>
        {justSaved ? 'Saved' : ''}
      </AppText>
    </>
  );
}

/** Loading/error/unresolved-id states. Not a hook: no hook calls inside. */
function renderScreenGuard({
  screen,
  formOptions,
  theme,
  onRetry,
  onBack,
}: {
  screen: ReturnType<typeof useProductPageScreen>['screen'];
  formOptions: UseProductFormOptions;
  theme: ReturnType<typeof useProductPageScreen>['theme'];
  onRetry: () => void;
  onBack: () => void;
}) {
  if (screen.isLoading) {
    return <ProductPageLoadingState slowLoading={screen.slowLoading} muted={theme.colors.muted} />;
  }

  if (screen.isError) {
    return (
      <ProductPageErrorState
        error={screen.error}
        entityRole={formOptions.role}
        isNotFound={isProductNotFoundError(screen.error)}
        onBack={onBack}
        onRetry={onRetry}
      />
    );
  }

  if (!screen.product.id) {
    return <ProductDetailsSkeleton />;
  }

  return null;
}

const CONTENT_ENTER = FadeIn.duration(200).reduceMotion(ReduceMotion.System);

/**
 * The screen guard, plus whether one has been on screen: content that replaces a
 * skeleton or error fades in rather than cutting; a cached record is simply there.
 */
function useScreenGuard(args: Parameters<typeof renderScreenGuard>[0]) {
  const guard = renderScreenGuard(args);
  const [replacesGuard, setReplacesGuard] = useState(false);
  if (guard && !replacesGuard) setReplacesGuard(true);
  return { guard, replacesGuard };
}

function ContentHandover({ fade, children }: { fade: boolean; children: ReactNode }) {
  return (
    <Animated.View style={styles.fill} entering={fade ? CONTENT_ENTER : undefined}>
      {children}
    </Animated.View>
  );
}

function ProductEditDrafts({
  page,
  children,
}: {
  page: ReturnType<typeof useProductPageScreen>;
  children: ReactNode;
}) {
  return (
    <AmountDraftFlushContext.Provider value={page.amountFlushRef}>
      <WeightDraftFlushContext.Provider value={page.weightFlushRef}>
        <MeasurementDraftChangeContext.Provider value={page.actions.onMeasurementDraftChange}>
          {children}
        </MeasurementDraftChangeContext.Provider>
      </WeightDraftFlushContext.Provider>
    </AmountDraftFlushContext.Provider>
  );
}

export function ProductDetailScreen({ formOptions }: { formOptions: UseProductFormOptions }) {
  const page = useProductPageScreen(formOptions);
  const { theme, screen, editing, streaming, capabilities, actions } = page;
  // Same query ProductFiles reads; here it decides whether the section is offered and empty.
  const { isLab, files: researchFiles } = useProductFiles(screen.product);
  const { isLg } = useBreakpoint();
  const scrollRef = useRef<ScrollView>(null);
  const nav = useSectionNav((y) => scrollRef.current?.scrollTo({ y, animated: true }));
  // One trigger for both dialogs behind "Go Live" (AppDialog's `triggerRef`).
  const goLiveTriggerRef = useRef<View>(null);

  const onPrimaryFabPress = useFabPressHandler({
    saveAndExit: actions.saveAndExit,
    enterEditMode: actions.enterEditMode,
    editMode: editing.editMode,
  });
  const onErrorSummaryPress = useErrorSummaryPressHandler(
    nav.scrollTo,
    editing.validationResult.firstErrorSection,
  );

  const { refetch } = screen;
  const handleRetry = useCallback(() => refetch(), [refetch]);

  // FAB-collapse and scroll-spy share one onScroll.
  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      editing.onScroll(event);
      nav.onScrollSpy(event.nativeEvent.contentOffset.y);
    },
    [editing, nav],
  );

  const { guard, replacesGuard } = useScreenGuard({
    screen,
    formOptions,
    theme,
    onRetry: handleRetry,
    onBack: actions.goBackWithGuards,
  });
  if (guard) return guard;

  // Mirrors ProductVideo's showGoLiveCta/streamingThisProduct so the Media
  // section is not collapsed under an actionable CTA.
  const mediaStreamable =
    capabilities.streamingThisProduct || (capabilities.ownedByMe && capabilities.rpiEnabled);

  const navSections = visibleSections(screen.product, {
    editMode: editing.editMode,
    canEdit: capabilities.canEdit,
    isProductComponent: capabilities.isProductComponent,
    isLab,
    mediaStreamable,
    hasResearchFiles: researchFiles.length > 0,
  });

  const content = (
    <ProductPageContent
      product={screen.product}
      editMode={editing.editMode}
      canEdit={capabilities.canEdit}
      editingOthersProduct={editing.editMode && !capabilities.ownedByMe}
      ownedByMe={capabilities.ownedByMe}
      saveStatus={editing.saveStatus}
      isProductComponent={capabilities.isProductComponent}
      isLab={isLab}
      mediaStreamable={mediaStreamable}
      hasResearchFiles={researchFiles.length > 0}
      scrollRef={scrollRef}
      onScroll={handleScroll}
      // Every field handler the content needs is in `actions`, under the same names.
      {...actions}
      onGoLivePress={streaming.openStreamPicker}
      goLiveTriggerRef={goLiveTriggerRef}
    />
  );

  return (
    <ProductEditDrafts page={page}>
      <SectionNavContext.Provider value={nav}>
        <DocumentChrome product={screen.product} justSaved={editing.justSaved} />
        {/* The stack header is hidden behind TopNav at lg; same title node and back handler in-page. */}
        {isLg ? (
          <PageHeaderRow title={screen.headerTitle} onBack={actions.goBackWithGuards} />
        ) : null}
        <SectionNavLayout
          isLg={isLg}
          navSections={navSections}
          activeKey={nav.activeKey}
          onPressSection={nav.scrollTo}
        >
          <ContentHandover fade={replacesGuard}>{content}</ContentHandover>
        </SectionNavLayout>
        <ProductFabControls
          entityRole={screen.product.role}
          editMode={editing.editMode}
          canModerate={capabilities.canModerate}
          productId={typeof screen.product.id === 'number' ? screen.product.id : undefined}
          productName={screen.product.name ?? ''}
          fabExtended={editing.fabExtended}
          massFeedback={findingDescription(actions.massFindings ?? [])}
          validationError={editing.validationResult.error}
          validationValid={editing.validationResult.isValid}
          errorCount={editing.validationResult.errorCount}
          onErrorSummaryPress={onErrorSummaryPress}
          isSaving={editing.isSaving}
          isPaused={editing.isPaused}
          isDirty={editing.isDirty}
          onPrimaryFabPress={onPrimaryFabPress}
          streamPickerVisible={streaming.streamPickerVisible}
          onDismissStreamPicker={streaming.closeStreamPicker}
          primaryFabIcon={editing.primaryFabIcon}
          streamTriggerRef={goLiveTriggerRef}
        />
      </SectionNavContext.Provider>
    </ProductEditDrafts>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  // Off-canvas for sighted users, present for assistive tech.
  srOnly: { position: 'absolute', width: 1, height: 1, overflow: 'hidden', opacity: 0 },
});

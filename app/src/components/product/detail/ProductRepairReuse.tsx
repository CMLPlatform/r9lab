import {
  focusManager,
  skipToken,
  type UseQueryResult,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type GestureResponderEvent, Platform, View } from 'react-native';
import { AppButton } from '@/components/base/AppButton';
import { AppText } from '@/components/base/AppText';
import { ExternalTextLink } from '@/components/base/ExternalTextLink';
import { PRESS_TINT } from '@/components/base/pressFeedback';
import { SpecFacts } from '@/components/base/SpecFacts';
import { WEB_FOCUS_RING } from '@/constants';
import { getRepairGuides, getRepairOutcomes } from '@/services/api/products';
import type { ApiIfixitGuides, ApiOpenRepairOutcomes } from '@/types/api';
import type { Product } from '@/types/Product';
import { heading, visuallyHidden } from '@/utils/a11y';
import { cn } from '@/utils/cn';

type Source = ApiIfixitGuides['source'];

const count = new Intl.NumberFormat();
const share = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 0 });
const IFIXIT_BACKOFF_MS = 60_000;
const REPAIR_DATA_STALE_MS = 60 * 60 * 1000;

const RESOURCE_LINK = cn(
  'min-h-11 rounded-md py-2.5 text-primary web:wrap-anywhere',
  PRESS_TINT,
  'motion-reduce:transition-none',
  WEB_FOCUS_RING,
);

function percent(part: number, whole: number): string {
  return share.format(whole > 0 ? part / whole : 0);
}

function SourceLine({ source, credit }: { source: Source; credit: string }) {
  return (
    <AppText variant="caption" className="text-muted-foreground">
      {credit}{' '}
      <ExternalTextLink url={source.url} variant="caption" className="text-primary">
        {source.name}
      </ExternalTextLink>
      {source.version ? `, ${source.version}` : ''}. Licence:{' '}
      <ExternalTextLink url={source.licence_url} variant="caption" className="text-primary">
        {source.licence}
      </ExternalTextLink>
      .
    </AppText>
  );
}

function CountList({
  title,
  detail,
  items,
}: {
  title: string;
  detail?: string;
  items: ApiOpenRepairOutcomes['top_barriers'];
}) {
  if (items.length === 0) return null;
  return (
    <View className="w-full max-w-prose gap-1">
      <AppText className="font-semibold" {...heading(4)}>
        {title}
      </AppText>
      {detail ? (
        <AppText variant="caption" className="text-muted-foreground">
          {detail}
        </AppText>
      ) : null}
      <View role="list">
        {items.map((item) => (
          <View
            key={item.label}
            role="listitem"
            className="flex-row items-baseline justify-between gap-4 border-b border-border py-1"
          >
            <AppText className="min-w-0 flex-1">{item.label}</AppText>
            <AppText variant="data" className="shrink-0">
              {count.format(item.count)}
            </AppText>
          </View>
        ))}
      </View>
    </View>
  );
}

function guideMessage(ifixit: ApiIfixitGuides | null | undefined): string {
  if (!ifixit) return 'No iFixit search is available for this record.';
  if (ifixit.status === 'unavailable') {
    return 'iFixit could not be reached just now. You can try the search link directly.';
  }
  if (ifixit.status === 'link_only') return 'Search on iFixit to look for guides for this product.';
  if (ifixit.guides.length === 0) return `No matching iFixit guides for “${ifixit.query}”.`;
  return '';
}

function retryAnnouncement(ifixit: ApiIfixitGuides | null | undefined): string {
  if (ifixit?.status === 'unavailable') return '';
  if (ifixit?.status !== 'available') return guideMessage(ifixit);
  const total = ifixit.guides.length;
  if (total === 0) return 'No matching iFixit guides found.';
  return total === 1
    ? 'Found 1 matching iFixit guide.'
    : `Found ${count.format(total)} matching iFixit guides.`;
}

function useSectionRetry<T>(
  { isFetching, isPaused, refetch }: UseQueryResult<T>,
  canRetry: boolean,
  describeResult: (data: T | undefined) => string,
  busyLabel: string,
  failureLabel: string,
) {
  const retryInFlight = useRef(false);
  const [manualRetry, setManualRetry] = useState(false);
  const [retryFocused, setRetryFocused] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const busy = isFetching || isPaused;
  const retry = useCallback(
    async (event: GestureResponderEvent) => {
      if (!canRetry || busy || retryInFlight.current) return;
      const button =
        Platform.OS === 'web' ? (event.currentTarget as unknown as HTMLElement) : undefined;
      retryInFlight.current = true;
      setManualRetry(true);
      setAnnouncement(busyLabel);
      try {
        const result = await refetch();
        const resolved = result.isSuccess && describeResult(result.data);
        setAnnouncement(resolved || failureLabel);
        // Keep the focused control mounted until recovery can hand focus back
        // to the heading. Do not interrupt someone who moved to another control.
        if (resolved && button && button === document.activeElement) {
          button.closest('[data-repair-section]')?.querySelector('h3')?.focus();
        }
      } finally {
        retryInFlight.current = false;
        setManualRetry(false);
      }
    },
    [busy, busyLabel, canRetry, describeResult, failureLabel, refetch],
  );
  const handleFocus = useCallback(() => setRetryFocused(true), []);
  const handleBlur = useCallback(() => setRetryFocused(false), []);
  return {
    announcement,
    manualRetry,
    showRetry: canRetry || manualRetry || retryFocused,
    button: {
      'aria-busy': isFetching,
      // React Native Web maps aria-disabled on a button to native disabled and
      // blurs it. The press guard handles repeated activation on web.
      disabled: Platform.OS !== 'web' && (!canRetry || busy),
      onPress: retry,
      onFocus: handleFocus,
      onBlur: handleBlur,
    },
  };
}

function RetryStatus({ testID, text }: { testID: string; text: string }) {
  return (
    <View testID={testID} role="status" accessibilityLiveRegion="polite" style={visuallyHidden}>
      <AppText>{text}</AppText>
    </View>
  );
}

function IfixitGuides({ query }: { query: UseQueryResult<ApiIfixitGuides | null> }) {
  const { data: ifixit, isError, isFetching, isPaused } = query;
  const retry = useSectionRetry(
    query,
    ifixit?.status === 'unavailable' || (ifixit === undefined && isError),
    retryAnnouncement,
    'Checking iFixit for matching guides.',
    'Could not reload iFixit guides. Try again.',
  );

  if (ifixit === null && !retry.showRetry && !retry.announcement) return null;

  const message = isPaused
    ? 'iFixit guides will load when you’re back online.'
    : isFetching && (retry.manualRetry || ifixit?.status === 'unavailable')
      ? 'Checking iFixit for matching guides…'
      : isError
        ? ifixit
          ? 'Could not reload iFixit guides. You can try the search link directly.'
          : 'Could not load iFixit guides.'
        : ifixit === undefined
          ? 'Loading iFixit guides…'
          : guideMessage(ifixit);

  return (
    <View
      className="w-full max-w-prose gap-2"
      testID="repair-ifixit"
      {...{ dataSet: { repairSection: true } }}
    >
      <AppText
        variant="heading"
        {...heading(3)}
        tabIndex={Platform.OS === 'web' ? -1 : undefined}
        className="web:scroll-mt-32"
      >
        Repair guides on iFixit
      </AppText>
      <RetryStatus testID="repair-guides-status" text={retry.announcement} />
      {message ? (
        <AppText variant="caption" className="text-muted-foreground">
          {message}
        </AppText>
      ) : null}
      {retry.showRetry ? (
        <AppButton
          variant="outline"
          className="self-start motion-reduce:transition-none"
          {...retry.button}
        >
          Retry iFixit
        </AppButton>
      ) : null}
      {ifixit && ifixit.guides.length > 0 ? (
        <View role="list">
          {ifixit.guides.map((guide) => (
            <View key={guide.url} role="listitem" className="border-b border-border pb-2">
              <ExternalTextLink url={guide.url} className={RESOURCE_LINK}>
                {guide.title}
              </ExternalTextLink>
              <AppText variant="caption" className="text-muted-foreground web:wrap-anywhere">
                {[guide.author ? `By ${guide.author}` : null, guide.difficulty]
                  .filter(Boolean)
                  .join(' · ') || 'iFixit guide'}
              </AppText>
            </View>
          ))}
        </View>
      ) : null}
      {ifixit ? (
        <>
          <ExternalTextLink url={ifixit.search_url} className={RESOURCE_LINK}>
            {`Search iFixit for “${ifixit.query}”`}
          </ExternalTextLink>
          {ifixit.guides.length > 0 ? (
            <SourceLine source={ifixit.source} credit="Guides by their authors on" />
          ) : null}
        </>
      ) : null}
    </View>
  );
}

function OpenRepairOutcomes({ outcomes }: { outcomes: ApiOpenRepairOutcomes }) {
  const { records, fixed, repairable, end_of_life: endOfLife } = outcomes;
  const unknown = records - fixed - repairable - endOfLife;
  return (
    <View className="gap-3">
      <AppText variant="caption" className="max-w-prose text-muted-foreground">
        Records in the Open Repair category “{outcomes.category}”, matched by product type.
      </AppText>
      <SpecFacts
        facts={[
          { label: 'Records', value: count.format(records) },
          { label: 'Fixed', value: percent(fixed, records) },
          { label: 'Repairable', value: percent(repairable, records) },
          { label: 'End of life', value: percent(endOfLife, records) },
          ...(unknown > 0 ? [{ label: 'Unknown outcome', value: percent(unknown, records) }] : []),
        ]}
      />
      <CountList title="Reasons given most often for end of life" items={outcomes.top_barriers} />
      {outcomes.faults ? (
        <CountList
          title="Most frequent coded faults"
          detail={`${outcomes.faults.source}, ${count.format(outcomes.faults.records)} records`}
          items={outcomes.faults.top}
        />
      ) : null}
      {/* CC BY-SA asks for a note that the material was changed: these are derived counts. */}
      <SourceLine source={outcomes.source} credit="Counts computed by R9lab from" />
    </View>
  );
}

function describeOutcomesResult(data: ApiOpenRepairOutcomes | null | undefined): string {
  return data ? 'Repair outcomes loaded.' : 'No repair outcomes matched this product type.';
}

function OutcomesState({ query }: { query: UseQueryResult<ApiOpenRepairOutcomes | null> }) {
  const { data, isError, isPaused, isFetching } = query;
  const retry = useSectionRetry(
    query,
    data === undefined && isError,
    describeOutcomesResult,
    'Loading repair outcomes.',
    'Could not load repair outcomes. Try again.',
  );
  if (data === null && !retry.showRetry && !retry.announcement) return null;

  return (
    <View
      className="gap-3"
      testID={data ? 'repair-open-repair' : undefined}
      {...{ dataSet: { repairSection: true } }}
    >
      <AppText
        variant="heading"
        {...heading(3)}
        tabIndex={Platform.OS === 'web' ? -1 : undefined}
        className="web:scroll-mt-32"
      >
        Repairs of this type at repair events
      </AppText>
      <RetryStatus testID="repair-outcomes-status" text={retry.announcement} />
      {retry.showRetry ? (
        <AppButton
          variant="outline"
          className="self-start motion-reduce:transition-none"
          {...retry.button}
        >
          Retry repair outcomes
        </AppButton>
      ) : null}
      {data ? (
        <OpenRepairOutcomes outcomes={data} />
      ) : (
        <AppText variant="caption" className="text-muted-foreground">
          {data === null
            ? describeOutcomesResult(data)
            : isPaused
              ? 'Repair outcomes will load when you’re back online.'
              : isError && !isFetching
                ? 'Could not load repair outcomes.'
                : 'Loading repair outcomes…'}
        </AppText>
      )}
    </View>
  );
}

function useRepairGuides(id: Product['id'], version: Product['version']) {
  const client = useQueryClient();
  const key = useMemo(() => ['repairGuides', id, version] as const, [id, version]);
  const query = useQuery({
    queryKey: key,
    queryFn: typeof id === 'number' ? ({ signal }) => getRepairGuides(id, signal) : skipToken,
    staleTime: ({ state }) =>
      state.data?.status === 'unavailable' ? IFIXIT_BACKOFF_MS : REPAIR_DATA_STALE_MS,
    refetchInterval: ({ state }) =>
      state.data?.status === 'unavailable' && !state.error ? IFIXIT_BACKOFF_MS : false,
    // The active expiry timer owns guide payloads. Do not keep them after the
    // last reader leaves this record.
    gcTime: 0,
  });
  const { dataUpdatedAt, refetch } = query;
  const hasGuides = Boolean(query.data?.guides.length);
  useEffect(() => {
    if (!hasGuides) return;
    const deadline = dataUpdatedAt + REPAIR_DATA_STALE_MS;
    const expire = () => {
      if (Date.now() < deadline) return;
      const state = client.getQueryState<ApiIfixitGuides | null>(key);
      if (state?.dataUpdatedAt !== dataUpdatedAt || !state.data?.guides.length) return;
      // A stale or failing refetch must not retain an expired guide list. Keep
      // the direct link usable while checking for a fresh provider response.
      client.setQueryData<ApiIfixitGuides>(
        key,
        { ...state.data, status: 'unavailable', guides: [] },
        { updatedAt: dataUpdatedAt },
      );
      void refetch({ cancelRefetch: false });
    };
    const timer = setTimeout(expire, Math.max(0, deadline - Date.now()));
    const unsubscribe = focusManager.subscribe((focused) => {
      if (focused) expire();
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [client, key, dataUpdatedAt, hasGuides, refetch]);

  return query;
}

/**
 * Public repair information about products like this one. The local outcomes
 * and the remote lookup load separately so an iFixit delay cannot hide the counts.
 */
export default function ProductRepairReuse({ product: { id, version } }: { product: Product }) {
  const guides = useRepairGuides(id, version);
  const outcomes = useQuery({
    queryKey: ['repairOutcomes', id, version] as const,
    queryFn: typeof id === 'number' ? ({ signal }) => getRepairOutcomes(id, signal) : skipToken,
    staleTime: REPAIR_DATA_STALE_MS,
  });

  return (
    <View className="gap-6" testID="repair-reuse">
      <AppText variant="caption" className="max-w-prose text-muted-foreground">
        Public information from other sources. It is not part of this record. Your browser contacts
        iFixit only if you open an iFixit link.
      </AppText>
      <Fragment key={`${id}:${version}`}>
        <IfixitGuides query={guides} />
        <OutcomesState query={outcomes} />
      </Fragment>
      {guides.data === null && outcomes.data === null ? (
        <AppText variant="caption">No repair information matched this record.</AppText>
      ) : null}
    </View>
  );
}

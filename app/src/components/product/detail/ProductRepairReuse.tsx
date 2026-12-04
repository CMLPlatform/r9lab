import { useQuery } from '@tanstack/react-query';
import { useCallback } from 'react';
import { View } from 'react-native';
import { AppButton } from '@/components/base/AppButton';
import { AppText } from '@/components/base/AppText';
import { ErrorState } from '@/components/base/ErrorState';
import { ExternalTextLink } from '@/components/base/ExternalTextLink';
import { SpecFacts } from '@/components/base/SpecFacts';
import { getRepairResources } from '@/services/api/products';
import type { ApiRepairResources } from '@/types/api';
import type { Product } from '@/types/Product';
import { heading } from '@/utils/a11y';
import { getErrorMessage } from '@/utils/errors';

type IfixitBlock = NonNullable<ApiRepairResources['ifixit']>;
type OpenRepairBlock = NonNullable<ApiRepairResources['open_repair']>;
type Source = IfixitBlock['source'];

const count = new Intl.NumberFormat();
const share = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 0 });
const IFIXIT_BACKOFF_MS = 60_000;
const REPAIR_RESOURCES_STALE_MS = 60 * 60 * 1000;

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

function CountList({ title, items }: { title: string; items: OpenRepairBlock['top_barriers'] }) {
  if (items.length === 0) return null;
  return (
    <View className="w-full max-w-prose gap-1">
      <AppText variant="label" {...heading(4)}>
        {title}
      </AppText>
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

function IfixitGuides({
  ifixit,
  onRetry,
  retrying,
}: {
  ifixit: IfixitBlock;
  onRetry: () => void;
  retrying: boolean;
}) {
  return (
    <View className="gap-2" testID="repair-ifixit">
      <AppText variant="heading" {...heading(3)}>
        Repair guides on iFixit
      </AppText>
      {ifixit.guides.length > 0 ? (
        <View role="list">
          {ifixit.guides.map((guide) => (
            <View key={guide.url} role="listitem" className="gap-0.5 border-b border-border py-2">
              <ExternalTextLink url={guide.url} className="text-primary">
                {guide.title}
              </ExternalTextLink>
              <AppText variant="caption" className="text-muted-foreground">
                {[guide.author ? `By ${guide.author}` : null, guide.difficulty]
                  .filter(Boolean)
                  .join(' · ') || 'iFixit guide'}
              </AppText>
            </View>
          ))}
        </View>
      ) : (
        <AppText variant="caption">
          {ifixit.available
            ? `No matching iFixit guides for “${ifixit.query}”.`
            : 'iFixit could not be reached just now. You can try the search link directly.'}
        </AppText>
      )}
      <ExternalTextLink url={ifixit.search_url} className="text-primary">
        {`Search iFixit for “${ifixit.query}”`}
      </ExternalTextLink>
      {!ifixit.available ? (
        <AppButton variant="outline" className="self-start" onPress={onRetry} loading={retrying}>
          Retry iFixit
        </AppButton>
      ) : null}
      <SourceLine source={ifixit.source} credit="Guides by their authors on" />
    </View>
  );
}

function OpenRepairOutcomes({ outcomes }: { outcomes: OpenRepairBlock }) {
  const { records, fixed, repairable, end_of_life: endOfLife } = outcomes;
  const unknown = records - fixed - repairable - endOfLife;
  return (
    <View className="gap-3" testID="repair-open-repair">
      <AppText variant="heading" {...heading(3)}>
        Repairs of this type at repair events
      </AppText>
      <AppText variant="caption">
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
          title={`Most frequent coded faults (${outcomes.faults.source}, ${count.format(outcomes.faults.records)} records)`}
          items={outcomes.faults.top}
        />
      ) : null}
      {/* CC BY-SA asks for a note that the material was changed: these are derived counts. */}
      <SourceLine source={outcomes.source} credit="Counts computed by R9lab from" />
    </View>
  );
}

/**
 * Public repair information about products like this one, fetched by R9lab's server.
 * None of it is R9lab data, so every block names its source and licence.
 */
export default function ProductRepairReuse({ product }: { product: Product }) {
  const id = product.id;
  const query = useQuery({
    queryKey: ['repairResources', id, product.version] as const,
    queryFn: () => getRepairResources(id as number),
    enabled: typeof id === 'number',
    staleTime: ({ state }) =>
      state.data?.ifixit?.available === false ? IFIXIT_BACKOFF_MS : REPAIR_RESOURCES_STALE_MS,
    refetchInterval: ({ state }) =>
      state.data?.ifixit?.available === false ? IFIXIT_BACKOFF_MS : false,
  });
  const { refetch } = query;
  const retry = useCallback(() => void refetch(), [refetch]);

  if (query.isError && !query.data) {
    return (
      <ErrorState
        compact
        title="Couldn't load repair information"
        message={getErrorMessage(query.error, 'Check your connection and try again.')}
        onRetry={retry}
      />
    );
  }
  if (!query.data) {
    return (
      <View testID="repair-loading" role="status" accessibilityLiveRegion="polite">
        <AppText variant="caption">
          {query.isPaused
            ? 'Repair information will load when you’re back online.'
            : 'Loading repair information…'}
        </AppText>
      </View>
    );
  }
  const { ifixit, open_repair: openRepair } = query.data;
  return (
    <View className="gap-6" testID="repair-reuse">
      <AppText variant="caption" className="text-muted-foreground">
        Public information about products like this one, from other sources. It is not part of this
        record. R9lab looks it up for you: your browser contacts iFixit only when you open a link.
      </AppText>
      {ifixit ? <IfixitGuides ifixit={ifixit} onRetry={retry} retrying={query.isFetching} /> : null}
      {openRepair ? <OpenRepairOutcomes outcomes={openRepair} /> : null}
      {!ifixit && !openRepair ? (
        <AppText variant="caption">No repair information matched this record.</AppText>
      ) : null}
    </View>
  );
}

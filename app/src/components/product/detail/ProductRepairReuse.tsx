import { useQuery } from '@tanstack/react-query';
import { useCallback } from 'react';
import { View } from 'react-native';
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

function percent(part: number, whole: number): string {
  return `${whole > 0 ? Math.round((part / whole) * 100) : 0}%`;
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
    <View className="gap-1">
      <AppText variant="label" {...heading(3)}>
        {title}
      </AppText>
      {items.map((item) => (
        <View
          key={item.label}
          className="flex-row items-baseline justify-between gap-4 border-b border-border py-1"
        >
          <AppText className="shrink">{item.label}</AppText>
          <AppText variant="data">{item.count.toLocaleString('en')}</AppText>
        </View>
      ))}
    </View>
  );
}

function IfixitGuides({ ifixit }: { ifixit: IfixitBlock }) {
  return (
    <View className="gap-2" testID="repair-ifixit">
      <AppText variant="heading" {...heading(3)}>
        Repair guides on iFixit
      </AppText>
      {ifixit.guides.length > 0 ? (
        <View>
          {ifixit.guides.map((guide) => (
            <View key={guide.url} className="gap-0.5 border-b border-border py-2">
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
            ? `iFixit has no guides for “${ifixit.query}”.`
            : 'iFixit could not be reached just now. The search link still works.'}
        </AppText>
      )}
      <ExternalTextLink url={ifixit.search_url} className="text-primary">
        {`Search iFixit for “${ifixit.query}”`}
      </ExternalTextLink>
      <SourceLine source={ifixit.source} credit="Guides by their authors on" />
    </View>
  );
}

function OpenRepairOutcomes({ outcomes }: { outcomes: OpenRepairBlock }) {
  const { records } = outcomes;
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
          { label: 'Records', value: records.toLocaleString('en') },
          { label: 'Fixed', value: percent(outcomes.fixed, records) },
          { label: 'Repairable', value: percent(outcomes.repairable, records) },
          { label: 'End of life', value: percent(outcomes.end_of_life, records) },
        ]}
      />
      <CountList title="Why repairs ended (end of life)" items={outcomes.top_barriers} />
      {outcomes.faults ? (
        <CountList
          title={`Most frequent coded faults (${outcomes.faults.source}, ${outcomes.faults.records.toLocaleString('en')} records)`}
          items={outcomes.faults.top}
        />
      ) : null}
      <SourceLine source={outcomes.source} credit="Data from" />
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
    staleTime: 60 * 60 * 1000,
  });
  const retry = useCallback(() => void query.refetch(), [query]);

  if (query.isError) {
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
        <AppText variant="caption">Loading repair information…</AppText>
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
      {ifixit ? <IfixitGuides ifixit={ifixit} /> : null}
      {openRepair ? <OpenRepairOutcomes outcomes={openRepair} /> : null}
      {!ifixit && !openRepair ? (
        <AppText variant="caption">
          Add a brand and model or a product type to find repair information.
        </AppText>
      ) : null}
    </View>
  );
}

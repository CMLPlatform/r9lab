import { useQuery } from '@tanstack/react-query';
import { useCallback, useState } from 'react';
import { View } from 'react-native';
import { AppText } from '@/components/base/AppText';
import { DisclosureRow } from '@/components/base/DisclosureRow';
import { ErrorState } from '@/components/base/ErrorState';
import { Icon } from '@/components/base/Icon';
import { massCheckQueryOptions } from '@/features/products/queries';
import { useAppTheme } from '@/theme/appThemeContext';
import type { ApiMassCheck, ApiMassFinding } from '@/types/api';
import { heading } from '@/utils/a11y';

const grams = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
// Start with a short list so the most urgent findings stay visible.
const SHOWN_FINDINGS = 6;

const SEVERITY_LABEL: Record<ApiMassFinding['severity'], string> = {
  error: 'Impossible',
  warning: 'Check',
  info: 'Note',
};

function summaryLine(check: ApiMassCheck): string {
  if (check.recorded_g == null) return 'No recorded weight to check the parts against.';
  const recorded = `Recorded ${grams.format(check.recorded_g)} g`;
  if (check.parts_g == null) return `${recorded}. No parts total is available.`;
  if (check.parts_missing > 0) {
    if (check.parts_g === 0) return `${recorded}. No part weights were recorded.`;
    const missing = `${check.parts_missing} ${check.parts_missing === 1 ? 'part has' : 'parts have'} no weight`;
    return `${recorded}. Weighed parts add up to ${grams.format(check.parts_g)} g. ${missing}.`;
  }
  const parts = `parts add up to ${grams.format(check.parts_g)} g`;
  const gap =
    check.gap_g == null || check.gap_g === 0
      ? ''
      : check.gap_g > 0
        ? `, ${grams.format(check.gap_g)} g not accounted for`
        : `, ${grams.format(-check.gap_g)} g more than recorded`;
  return `${recorded}; ${parts}${gap}.`;
}

/** Recorded and component weights, with an expandable list of findings for the whole tree. */
export function MassCheckSummary({ productId }: { productId: number }) {
  const { data: check, isError, isPaused, refetch } = useQuery(massCheckQueryOptions(productId));
  const retry = useCallback(() => void refetch(), [refetch]);

  return (
    <View testID="mass-check-summary" className="mt-3 mb-2 gap-1.5">
      <AppText variant="body" {...heading(3)} className="font-semibold">
        Mass check
      </AppText>
      {check ? (
        <MassCheckResults key={productId} check={check} />
      ) : isError && !isPaused ? (
        <ErrorState
          compact
          message="Couldn’t load the mass check. Try again."
          actionLabel="Retry mass check"
          onRetry={retry}
        />
      ) : (
        <View role="status" accessibilityLiveRegion="polite">
          <AppText variant="caption" className="text-muted-foreground">
            {isPaused ? 'Mass check will run when you’re back online.' : 'Checking weights…'}
          </AppText>
        </View>
      )}
    </View>
  );
}

function MassCheckResults({ check }: { check: ApiMassCheck }) {
  const theme = useAppTheme();
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((current) => !current), []);
  const ordered = [...check.findings].sort((a, b) => findingPriority(a) - findingPriority(b));
  const actionable = ordered.filter((finding) => finding.severity !== 'info');
  const listed = expanded ? ordered : actionable.slice(0, SHOWN_FINDINGS);
  const notes = ordered.length - actionable.length;
  const canCompare = (check.recorded_g ?? 0) > 0 && (check.parts_g ?? 0) > 0;
  return (
    <>
      <AppText variant="caption">{summaryLine(check)}</AppText>
      {actionable.length === 0 && canCompare ? (
        <AppText variant="caption" className="text-muted-foreground">
          No issues found in the weights checked.
        </AppText>
      ) : null}
      {!expanded && notes > 0 ? (
        <AppText variant="caption" className="text-muted-foreground">
          {notes} {notes === 1 ? 'note' : 'notes'} from the check.
        </AppText>
      ) : null}
      {ordered.length > Math.min(actionable.length, SHOWN_FINDINGS) ? (
        <DisclosureRow
          label={
            expanded
              ? 'Show fewer findings'
              : `Show all ${ordered.length} ${ordered.length === 1 ? 'finding' : 'findings'}`
          }
          expanded={expanded}
          onPress={toggle}
        />
      ) : null}
      {listed.length > 0 ? (
        <View role="list" className="gap-1">
          {listed.map((finding, index) => (
            <View
              // biome-ignore lint/suspicious/noArrayIndexKey: one node can have repeated findings from identical material rows.
              key={`${finding.rule}-${finding.node_id}-${index}`}
              role="listitem"
              className="flex-row gap-2"
            >
              <View className="pt-0.5">
                <Icon
                  name={finding.severity === 'error' ? 'circle-alert' : 'info'}
                  size="sm"
                  color={
                    finding.severity === 'error' && !finding.confirmed
                      ? theme.colors.error
                      : theme.colors.mutedForeground
                  }
                />
              </View>
              <AppText variant="caption" className="flex-1">
                <AppText variant="caption" className="font-semibold">
                  {SEVERITY_LABEL[finding.severity]}
                  {finding.confirmed ? ' (marked as checked)' : ''}:{' '}
                </AppText>
                {finding.node_name ? `${finding.node_name}: ` : ''}
                {finding.message}
              </AppText>
            </View>
          ))}
        </View>
      ) : null}
    </>
  );
}

function findingPriority(finding: ApiMassFinding): number {
  if (finding.severity === 'error' && !finding.confirmed) return 0;
  return finding.severity === 'info' ? 2 : 1;
}

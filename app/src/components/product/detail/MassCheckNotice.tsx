import { View } from 'react-native';
import { AppText } from '@/components/base/AppText';
import { Icon } from '@/components/base/Icon';
import { Switch } from '@/components/base/ui/switch';
import type { InlineMassFinding } from '@/features/products/massCheck';
import { useAppTheme } from '@/theme/appThemeContext';

const grams = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });

const LEAD: Record<InlineMassFinding['severity'], string> = {
  error: 'Check this weight.',
  warning: 'Possible slip.',
  info: 'Note.',
};

/**
 * The mass checks on a weight or amount being edited, under its field. An error holds the
 * save back until the value changes or the switch says it is right; a warning only asks.
 * Severity is in the words and the icon, not only the colour.
 */
export function MassCheckNotice({
  findings,
  confirmed,
  onConfirm,
}: {
  findings: InlineMassFinding[];
  confirmed: boolean;
  /** Absent outside edit mode: the notice shows, the switch does not. */
  onConfirm?: (confirmed: boolean) => void;
}) {
  const theme = useAppTheme();
  if (findings.length === 0) return null;
  const hasError = findings.some((finding) => finding.severity === 'error');
  const confirmLabel = findings.some((finding) => finding.field === 'amountInParent')
    ? 'The weight and amount are right'
    : 'This weight is right';
  const color = hasError && !confirmed ? theme.colors.error : theme.colors.mutedForeground;

  return (
    <View
      testID="mass-check-notice"
      className="mb-2 gap-1.5 rounded-md border border-border px-3 py-2"
    >
      {findings.map((finding) => (
        <View
          key={`${finding.rule}:${finding.message}`}
          className="flex-row gap-2"
          accessibilityLiveRegion="polite"
        >
          <View className="pt-0.5">
            <Icon
              name={finding.severity === 'error' ? 'circle-alert' : 'info'}
              size="sm"
              color={color}
            />
          </View>
          <AppText variant="caption" className="flex-1">
            <AppText variant="caption" className="font-semibold">
              {finding.severity === 'error' && finding.field === 'amountInParent'
                ? 'Check the amount or weight.'
                : LEAD[finding.severity]}{' '}
            </AppText>
            {finding.message}
            {finding.suggestedG === undefined
              ? ''
              : ` ${grams.format(finding.suggestedG)} g would fit: a decimal slip?`}
          </AppText>
        </View>
      ))}
      {onConfirm ? (
        <View className="min-h-11 flex-row items-center justify-between gap-3">
          <AppText variant="caption" className="flex-1">
            {confirmLabel}. {hasError ? 'Saves the entry and marks it as checked.' : ''}
          </AppText>
          <Switch
            checked={confirmed}
            onCheckedChange={onConfirm}
            accessibilityLabel={confirmLabel}
            accessibilityHint="Records that you checked this weight against the mass checks"
          />
        </View>
      ) : null}
    </View>
  );
}

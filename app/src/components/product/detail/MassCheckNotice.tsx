import { View } from 'react-native';
import { AppText } from '@/components/base/AppText';
import { Icon } from '@/components/base/Icon';
import { Switch } from '@/components/base/ui/switch';
import { useAppTheme } from '@/theme/appThemeContext';
import { findingDetail, findingLead, type MassFieldFeedback } from './massFieldFeedback';

/** Inline recovery for the field described by these findings; the save bar announces changes. */
export function MassCheckNotice({
  descriptionId,
  findings,
  blocked,
  confirmed,
  confirmLabel,
  onConfirm,
}: MassFieldFeedback & { descriptionId: string }) {
  const theme = useAppTheme();
  return (
    <View
      testID="mass-check-notice"
      className="mb-2 gap-1.5 rounded-md border border-border px-3 py-2"
    >
      <View nativeID={descriptionId} className="gap-1">
        {findings.map((finding) => (
          <View key={`${finding.rule}:${finding.message}`} className="flex-row gap-2">
            <View aria-hidden className="pt-0.5">
              <Icon
                name={finding.severity === 'error' ? 'circle-alert' : 'info'}
                size="sm"
                color={
                  blocked && finding.severity === 'error'
                    ? theme.colors.error
                    : theme.colors.mutedForeground
                }
              />
            </View>
            <AppText variant="caption" className="flex-1">
              <AppText variant="caption" className="font-semibold">
                {findingLead(finding)}
              </AppText>
              {findingDetail(finding)}
            </AppText>
          </View>
        ))}
      </View>
      {onConfirm ? (
        <View className="min-h-11 flex-row items-center justify-between gap-3">
          <View className="flex-1">
            <AppText variant="label">{confirmLabel}</AppText>
            <AppText variant="caption" className="text-muted-foreground">
              Saves these values. The finding stays in the mass check.
            </AppText>
          </View>
          <Switch
            checked={confirmed}
            onCheckedChange={onConfirm}
            accessibilityLabel={confirmLabel}
            accessibilityHint="Saves these values. The finding stays in the mass check."
          />
        </View>
      ) : null}
    </View>
  );
}

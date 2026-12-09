import { onlineManager } from '@tanstack/react-query';
import { useEffect, useSyncExternalStore } from 'react';
import { AccessibilityInfo, Platform, View } from 'react-native';
import Animated, { FadeInDown, FadeOutUp, ReduceMotion } from 'react-native-reanimated';
import { AppButton } from './AppButton';
import { AppText } from './AppText';

const OFFLINE_MESSAGE = "Offline. Your captures will send when you're back online";
const SESSION_MESSAGE = 'Your saves are queued until the app can confirm your session.';

/** Show why saves are waiting and offer a retry when the connection is back. */
export function OfflineBanner({
  retrySession,
  checkingSession = false,
  hasQueuedSaves = false,
}: {
  retrySession?: () => void;
  checkingSession?: boolean;
  hasQueuedSaves?: boolean;
}) {
  const isOnline = useSyncExternalStore(
    (cb) => onlineManager.subscribe(cb),
    () => onlineManager.isOnline(),
    () => true,
  );

  const showSession = isOnline && (retrySession || checkingSession);
  const message = isOnline
    ? showSession &&
      (checkingSession
        ? 'Checking your session…'
        : hasQueuedSaves
          ? SESSION_MESSAGE
          : 'Could not confirm your session.')
    : OFFLINE_MESSAGE;
  // VoiceOver ignores accessibilityLiveRegion; announce explicitly.
  useEffect(() => {
    if (message && Platform.OS === 'ios') AccessibilityInfo.announceForAccessibility(message);
  }, [message]);

  // The region stays mounted while online: assistive tech only announces
  // changes to a region it has already seen.
  return (
    <View testID="offline-live-region" role="status" accessibilityLiveRegion="polite">
      {message ? (
        <Animated.View
          entering={FadeInDown.duration(200).reduceMotion(ReduceMotion.System)}
          exiting={FadeOutUp.duration(150).reduceMotion(ReduceMotion.System)}
        >
          <View className="flex-row flex-wrap items-center justify-center gap-x-3 border-b border-border bg-muted px-4 py-1.5">
            <AppText variant="caption" className="text-muted-foreground">
              {message}
            </AppText>
            {showSession ? (
              <AppButton
                variant="ghost"
                aria-busy={checkingSession}
                onPress={checkingSession ? undefined : retrySession}
              >
                Retry session
              </AppButton>
            ) : null}
          </View>
        </Animated.View>
      ) : null}
    </View>
  );
}

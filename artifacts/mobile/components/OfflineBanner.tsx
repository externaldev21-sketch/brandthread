/**
 * OfflineBanner — a small, solid pill shown ONLY while the device is actually
 * offline (hooks/useIsOffline). It floats just above the tab bar, centred and
 * only as wide as its text, so it never shifts layout and never covers a
 * header, a title or a filter row (the old full-width strip under the header
 * covered Discover's filter tabs). It auto-dismisses when the connection
 * returns. "Retry" re-checks connectivity
 * and re-runs the currently failed reads (lib/networkNotice.ts retry
 * registry + any errored TanStack queries).
 *
 * The same pill says "Slow connection" (no Retry: the request is still
 * running) once an ordinary read has been in flight for 8s while online
 * (lib/requestResilience.ts), and goes away when that read settles.
 *
 * Distinct from the intentionally-empty NetworkNoticeBanner: that one reacted
 * to page-read failures (incl. server 5xx); this never does.
 */
import React, { useCallback, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { Icon } from '@/components/ui/Icon';
import { useAppTheme } from '@/contexts/AppThemeContext';
import { useBuyerTabBarInset } from '@/components/buyer-nav/buyerTabBarMetrics';
import { recheckConnectivity, useIsOffline } from '@/hooks/useIsOffline';
import { PressableScale } from '@/components/BrandthreadUI';
import { queryClient } from '@/lib/queryClient';
import { retryNetworkNotice } from '@/lib/networkNotice';
import { slowRequests } from '@/lib/requestResilience';
import { FONT } from '@/lib/theme';
import { TYPE_SCALE } from '@/constants/typography';
import { SPACING } from '@/constants/spacing';
import { radius } from '@/constants/radii';

export default function OfflineBanner() {
  const offline = useIsOffline();
  const slow = useSyncExternalStore(slowRequests.subscribe, slowRequests.isSlow, slowRequests.isSlow);
  const { theme } = useAppTheme();
  const bottom = useBuyerTabBarInset() + BAR_GAP;
  const [retrying, setRetrying] = useState(false);

  const onRetry = useCallback(async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      const stillOffline = await recheckConnectivity();
      if (!stillOffline) {
        await Promise.allSettled([
          retryNetworkNotice(),
          queryClient.refetchQueries({ predicate: (q) => q.state.status === 'error' }),
        ]);
      }
    } finally {
      setRetrying(false);
    }
  }, [retrying]);

  if (!offline && slow) {
    return (
      <View pointerEvents="none" style={[styles.wrap, { bottom }]}>
        <View
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          testID="slow-connection-banner"
          style={[styles.pill, { backgroundColor: theme.card, borderColor: theme.border }]}
        >
          <Icon name="wifi" size={14} color={theme.text} />
          <Text style={[TYPE_SCALE.footnote, styles.text, { color: theme.text }]} numberOfLines={1}>
            Slow connection
          </Text>
        </View>
      </View>
    );
  }

  if (!offline) return null;

  return (
    <View pointerEvents="box-none" style={[styles.wrap, { bottom }]}>
      <View
        accessibilityRole="alert"
        accessibilityLiveRegion="polite"
        testID="offline-banner"
        style={[styles.pill, { backgroundColor: theme.card, borderColor: theme.border }]}
      >
        <Icon name="wifi-off" size={14} color={theme.text} />
        <Text style={[TYPE_SCALE.footnote, styles.text, { color: theme.text }]} numberOfLines={1}>
          You're offline
        </Text>
        <PressableScale
          onPress={onRetry}
          accessibilityRole="button"
          accessibilityLabel="Retry"
          testID="offline-banner-retry"
          noMinHeight
          style={styles.retry}
        >
          {retrying ? (
            <ActivityIndicator size="small" color={theme.muted} />
          ) : (
            <Text style={[TYPE_SCALE.footnote, styles.retryText, { color: theme.text }]}>Retry</Text>
          )}
        </PressableScale>
      </View>
    </View>
  );
}

// Gap between the pill and the top of the tab bar's own clearance.
const BAR_GAP = 8;

const styles = StyleSheet.create({
  wrap: { position: 'absolute', left: 0, right: 0, alignItems: 'center', zIndex: 1000, elevation: 1000 },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.xs,
    justifyContent: 'center',
    height: 36,
    paddingHorizontal: SPACING.md,
    borderRadius: radius.md,
    borderCurve: 'continuous',
    borderWidth: 1,
  },
  text: { fontFamily: FONT.medium },
  retry: { paddingHorizontal: SPACING.xs, minWidth: 44, alignItems: 'center', justifyContent: 'center' },
  retryText: { fontFamily: FONT.semibold },
});

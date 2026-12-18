/**
 * OfflineBanner — shows no "You're offline" notice at all (Dev's rule: never
 * an offline pop-up). When the device is offline, each screen's own inline
 * "Couldn't load … Retry" state is the only thing the user sees.
 *
 * What remains is the small "Slow connection" pill: it appears once an
 * ordinary read has been in flight for 8s while online
 * (lib/requestResilience.ts) and goes away when that read settles. It floats
 * just above the tab bar, centred and only as wide as its text, so it never
 * shifts layout and never covers a header, a title or a filter row.
 */
import React, { useSyncExternalStore } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Icon } from '@/components/ui/Icon';
import { useAppTheme } from '@/contexts/AppThemeContext';
import { useBuyerTabBarInset } from '@/components/buyer-nav/buyerTabBarMetrics';
import { useIsOffline } from '@/hooks/useIsOffline';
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

  if (offline || !slow) return null;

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
});

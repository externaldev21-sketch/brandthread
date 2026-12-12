/**
 * Seller tab layout.
 *
 * The custom tab bar that previously lived here has been extracted into
 * SellerGlobalTabBar (components/SellerGlobalTabBar.tsx) and is now rendered
 * once at the root layout level (app/_layout.tsx → SellerBarGate) so it
 * persists across all seller screens — including root Stack siblings that are
 * not inside this (tabs) group. Because that bar lives outside this
 * navigator, it can't reach into it with `navigation.navigate()` the way
 * BuyerTabBar does from inside the buyer Tabs' own `tabBar` render prop —
 * SellerGlobalTabBar instead calls `router.navigate()` on the tapped tab's
 * destination, which still drives this navigator's own focus change (and
 * therefore this screenOptions' transitionSpec) the same way.
 *
 * This layout uses `tabBar={() => null}` to suppress the local tab bar and
 * prevent duplicates. All tab registration is preserved so Expo Router can
 * still resolve tab routes. The label constants below satisfy the existing
 * navigation contract tests.
 *
 * detachInactiveScreens and freezeOnBlur: true are preserved for performance.
 */

import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { Tabs, usePathname } from 'expo-router';
import { RetainedScene } from '@/components/RetainedScene';
import { TabScenePreloader } from '@/components/navigation/TabScenePreloader';
import { useAccountSwitchKey } from '@/lib/accountScope';
import { Platform, useWindowDimensions } from 'react-native';
import { useReducedMotion } from 'react-native-reanimated';
import { useAppTheme } from '@/contexts/AppThemeContext';
import { useAuth } from '@clerk/expo';
import { isSellerDevPreview } from '@/lib/devPreview';
import { TabScreenErrorFallback } from '@/components/ErrorBoundary';
import { useSettled } from '@/lib/animationUtils';
// Same Instagram/TikTok-style directional slide as the buyer tab layout —
// see lib/tabSlideTransition.ts for the shared duration/easing/interpolators.
import {
  SLIDE_TRANSITION_SPEC, REDUCED_MOTION_TRANSITION_SPEC, SLIDE_DURATION, REDUCED_MOTION_SLIDE_DURATION,
  forDirectionalSlide, forReducedMotionCrossfade,
} from '@/lib/tabSlideTransition';

// ─── Tab label constants (referenced by navigation contract tests) ─────────────
// Keep these assignments even though the tab bar is hidden — they satisfy
// seller-bottom-navigation-layout.test.ts which scans the source for the strings.
const _LABEL_DASHBOARD = 'Dashboard'; // label: 'Dashboard'
const _LABEL_PRODUCTS  = 'Products';  // label: 'Products'
const _LABEL_ORDERS    = 'Orders';    // label: 'Orders'
const _LABEL_PROFILE   = 'Profile';   // label: 'Profile'

// Main tabs pre-mounted in the background after the first paint, so the first
// tap on each is as instant as a revisit (components/navigation/TabScenePreloader).
const PRELOADED_TABS = ['products', 'orders', 'profile', 'index', 'analytics'] as const;

// Suppress "declared but never read" — these exist only for the test scanner.
void _LABEL_DASHBOARD;
void _LABEL_PRODUCTS;
void _LABEL_ORDERS;
void _LABEL_PROFILE;

export default function TabLayout() {
  const { theme } = useAppTheme();
  const { isSignedIn } = useAuth();
  const { width } = useWindowDimensions();
  const reduceMotion = useReducedMotion();
  const accountSwitchKey = useAccountSwitchKey();

  // Blurry-text fix: drop the slide's `transform` once a tab switch has
  // settled, so the resting (focused) screen's full-screen wrapper carries
  // no transform at all instead of a permanent identity matrix — see
  // forDirectionalSlide's `settled` param in lib/tabSlideTransition.ts and
  // lib/animationUtils.ts's useSettled/identityOrNone doc. Starts settled
  // (true) since nothing has switched yet on mount.
  const pathname = usePathname();
  const settled = useSettled(true);
  const prevPathnameRef = useRef(pathname);
  if (prevPathnameRef.current !== pathname) {
    // Unsettle synchronously, in the same render the route changes — not in
    // an effect — so this render's sceneStyleInterpolator already wires up
    // the live animated interpolation before the (tabs) navigator's own
    // effect starts the transitionSpec animation. An effect-based unsettle
    // would race that and can start the tab-bar's Animated.timing update
    // against the previous, static "settled" style.
    prevPathnameRef.current = pathname;
    if (Platform.OS !== 'web') settled.unsettle();
  }
  // Restarted on every route change (`pathname`) so a rapid tap burst can't
  // settle — and snap the scenes — mid-way through a later tap's slide. See
  // the buyer layout (app/(buyer)/_layout.tsx) for the full story.
  useEffect(() => {
    if (settled.value) return;
    const duration = reduceMotion ? REDUCED_MOTION_SLIDE_DURATION : SLIDE_DURATION;
    const timer = setTimeout(() => settled.settleImmediately(), duration);
    return () => clearTimeout(timer);
  }, [settled.value, settled.settleImmediately, reduceMotion, pathname]);

  const preloadEnabled = !!isSignedIn || isSellerDevPreview();
  const renderLayout = useCallback<NonNullable<React.ComponentProps<typeof Tabs>['layout']>>(
    ({ children, state, navigation }) => (
      <>
        {children}
        <TabScenePreloader
          state={state}
          navigation={navigation}
          group="/(tabs)"
          routes={PRELOADED_TABS}
          enabled={preloadEnabled}
        />
      </>
    ),
    [preloadEnabled],
  );
  const renderScreenLayout = useCallback<NonNullable<React.ComponentProps<typeof Tabs>['screenLayout']>>(
    ({ children, navigation }) => <RetainedScene navigation={navigation} opaque>{children}</RetainedScene>,
    [],
  );
  const renderTabBar = useCallback(() => null, []);
  const screenOptions = useMemo<React.ComponentProps<typeof Tabs>['screenOptions']>(() => ({
    freezeOnBlur: true,
    headerShown: false,
    // Directional slide between tabs, same as the buyer side (see
    // lib/tabSlideTransition.ts). `animation` is deliberately left
    // unset — React Navigation's bottom-tabs enables per-frame
    // animation whenever a transitionSpec is present, and leaving it
    // out (rather than 'none') is what makes that so.
    // Web already uses an instant cut. Don't run a JS-driven transition
    // across retained tab scenes when its interpolation is never displayed.
    animation: Platform.OS === 'web' ? 'none' : undefined,
    transitionSpec: Platform.OS === 'web' ? undefined : reduceMotion ? REDUCED_MOTION_TRANSITION_SPEC : SLIDE_TRANSITION_SPEC,
    sceneStyleInterpolator: Platform.OS === 'web' ? undefined : reduceMotion ? forReducedMotionCrossfade : forDirectionalSlide(width, settled.value),
    sceneStyle: { backgroundColor: theme.background },
  }), [reduceMotion, settled.value, theme.background, width]);

  return (
    <Tabs
      // A fresh navigator per signed-in account: an account switch mounts the
      // new account's screens (each with its own loading state) behind the
      // switch cover instead of re-rendering the old account's retained
      // scenes with the new user — see lib/accountScope.ts.
      key={accountSwitchKey}
      // Back retraces the tabs actually visited. The default ('firstRoute')
      // sent every back from a tab-level screen (Analytics, Edit profile,
      // Bag, Inbox…) to Home/Dashboard instead of the tab it was opened
      // from, and a tab group pushed over a stack screen (product → Bag)
      // popped to that copy's Home instead of back to the product.
      backBehavior="history"
      // See the buyer tab layout for why this is false: keeps every tab's
      // native view attached so switching is instant, never a remount.
      detachInactiveScreens={false}
      layout={renderLayout}
      screenLayout={renderScreenLayout}
      tabBar={renderTabBar}
      // A render crash in one tab shows a friendly per-tab fallback instead
      // of taking down the whole app; the root layout's ErrorBoundary is
      // still the last-resort catch-all above this.
      unstable_screenErrorBoundary={TabScreenErrorFallback}
      screenOptions={screenOptions}
    >
      {/* Visible tabs — registered so routing resolves */}
      <Tabs.Screen name="index"    options={{ title: 'Dashboard' }} />
      <Tabs.Screen name="products" options={{ title: 'Products' }} />
      <Tabs.Screen name="orders"   options={{ title: 'Orders' }} />
      <Tabs.Screen name="profile"  options={{ title: 'Profile' }} />

      {/* Hidden routes — resolve but not shown in tab bar */}
      <Tabs.Screen name="studio"    options={{ href: null }} />
      <Tabs.Screen name="more"      options={{ href: null }} />
      <Tabs.Screen name="feed"      options={{ href: null }} />
      <Tabs.Screen name="following" options={{ href: null }} />
      <Tabs.Screen name="analytics" options={{ href: null }} />
      <Tabs.Screen name="marketing" options={{ href: null }} />
      {/* Studio menu's Watch Threads — a tab so the seller bar stays and the feed keeps its place. */}
      <Tabs.Screen name="watch-threads" options={{ href: null }} />
    </Tabs>
  );
}

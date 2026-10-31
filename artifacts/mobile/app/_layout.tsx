import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getIconFontBootReady, getIconFontServerReady, subscribeIconFonts } from '@/lib/iconFonts';
import { AffiliateRefCapture } from '@/components/AffiliateRefCapture';
import { PersistQueryClientProvider } from '@tanstack/react-query-persist-client';
import { queryClient, queryPersister, setQueryKeyScope } from '@/lib/queryClient';
import { markAccountScope } from '@/lib/accountScope';
import { warmBuyerTabs, warmSellerTabs } from '@/lib/appStartPrefetch';
import { recordNavigationStart, recordShellInteractive } from '@/lib/perf';
import { focusedNavigationKey, markNavigationCommit, markNavigationDispatch, markNavigationInput } from '@/lib/navigation/navigationTrace';
import { RetainedScene } from '@/components/RetainedScene';
import { prefetchRouteCode, scheduleRouteWarmup } from '@/lib/navigation/routeWarmup';
import { noteTouchEnd, noteTouchStart } from '@/lib/navigation/inputActivity';
import { PerfOverlay } from '@/components/dev/PerfOverlay';
import { isBuyerBrowseRoute, safeReturnTo } from '@/lib/guestRoutes';
import { GuestRouteBoundary } from '@/components/GuestRouteBoundary';
import { runAfterFirstPaint } from '@/lib/deferStartup';
import { webAppPathname } from '@/lib/webAppPathname';
import { isAccessCleared } from '@/lib/accessGate';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { KeyboardProvider } from '@/components/KeyboardProviderCompat';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { ErrorBoundary, ScreenErrorFallback } from '@/components/ErrorBoundary';
import { goBackOr } from '@/lib/navigation/goBackOr';
import { shouldReopenStudioMenu } from '@/lib/navigation/studioReturn';
import { setStudioMenuOpen } from '@/lib/navigation/studioMenuOpen';
import { isBuyerDevPreview, isProductionPreviewHost, isSellerDevPreview } from '@/lib/devPreview';
import { NAVIGATION_ISOLATION_TEST } from '@/lib/buildFlags';
import { AppState, InteractionManager, Keyboard, Platform, Pressable, Text, View, StatusBar } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import * as SystemUI from 'expo-system-ui';
import * as NavigationBar from 'expo-navigation-bar';
import {
  DarkTheme, Stack, ThemeProvider as NavigationThemeProvider,
  useGlobalSearchParams, usePathname, useRootNavigationState, useRouter, useSegments,
  router as globalRouter,
} from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { ClerkProvider, ClerkLoaded, ClerkLoading, useAuth, useSessionList, useUser } from '@clerk/expo';
import { tokenCache } from '@/lib/tokenCache';
import { AppSettingsEffects } from '@/components/AppSettingsEffects';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { flushPendingBuyerOnboardingSync } from '@/lib/buyerOnboardingSync';
import { flushPendingBuyerSurvey } from '@/lib/onboardingSurvey';
import { RoleProvider, useRole } from '@/contexts/RoleContext';
import { QuickAccountSwitchProvider } from '@/contexts/QuickAccountSwitchContext';
import { ThreadPullProvider } from '@/contexts/ThreadPullTransitionContext';
import { AppThemeProvider, useAppTheme, peekPersistedTheme } from '@/contexts/AppThemeContext';
import { DisplayPrefsProvider } from '@/contexts/DisplayPrefsContext';
import { PrimaryButton } from '@/components/BrandthreadUI';
import { AppIconProvider } from '@/contexts/AppIconContext';
import BootScreen from '@/components/BootScreen';
import ClerkBootGate from '@/components/ClerkBootGate';
import { ClerkLoadErrorBoundary } from '@/components/ClerkLoadErrorBoundary';
import AppIntroSplash from '@/components/splash/AppIntroSplash';
import * as Notifications from 'expo-notifications';
import { configureServices } from '@/lib/serviceConfig';
import { startEngagementRetryFallback } from '@/lib/engagementRetryFallback';
import {
  clearApiCache,
  configureApi,
  setStoreContext,
  subscribeStoreContext,
  storeContextStorageKey,
  useApi,
} from '@/lib/api';
import { clearSocialCache, hydrateMyProfileFromAccount, initSocialService, socialKeysForUser } from '@/services/socialService';
import { setAccountStorageScope } from '@/lib/accountStorage';
import { clearCartCache, initCartService } from '@/services/cartService';
import { initDesignService, markDesignIdentityResolved } from '@/services/designService';
import { initProductService } from '@/services/productService';
import { adoptGuestCart, flushDirtyCart } from '@/services/cartService';
import { initOrderService } from '@/services/orderService';
import { initAnalyticsService } from '@/services/analyticsService';
import { hydratePersistedTabData, initTabDataCache } from '@/lib/tabDataCache';
import { clearSiriSalesSnapshot } from '@/lib/siriSalesSnapshot';
import { initFeedPostsCache } from '@/lib/feedPostsCache';
import { initEngagementRetryQueue } from '@/lib/engagementRetryQueue';
import { clearUserLocalData } from '@/lib/userLocalData';
import { startOfflineSync } from '@/lib/offlineSync';
import { cacheStamp } from '@/lib/cacheVersion';
import { invalidatePlanCache } from '@/hooks/useSubscriptionPlan';
import { initBuyerProfile } from '@/lib/buyerProfile';
import { WebAppShell } from '@/components/web/WebAppShell';
import { PhoneFrameSafeArea } from '@/components/web/PhoneFrameSafeArea';
import { DesktopShell } from '@/components/web/DesktopShell';
import { useIsDesktopWeb } from '@/components/web/DesktopShellContext';
import StoreContextBanner from '@/components/StoreContextBanner';
import PackerRouteGuard from '@/components/PackerRouteGuard';
import NetworkNoticeBanner from '@/components/NetworkNoticeBanner';
import OfflineBanner from '@/components/OfflineBanner';
import { dismissNetworkNotice } from '@/lib/networkNotice';
import { RevenueCatProvider } from '@/lib/revenueCat';
import { registerGrantedPushToken, setSignedInAccountIds } from '@/lib/contextualPushPermission';
import { FeatureFlagProvider, FeatureFlagKey, useFeatureFlags } from '@/contexts/FeatureFlagContext';
import { SharedPhotoOverlay } from '@/components/sharedPhoto/SharedPhotoOverlay';
import { PhotoZoomHost } from '@/components/media/PhotoZoomHost';
import { UndoToastProvider } from '@/components/BrandthreadUI';
import { CallSessionProvider } from '@/lib/calls/CallSessionContext';
import { FirstRunTipsProvider } from '@/contexts/FirstRunTipsContext';
import { WhatsNewHost } from '@/components/whats-new/WhatsNewHost';
import { ReportSheetProvider } from '@/components/safety/ReportSheet';
import { GlobalCallOverlay } from '@/components/calls/GlobalCallOverlay';
import { SaveHeartHost } from '@/components/SaveHeartHost';
import { ShareStoreSheetHost } from '@/components/store/ShareStoreSheetHost';
import { CelebrationHost } from '@/components/thread-cash/CelebrationHost';
import { CookieConsentProvider } from '@/contexts/CookieConsentContext';
import { configureNotificationAccountSwitcher, createNotificationResponseHandler } from '@/lib/notificationNavigation';
import { useCanUseMarketing } from '@/contexts/CookieConsentContext';
import { wrapRootComponent } from '@/lib/monitoring';
import { setMarketingPixelConsent, trackMarketingPixelEvent } from '@/lib/marketingPixels';
import { captureNotificationEvent, flushNotificationEvents } from '@/lib/notificationEventOutbox';
import { getDevWebPreviewRole } from '@/lib/devPreview';
import { DEV_BYPASS_ROLE } from '@/lib/devBypass';
import NotificationBanner from '@/components/notifications/NotificationBanner';
import { ActionSheetHost, installConfirmationSheets } from '@/components/ui/ActionSheet';
import { AppAlertHost } from '@/components/ui/AppAlertHost';
import { ToastHost } from '@/components/ui/Toast';
import { ContextMenuHost } from '@/components/ui/ContextMenuHost';
import { UploadHairline } from '@/components/motion/UploadHairline';
import { PushPrePromptHost } from '@/components/PushPrePromptHost';
import { handleNotificationAction } from '@/lib/notificationActions';
import { showNotificationBanner } from '@/lib/notificationBannerBus';
import { isNewOrderPush } from '@/lib/newOrderAlert';
import { getNotifications as getFeedNotifications } from '@/services/socialService';
import { syncNotificationBadge } from '@/lib/notificationBadge';
import { registerNotificationCategories } from '@/lib/notificationCategories';
import { SellerGlobalTabBar } from '@/components/SellerGlobalTabBar';
import AppLockGate from '@/components/security/AppLockGate';
import ForceUpdateGate from '@/components/ForceUpdateGate';
import LegalAcceptanceGate from '@/components/legal/LegalAcceptanceGate';
import AiConsentSheet from '@/components/AiConsentSheet';
import { SellerShellProvider, useSellerShell } from '@/contexts/SellerShellContext';
import { StatusBarScrollEdge, useSceneBottomClearance } from '@/components/layout/ScreenChrome';
import { FADE_MS, SCREEN_PUSH_MS } from '@/constants/motion';
import { FONT, MUTED } from '@/lib/theme';
import { preloadAppearanceAssets } from '@/lib/appearanceAssets';
import { clearAnimationOverride, consumeAnimationOverride } from '@/lib/navigationAnimationOverride';
import { setRequestGuard } from '@workspace/api-client-react';
import { emitThreadCashChanged, isThreadCashNotification } from '@/lib/threadCashEvents';
import { hydrateHapticsPreference } from '@/lib/hapticsPreference';
import { installPushGuard } from '@/lib/navigation/pushGuard';
import { bannerHapticFor, getSaleAlertPrefs, hydrateSaleAlertPrefs } from '@/lib/saleAlerts';

// Every confirmation (an Alert with 2+ choices) is a bottom action sheet,
// never a centered alert — see components/ui/ActionSheet.tsx.
installConfirmationSheets();
import { onAccountRoleChanged } from '@/lib/accountTypeSwitch';

// Generated API hooks share this guard with the app-local API clients so
// signed-out seller preview never reaches the backend through an alternate
// generated fetch path.
setRequestGuard(() => isSellerDevPreview());

// A fast double tap must not push the same screen twice (polish #51).
installPushGuard(globalRouter, undefined, markNavigationDispatch);

// Presentation routes must remain transparent so the active runtime shell is
// visible behind cards, sheets, and full-screen modal content.
const OPAQUE_SCREEN_CONTENT = { backgroundColor: 'transparent' } as const;

// Root touch tracking: navigation tracing, plus the quiet-moment check that
// keeps background tab pre-mounting out of the middle of a press.
function onRootTouchStart() {
  markNavigationInput();
  noteTouchStart();
}

// Tap-outside-to-dismiss-keyboard wraps the whole app. On native this is
// inert for a tap that lands directly on a text field: RN's responder
// negotiation lets the TextInput claim the touch, so it never reaches this
// outer Pressable's onPress. react-native-web has no such negotiation —
// every click bubbles through normal DOM propagation — so without this
// guard, clicking any TextInput/TextArea anywhere in the app focuses it and
// then immediately blurs it again as the click bubbles up and this
// handler fires Keyboard.dismiss(), making every text field on web look
// completely dead to typing. Skip the dismiss when the click actually
// originated on a text-entry element.
function dismissKeyboardUnlessTextInput(e: { nativeEvent?: { target?: unknown } }) {
  if (Platform.OS === 'web') {
    const target = e?.nativeEvent?.target as HTMLElement | undefined;
    const tag = target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || target?.isContentEditable) return;
  }
  Keyboard.dismiss();
}

function IsolatedStackScene({
  children,
  routeName,
  presentation,
}: {
  children: React.ReactNode;
  routeName?: string;
  presentation?: string;
}) {
  const { theme } = useAppTheme();
  const palette = theme as typeof theme & Record<string, any>;
  // Nothing may sit under or behind the floating seller tab bar (Dev's
  // app-wide rule). The tab group's own screens pad their scroll content
  // with useTabBarClearance(); every PUSHED seller screen the bar floats
  // over gets the same clearance once, here, as a bottom margin on its
  // content box — so its scroll views, sticky footers and absolutely-
  // positioned bottom bars all end above the bar without touching each
  // screen. A margin (not padding) on purpose: an absolutely-positioned
  // `bottom: 0` child measures from its parent's padding box, so only a
  // smaller box lifts it. Skipped where the bar never floats: the tab
  // group (handles its own), full-screen routes the bar slides away on,
  // and modal-presented routes (presented above the bar).
  const { isActiveSeller } = useSellerShell();
  const sellerBarShown = isActiveSeller || PREVIEW_ROLE === 'seller';
  const barFloatsOverScene = sellerBarShown
    && !!routeName
    && routeName !== '(tabs)'
    && !SELLER_TAB_BAR_FULL_SCREEN_SEGMENTS.has(routeName)
    && (!presentation || presentation === 'card');
  const bottomClearance = useSceneBottomClearance(barFloatsOverScene);
  return (
    <View style={{ flex: 1, backgroundColor: palette.background ?? '#000000' }}>
      <View style={{ flex: 1, marginBottom: bottomClearance }} testID={bottomClearance > 0 ? 'scene-bottom-clearance' : undefined}>
        {children}
      </View>
    </View>
  );
}

/**
 * Runtime theme boundary. Keeping this immediately inside AppThemeProvider
 * means navigation chrome, system bars, and the shared shell all consume the
 * same palette in one render when a user picks a cover.
 */
function RuntimeThemeShell({ children }: { children: React.ReactNode }) {
  const { theme, isHydrated } = useAppTheme();
  const isDesktopWeb = useIsDesktopWeb();
  const palette = theme as typeof theme & Record<string, any>;
  const background = palette.background ?? '#000000';
  const heroGradient = (palette.heroGradient ?? [background, palette.surface ?? background]) as [string, string, ...string[]];

  // Without this, the native root window/root view's background stays the
  // OS default (white) underneath everything the JS side renders. Almost
  // every layer in this app is a themed opaque View sitting on top of that
  // window, but a few real native moments briefly show the window itself
  // through the gaps between those layers instead: native-stack screen push/
  // pop transitions (the outgoing/incoming screen's own layers can detach
  // from the view hierarchy for a frame), ScrollView/FlatList bounce/
  // overscroll past the content edges (iOS reveals whatever is behind the
  // scroll view, not the scroll view's own "background"), and the very first
  // paint before React has mounted anything. This is the actual "white
  // strip/flash at the bottom" bug — setting the window's real background
  // color removes the white fallback everywhere at once, for every theme.
  useEffect(() => {
    SystemUI.setBackgroundColorAsync(background).catch(() => {});
    // Android (SDK 35+ / Android 15+, what this app targets) always runs
    // edge-to-edge: the system navigation bar is transparent by default and
    // shows the app's own root view through it — the SystemUI call above is
    // what actually colors that area, the same fix as everywhere else. The
    // one thing still owned separately here is icon contrast: every one of
    // the 12 themes is a dark background, so the nav bar's home/back icons
    // need to stay "light" to read against it (expo-navigation-bar no longer
    // exposes a background-color setter in edge-to-edge mode — style is all
    // that's left to set).
    if (Platform.OS === 'android') {
      try { NavigationBar.setStyle('light'); } catch { /* best-effort */ }
    }
  }, [background]);

  // Expo's dev document does not use +html.tsx. Paint the viewport canvas
  // as well as the React host, including the area under the home indicator.
  React.useLayoutEffect(() => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return;
    runtimeBackgroundPainted = true;
    document.documentElement.style.backgroundColor = background;
    document.body.style.backgroundColor = background;
    const root = document.getElementById('root');
    if (root) root.style.backgroundColor = background;
  }, [background]);

  // Exposes the active theme's accent as a CSS custom property so the
  // static stylesheet in app/+html.tsx (keyboard focus glow — see its
  // comment) reads the real per-theme color instead of a fixed value. This
  // is the only bridge from the JS theme into that plain <style> tag.
  useEffect(() => {
    if (Platform.OS === 'web' && typeof document !== 'undefined') {
      document.documentElement.style.setProperty('--bt-accent', `${theme.accent}99`);
    }
  }, [theme.accent]);

  const navigationTheme = React.useMemo(() => ({
    ...DarkTheme,
    dark: true,
    colors: {
      ...DarkTheme.colors,
      primary: theme.accent,
      background: 'transparent',
      card: palette.surface ?? background,
      text: palette.text ?? '#F7F7FA',
      border: palette.border ?? 'rgba(255,255,255,0.12)',
      notification: theme.accent,
    },
  }), [theme]);

  if (!isHydrated) return <BootScreen />;
  return (
    <NavigationThemeProvider value={navigationTheme}>
      <View style={{ flex: 1, backgroundColor: background }}>
        <LinearGradient
          colors={heroGradient}
          style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }}
          pointerEvents="none"
        />
        <StatusBar
          barStyle={palette.statusBarStyle ?? 'light-content'}
          backgroundColor={background}
        />
        {/* Desktop-width web gets the full-screen sidebar shell; phones and
            the tablet-width web column keep WebAppShell exactly as before. */}
        {isDesktopWeb
          ? <DesktopShell previewRole={PREVIEW_SESSION_ROLE ?? DEV_BYPASS_ROLE}>{children}</DesktopShell>
          : <WebAppShell>{children}</WebAppShell>}
      </View>
    </NavigationThemeProvider>
  );
}

// ─── Seller tab bar full-screen deny-list ────────────────────────────────────
// The bar is `position: absolute` (SellerGlobalTabBar.tsx) so it physically
// overlays whatever is underneath it — it is NOT a harmless flex sibling.
// It should show on every normal seller screen by default — the seller
// `(tabs)` shell AND every pushed management screen (Settings, Billing, Team,
// Customers, Payments, order/return/dispute detail, Manufacturer hub, and
// dozens more) — and be hidden ONLY on the small, explicit set of genuine
// full-screen creation/camera/checkout flows below, where the bar would
// visually collide with the screen's own bottom-anchored controls (see
// docs/polish/punch-list.md, "floating tab bar" / Top 20 item #16, and the
// web-screenshot visual pass).
//
// This is a DENY-list (not an allow-list) on purpose: an allow-list defaults
// new pushed routes to "hidden", which silently regresses every ordinary
// seller screen (Settings, Billing, Customers, etc.) the moment it's added —
// that was the regression this comment used to defend as intentional. A
// short, curated deny-list of the few screens that are actually full-bleed
// keeps the default correct (bar shows) for everything else, present and
// future.
//
// This affects the SELLER tab bar only. The buyer tab bar is a separate
// component/gate entirely (see the buyer `(buyer)` group layout) and is not
// touched here.
const SELLER_TAB_BAR_FULL_SCREEN_SEGMENTS = new Set([
  // Boot: "/" renders BootScreen with no segment; AuthGate redirects immediately
  'index',
  // Auth flow — no seller session
  'splash',
  'sign-in',
  'forgot-password',
  // Onboarding — session incomplete, role not yet confirmed
  'onboarding',
  // Invite-only launch gate (shown before onboarding when the flag is on)
  'access-code',
  // Post-onboarding buyer screen — not a seller route
  'thread-explainer',
  // Legal public pages — reachable without any session
  'privacy',
  'terms',
  'community-guidelines',
  'seller-agreement',
  'refund-policy',
  // CI navigation isolation probe
  'navigation-isolation-probe',
  // Buyer app group — buyer sessions only; seller role gating prevents cross-exposure
  '(buyer)',

  // ── Genuine full-screen creation / camera / checkout flows ──
  // Registered as a full-screen modal presentation below — real camera UI
  // with its own shutter/mode controls anchored to the bottom of the screen.
  'create-post',
  // Full-page form with its own bottom "Publish"/"Uploading photos…" CTA.
  'add-product',
  // Paywall — screenshots showed the bar literally overlapping it.
  'plans',
  // Full-bleed canvas editor with its own bottom toolbar (layers, crop, etc.);
  // the other design-studio screens (template/asset pickers, AI tool forms)
  // are normal scrollable screens and keep the bar.
  'design-canvas',
  // Create Ad wizard — has its own sticky two-row bottom bar (Meta-ads link
  // + "Launch · $X"), same "Paywall"/"add-product" category: the bar
  // literally overlapped it (audit: "Launch · $25" overlapping the tab
  // bar's cart badge).
  'design-campaign',
  // Mockup-to-Model — its own sticky "Create N photos" bottom CTA (audit:
  // "Create photos" overlapping the tab bar's cart badge), same category.
  'design-mockup-to-model',
  // Storefront-from-AI wizard and its full-screen generating/progress screen.
  'store-generate',
  'store-generating',
  // Store Preview — full-bleed render of the actual storefront (an iframe/
  // WebView filling the screen below its own close+device-toggle bar); the
  // persistent tab bar has no business floating on top of that.
  'store-preview',
  // "Your store is live" — one-time full-screen moment after the first
  // product is published; its own Share / Done buttons sit at the bottom.
  'store-live',
  // One-tap import picker — its own pinned "Import N as drafts" bottom bar.
  'quick-import',
  // Import from Shopify — its own pinned bottom action (Continue / Import / View products).
  'shopify-import',
  // Multi-step quote wizard with its own step header/footer.
  'quote-request',
  // Seller livestream — real full-screen camera/broadcast controls.
  'seller-go-live',
  // Opened from Go Live setup (no tab bar there); keep it consistent.
  'seller-schedule-live',
  'seller-live',
  // Post-show summary the broadcast hands off to.
  'seller-live-summary',
  // Live moderation / co-host screens are pushed over the broadcast (and the
  // invite screen turns into the co-host's full-screen camera once accepted).
  'live-moderation',
  'live-cohost',
  'live-cohost-invite',
  // LIVE viewer pager — full-bleed video with its own comment bar.
  'live',
  // Pushed, modal-style profile editor with its own header Save button and
  // scroll footer — the bar has no business floating over its form/photo
  // pickers (screenshots showed it sitting on top of the last row).
  'edit-profile',
  // Store identity setup steps — each pins its own Continue/Done button to the bottom.
  'store-setup-name',
  'store-setup-brand',
  'store-setup-socials',
  // Brandthread AI screen — immersive full-screen chat takeover with its own
  // floating composer pinned to the safe-area bottom inset. The floating
  // seller tab bar previously stayed mounted on top of it (this route wasn't
  // deny-listed), which sat directly behind the AI composer since that
  // screen's layout only accounted for the home indicator, not the tab bar's
  // own height — the composer, suggestion chips, and message list were
  // rendered underneath the bar. Deny-listing it here removes the overlap
  // outright and matches the other full-bleed screens above.
  'ai-brain',
  // Same full-screen chat takeover as ai-brain above — its own composer is
  // pinned to the safe-area bottom inset only, so the floating tab bar
  // (which these two screens weren't deny-listed against) rendered on top
  // of the input bar, suggestion chips, and photo tray.
  'ai-mockup-chat',
  'ai-photography-chat',
  // Boost flow — sticky "Boost post · $X" CTA + payment-note footer pinned to
  // the bottom; the bar previously floated on top of the payment note (it
  // only pads for the safe-area inset, not the bar's own height), covering it.
  'boost',
  // Same category as ai-brain/ai-mockup-chat above: a full-screen chat
  // thread with its own composer (text input, attach menu — including the
  // Thread Cash send button) pinned to the safe-area bottom inset only.
  // The floating seller tab bar wasn't deny-listed against this route
  // either, so it rendered on top of the composer and silently intercepted
  // every tap there (confirmed live: a real click on the Thread Cash attach
  // button hit the tab bar's own DOM node instead). The equivalent buyer
  // screen (buyer-conversation) never has this problem — the buyer tab bar
  // only mounts inside the (buyer) group's own layout, and buyer-conversation
  // is a root-Stack sibling of it, not a member — but the seller tab bar is
  // a global, default-on overlay gated by this deny-list instead, and this
  // route was simply missing from it.
  'seller-conversation',
  // ── Every other full-screen-modal-presentation route below ──
  // Regression guard: tests/tab-bar-full-screen-slide.test.ts asserts every
  // Stack.Screen registered as a full-screen modal presentation in this
  // file is in this Set, so a future camera/capture/full-bleed screen can't
  // ship without being added here (and, via SellerBarGate below, without the
  // slide-off/on animation). The four below are buyer routes a seller can
  // still land on (buyer-facing preview, a seller opening a buyer link,
  // etc.) — real camera/live UI with its own bottom controls, same category
  // as create-post/seller-go-live above; this is the actual fresh-install
  // bug a seller hit: 'buyer-story-create' was missing, so the floating
  // seller tab bar rendered on top of the story camera's shutter row.
  'buyer-story-create',
  'buyer-story-viewer',
  'story-mention-viewer',
  'buyer-live',
  'live-feed',
  // Full-screen live replay player.
  'live-replay',
  // That seller's Bag (app/bag.tsx) — its own pinned checkout bar.
  'bag',
]);

// ─── SellerBarGate ────────────────────────────────────────────────────────────
// Renders the global seller tab bar + Studio radial menu when:
//   1. SellerShellContext reports an active seller session (set by AuthGate after
//      it resolves onboarding completion and role from AsyncStorage/server), OR
//   2. The development seller preview is active on web (no Clerk required).
//
// AuthGate is the single authority that reads AsyncStorage and the server
// profile. SellerBarGate consumes SellerShellContext — no parallel read.
//
// It is gated by a DENY-list (SELLER_TAB_BAR_FULL_SCREEN_SEGMENTS): the bar
// shows by default on every seller route, and is hidden only on the small,
// explicit set of genuine full-screen flows — see the deny-list comment above.

const AnalyticsBridge = React.lazy(() => import('@/components/AnalyticsBridge'));
const SystemSurfacesBridge = React.lazy(() => import('@/components/SystemSurfacesBridge').then(m => ({ default: m.SystemSurfacesBridge })));
const RealtimeBridge = React.lazy(() => import('@/components/realtime/RealtimeBridge').then(m => ({ default: m.RealtimeBridge })));
const SellerStudioRadialMenu = React.lazy(() => import('@/components/SellerStudioRadialMenu'));

function SellerBarGate() {
  const { isActiveSeller } = useSellerShell();
  const isDesktopWeb = useIsDesktopWeb();
  const segments = useSegments();
  const [studioOpenRequestKey, setStudioOpenRequestKey] = useState(0);
  const [studioCloseRequestKey, setStudioCloseRequestKey] = useState(0);
  // Tracks the Studio page's own open/closed state (reported via
  // onOpenChange below) so a second tap of the same tab button can close it
  // instead of doing nothing — see SellerStudioRadialMenu's
  // openRequestKey/closeRequestKey doc comments.
  const [isStudioOpen, setIsStudioOpen] = useState(false);

  // Preview navigation must not depend on Clerk or completed onboarding.
  // The session fallback covers reloads after the URL query has been dropped;
  // PREVIEW_SESSION_ROLE is web-only, so native seller chrome requires a session.
  const isPreviewSeller = PREVIEW_SESSION_ROLE === 'seller' || DEV_BYPASS_ROLE === 'seller';

  const showBar = isActiveSeller || isPreviewSeller;

  // Deny-list: first segment determines the route. The bar renders on every
  // seller route except the curated full-screen set (see
  // SELLER_TAB_BAR_FULL_SCREEN_SEGMENTS).
  const firstSegment = (segments[0] as string | undefined) ?? '';
  const isFullScreenRoute = SELLER_TAB_BAR_FULL_SCREEN_SEGMENTS.has(firstSegment);

  // The Studio radial menu force-unmounts on a full-screen route (see
  // below) without ever reporting itself closed — reset the tracked state
  // to match so the tab button doesn't get stuck reading "Close Studio
  // tools" after it comes back.
  useEffect(() => {
    if (isFullScreenRoute) setIsStudioOpen(false);
  }, [isFullScreenRoute]);

  // "Menu → tile → back ⇒ menu" (docs/NAVIGATION.md): a tile opened from the
  // Studio menu is pushed over the active tab; when that tile pops back to
  // the very same tab, re-open the menu so the seller lands where they left.
  // lib/navigation/studioReturn.ts decides; this gate (always mounted, unlike
  // the menu itself on full-screen routes) is where every pathname is seen.
  const pathname = usePathname();
  useEffect(() => {
    if (shouldReopenStudioMenu(pathname)) setStudioOpenRequestKey((k) => k + 1);
  }, [pathname]);

  // Publish the menu's open state so a screen under it can hold its media
  // (Watch Threads pauses its video while the menu covers it).
  const studioMenuShowing = showBar && !isDesktopWeb && !isFullScreenRoute && isStudioOpen;
  useEffect(() => { setStudioMenuOpen(studioMenuShowing); }, [studioMenuShowing]);
  useEffect(() => () => setStudioMenuOpen(false), []);

  if (!showBar) return null;
  // Desktop-width web: the sidebar and top bar (components/web/DesktopShell)
  // carry every tab and Studio destination, so neither the bar nor the
  // radial menu mounts there.
  if (isDesktopWeb) return null;

  // The bar itself stays mounted through a full-screen route so it can
  // slide fully off screen and back (see SellerGlobalTabBar's `hidden`
  // prop) instead of instantly popping in/out — only the Studio radial menu
  // (which has no slide affordance of its own) unmounts immediately, same
  // as before.
  return (
    <>
      <SellerGlobalTabBar
        hidden={isFullScreenRoute}
        isStudioOpen={isStudioOpen}
        onOpenStudio={() => {
          if (isStudioOpen) setStudioCloseRequestKey((k) => k + 1);
          else setStudioOpenRequestKey((k) => k + 1);
        }}
      />
      {!isFullScreenRoute && (
        <React.Suspense fallback={null}>
        <SellerStudioRadialMenu
          hideTrigger
          openRequestKey={studioOpenRequestKey}
          closeRequestKey={studioCloseRequestKey}
          onOpenChange={setIsStudioOpen}
        />
        </React.Suspense>
      )}
    </>
  );
}

// Push notifications are native-only. Importing the package is safe for the
// web bundle, but registering a handler/listener there produces unsupported
// API warnings and gives users the impression that browser push is enabled.
if (Platform.OS !== 'web') {
  Notifications.setNotificationHandler({
    // The system alert is suppressed while the app is foregrounded — the
    // themed in-app banner (components/notifications/NotificationBanner)
    // takes over that job instead. Background/killed-app notifications are
    // unaffected: the OS always shows those regardless of this handler.
    // New-order pushes: the banner plays the order sound itself (once).
    handleNotification: async (notification: Notifications.Notification) =>
      ({ shouldShowAlert: false, shouldPlaySound: !isNewOrderPush(notification.request.content.data), shouldSetBadge: true }) as any,
  });

  // Action buttons (seller new-order push → "Ship now").
  void registerNotificationCategories();

  // ─── Android notification channels ──────────────────────────────────────────
  if (Platform.OS === 'android') {
    Notifications.setNotificationChannelAsync('default', {
      name:       'Brandthread',
      importance: Notifications.AndroidImportance.MAX,
      vibrationPattern: [0, 250, 250, 250],
      lightColor: '#F7F7FA',
    });
    Notifications.setNotificationChannelAsync('orders', {
      name:       'Orders',
      description: 'New order alerts for your Brandthread store.',
      importance: Notifications.AndroidImportance.MAX,
      vibrationPattern: [0, 250, 250, 250],
      sound: 'order_received.wav',
      lightColor: '#F7F7FA',
    });
    // New orders while Settings > Notifications > New order sound is off.
    Notifications.setNotificationChannelAsync('orders_silent', {
      name:       'Orders (silent)',
      importance: Notifications.AndroidImportance.HIGH,
      sound:      null,
      enableVibrate: false,
    });
    Notifications.setNotificationChannelAsync('messages', {
      name:       'Messages',
      description: 'New chat messages.',
      importance: Notifications.AndroidImportance.MAX,
      vibrationPattern: [0, 250, 250, 250],
      lightColor: '#F7F7FA',
    });
    // Incoming 1:1 calls (POST /api/call/dm/calls pushes to this channel).
    Notifications.setNotificationChannelAsync('calls', {
      name:       'Calls',
      description: 'Incoming voice and video calls.',
      importance: Notifications.AndroidImportance.MAX,
      vibrationPattern: [0, 600, 400, 600, 400, 600],
      lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
      bypassDnd: false,
      lightColor: '#F7F7FA',
    });
    Notifications.setNotificationChannelAsync('drops', {
      name:       'Drops',
      description: 'Drops going live from brands you follow.',
      importance: Notifications.AndroidImportance.MAX,
      vibrationPattern: [0, 250, 250, 250],
      lightColor: '#F7F7FA',
    });
    Notifications.setNotificationChannelAsync('social', {
      name:       'Social',
      description: 'New followers and likes.',
      importance: Notifications.AndroidImportance.DEFAULT,
      lightColor: '#F7F7FA',
    });
    Notifications.setNotificationChannelAsync('stock', {
      name:       'Stock & price alerts',
      description: 'Back in stock and price drop alerts on items you saved.',
      importance: Notifications.AndroidImportance.DEFAULT,
      lightColor: '#F7F7FA',
    });
    Notifications.setNotificationChannelAsync('payout', {
      name:       'Payouts',
      description: 'Payout confirmations.',
      importance: Notifications.AndroidImportance.DEFAULT,
      lightColor: '#F7F7FA',
    });
  }
}

SplashScreen.preventAutoHideAsync();

// Settings › Sounds & haptics switch — read before the first tap.
void hydrateHapticsPreference();

// Paint the native root window the same dark default as app.json's splash
// background (#000000) immediately at module load — before RuntimeThemeShell
// mounts and corrects it to the user's actual persisted theme (see its
// SystemUI.setBackgroundColorAsync effect below). Without this, the very
// first native frames before React renders anything can show through as the
// OS default background (white), which reads as a white flash on launch.
if (Platform.OS !== 'web') {
  SystemUI.setBackgroundColorAsync('#000000').catch(() => {});
}

// On web, the document body is white by default — paint it dark immediately
// so the pre-render moment matches the app instead of flashing a white
// screen, then correct it to the user's actual persisted theme (falls back
// to the same dark default) as soon as it's known, ahead of React mounting.
let runtimeBackgroundPainted = false;
if (Platform.OS === 'web' && typeof document !== 'undefined') {
  document.documentElement.style.backgroundColor = '#000000';
  document.body.style.backgroundColor = '#000000';
  const root = document.getElementById('root');
  if (root) root.style.backgroundColor = '#000000';
  peekPersistedTheme(AsyncStorage)
    .then((persisted) => {
      // A late storage read must not overwrite a newer account/theme render.
      if (runtimeBackgroundPainted) return;
      document.documentElement.style.backgroundColor = persisted.background;
      document.body.style.backgroundColor = persisted.background;
      if (root) root.style.backgroundColor = persisted.background;
    })
    .catch(() => {});
}

// ─── DEV design-preview bypass (web + dev builds only) ───────────────────────
// Explicitly opt in with ?bt_preview=buyer or ?bt_preview=seller in the URL to
// skip the Clerk/onboarding gates and jump straight to that dashboard for
// design review. Restore that explicit role on later preview loads; a browser
// without a saved selection stays a guest. Inert in production builds.
const PREVIEW_ROLE: 'buyer' | 'seller' | null = (() => {
  if ((!__DEV__ && !NAVIGATION_ISOLATION_TEST) || Platform.OS !== 'web' || typeof window === 'undefined') return null;
  // Hard gate: never activate on the real production host, even if
  // NAVIGATION_ISOLATION_TEST somehow reached a production build — see
  // lib/devPreview.ts's isProductionPreviewHost doc comment.
  if (isProductionPreviewHost()) return null;
  return getDevWebPreviewRole();
})();
// Reloading a browser is never permission to sign out an existing session.
const DEV_WEB_ONBOARDING_PREVIEW = false;

// The preview role for THIS page: the one the URL asked for, or - after a reload of a plain tab URL
// such as /orders, where in-app navigation had already dropped `?bt_preview=` - the role the first
// load persisted (lib/devPreview.ts). Without the fallback a reloaded preview lost its seller tab
// bar and waited on a Clerk session that preview never has.
const PREVIEW_SESSION_ROLE: 'buyer' | 'seller' | null = PREVIEW_ROLE
  ?? (Platform.OS === 'web' ? (isSellerDevPreview() ? 'seller' : isBuyerDevPreview() ? 'buyer' : null) : null);

// Remove the retired demo flag on device too. Never touch account data or
// onboarding completion; the native preview bypass remains development-only.
if (__DEV__ && Platform.OS !== 'web') {
  AsyncStorage.removeItem('bt_preview_demo').catch(() => {});
}

// Seed storage so AuthGate doesn't loop waiting on onboarding data.
if (PREVIEW_ROLE && typeof localStorage !== 'undefined') {
  localStorage.setItem('splash_seen', 'true');
  localStorage.setItem('onboarding_complete', 'true');
  localStorage.setItem('user_role', PREVIEW_ROLE);
  // Demo is never stored; devPreview clears the old flag on module startup.
  localStorage.removeItem('bt_preview_demo');
  // Preserve the ORIGINAL requested path for this load, so a preview
  // session can restore its real destination even after some other code
  // bounces it through "/" first — e.g. an onboarding-skip redirect that
  // fires ahead of this file's own devRole check below. Live-verified: a
  // cold load of "/seller-inbox?bt_preview=seller&demo=1" was still landing
  // on the dashboard even after app/index.tsx's own race fixes (#497, #498)
  // closed every gap THIS file introduces — meaning something else, outside
  // this file's control, is the one doing the actual bounce-to-"/" here.
  // app/index.tsx reads this back (see its own comment) and navigates to
  // the real destination instead of defaulting to the dashboard once it
  // regains control. Session-scoped (not just an in-memory variable) in
  // case that other redirect is a hard reload rather than an SPA
  // navigation, which would otherwise wipe this module's own memory of it.
  // Timestamped and read-once (see app/index.tsx) so a stale leftover from
  // an earlier load in this same tab is never mistaken for the current one.
  if (typeof sessionStorage !== 'undefined') {
    if (webAppPathname(window.location.pathname) !== '/') {
      sessionStorage.setItem('bt_preview_entry_path', JSON.stringify({
        path: webAppPathname(window.location.pathname) + window.location.search,
        ts: Date.now(),
      }));
    } else {
      // A genuine load of the bare root must never restore an old deep
      // link left over from a previous navigation in this same tab.
      sessionStorage.removeItem('bt_preview_entry_path');
    }
  }
}

const publishableKey = process.env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY ?? '';
const proxyUrl = process.env.EXPO_PUBLIC_CLERK_PROXY_URL || undefined;

export const ONBOARDING_KEY = 'onboarding_complete';
export const ONBOARDING_OWNER_KEY = 'onboarding_owner_id';

// ─── DEV: force restart to onboarding start ──────────────────────────────────
// Set back to false (or remove) when done testing.
const DEV_FORCE_ONBOARDING_START = false;

// Screens that don't require authentication
const AUTH_SCREENS = ['sign-in', 'forgot-password', 'splash'];
// Sellers can use the buyer cart; there is no equivalent seller-tab route.
const SELLER_SHARED_BUYER_ROUTES = new Set(['cart']);
const PUBLIC_SCREENS = ['privacy', 'terms', 'community-guidelines', 'seller-agreement', 'refund-policy'];

// ─── Auth gate ────────────────────────────────────────────────────────────────
function AuthGate() {
  const { isSignedIn, isLoaded, signOut, userId } = useAuth();
  const api      = useApi();
  const router   = useRouter();
  const segments = useSegments();
  const globalParams = useGlobalSearchParams<{ addAccount?: string; returnTo?: string }>();
  const { addAccount, returnTo } = globalParams;
  const pathname = usePathname();
  const pendingReturnRef = useRef<string | null>(null);
  const rootNavigationState = useRootNavigationState();
  const devForcedRef = useRef(false);
  const topSegment = segments[0];

  // Shared seller-shell state — consumed by SellerBarGate with no extra read.
  const { setActiveSeller } = useSellerShell();

  const [onboardingChecked, setOnboardingChecked] = useState(false);
  const [onboardingDone, setOnboardingDone]       = useState(false);
  const [storedRole, setStoredRole]               = useState<string | null>(null);
  const [threadExplainerSeen, setThreadExplainerSeen] = useState<boolean | null>(null);
  const [splashSeen, setSplashSeen]               = useState<boolean | null>(null);
  const [accessRequired, setAccessRequired]       = useState(false);
  const [pendingInvite, setPendingInvite]         = useState<string | null>(null);
  const [devWebPreviewReady, setDevWebPreviewReady] = useState(!DEV_WEB_ONBOARDING_PREVIEW);
  const [pendingCommunityInvite, setPendingCommunityInvite] = useState<string | null>(null);
  const prevSignedInRef = useRef<boolean | null>(null);

  // Settings -> Account type: apply a server-accepted buyer/seller switch
  // immediately (the screen has already persisted 'user_role'), so the role
  // corrections below route to the new home instead of bouncing back.
  useEffect(() => onAccountRoleChanged((role) => {
    setStoredRole(role);
    setActiveSeller(role === 'seller');
  }), [setActiveSeller]);

  // Clear per-account caches on sign-out so a different account gets fresh data.
  // We detect the false→true transition separately and never clear on the very
  // first render (prevSignedInRef starts null).
  useEffect(() => {
    if (!isLoaded) return;
    const prev = prevSignedInRef.current;
    prevSignedInRef.current = isSignedIn ?? false;
    // Transition: was signed-in, now signed-out → wipe cached data
    if (prev === true && !isSignedIn) {
      clearSocialCache().catch(() => {});
      clearCartCache().catch(() => {});
      setActiveSeller(false);
      // These onboarding-in-progress flags (see app/onboarding.tsx) are
      // device-scoped, not per-account, so a half-finished attempt from the
      // account that just signed out must not leak into the next sign-up on
      // this device (e.g. a different friend using the same phone/Expo Go).
      AsyncStorage.multiRemove(['onboarding_pending_flow', 'onboarding_pending_username', 'onboarding_pending_draft']).catch(() => {});
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSignedIn, isLoaded]);

  // Pending team invite (stashed by team-invite.tsx before sign-in) — re-check
  // whenever auth state or the top segment changes.
  useEffect(() => {
    if (!isSignedIn) { setPendingInvite(null); setPendingCommunityInvite(null); return; }
    AsyncStorage.getItem('bt:pendingTeamInvite').then(setPendingInvite).catch(() => {});
    // Community invite code stashed by community-join.tsx before sign-in.
    AsyncStorage.getItem('bt:pendingCommunityInvite').then(setPendingCommunityInvite).catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSignedIn, topSegment]);

  // DEV: wipe all session/onboarding state and go to splash on hot-reload
  useEffect(() => {
    if (!DEV_FORCE_ONBOARDING_START) return;
    if (devForcedRef.current) return;
    devForcedRef.current = true;
    (async () => {
      try { if (isSignedIn) await signOut(); } catch {}
      await AsyncStorage.multiRemove([
        'onboarding_complete', 'user_role', 'splash_seen',
        'onboarding_draft', 'onboarding_first_name',
        'onboarding_brand_name', 'onboarding_style_interests',
      ]);
      router.replace('/splash');
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoaded]);

  // A full reload of the default dev-web preview always restarts the walkthrough.
  useEffect(() => {
    if (!DEV_WEB_ONBOARDING_PREVIEW || devForcedRef.current || !isLoaded) return;
    devForcedRef.current = true;
    void (async () => {
      try { if (isSignedIn) await signOut(); } catch {}
      await AsyncStorage.multiRemove([
        ONBOARDING_KEY, ONBOARDING_OWNER_KEY, 'user_role', 'splash_seen',
        'onboarding_draft', 'onboarding_pending_flow', 'onboarding_pending_draft',
        'onboarding_first_name', 'onboarding_brand_name',
        'onboarding_brand_stage', 'onboarding_goals',
        'onboarding_style_interests', 'onboarding_selected_plan',
      ]);
      setOnboardingDone(false);
      setStoredRole(null);
      setSplashSeen(false);
      setActiveSeller(false);
      setDevWebPreviewReady(true);
      router.replace('/splash');
    })();
  // This reset is intentionally once per full dev-web page load.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoaded]);

  // Read splash_seen once on mount
  useEffect(() => {
    if (Platform.OS !== 'web' && DEV_BYPASS_ROLE) {
      setSplashSeen(true);
      return;
    }
    AsyncStorage.getItem('splash_seen').then(v => setSplashSeen(v === 'true'));
  }, []);

  // Read AsyncStorage whenever auth state or top segment changes
  useEffect(() => {
    // Expo Go role preview is a session-only route mode. Do not inspect or
    // write account/onboarding state and do not make auth/profile requests.
    if (Platform.OS !== 'web' && DEV_BYPASS_ROLE) {
      setOnboardingChecked(true);
      setOnboardingDone(true);
      setStoredRole(DEV_BYPASS_ROLE);
      setThreadExplainerSeen(true);
      setAccessRequired(false);
      setActiveSeller(DEV_BYPASS_ROLE === 'seller');
      return;
    }
    if (!isSignedIn) { setOnboardingChecked(false); return; }
    let cancelled = false;
    setOnboardingChecked(false);
    void (async () => {
      const pairs = await AsyncStorage.multiGet([
        ONBOARDING_KEY,
        'user_role',
        ONBOARDING_OWNER_KEY,
        `thread_explainer_seen:${userId}`,
      ]);
      // These legacy keys remain readable for the current session, but a
      // completion is trusted only when it belongs to the signed-in Clerk user.
      // This prevents a shared device from routing account B into account A's
      // buyer/seller experience.
      const belongsToSignedInUser = pairs[2][1] === userId;
      let done = belongsToSignedInUser && pairs[0][1] === 'true';
      let role = belongsToSignedInUser ? pairs[1][1] : null;

      // A buyer may have entered the app after a second recoverable preference
      // save failure. Retry that user-scoped payload before resolving routing,
      // even if the local completion marker could not be written.
      if (userId) {
        try {
          await flushPendingBuyerOnboardingSync(userId, api);
        } catch (error) {
          console.error('[buyer-onboarding] pending sync failed', {
            name: error instanceof Error ? error.name : typeof error,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }

      // Retry a queued onboarding survey (sizes / liked brands) — optional, never throws.
      if (userId) void flushPendingBuyerSurvey(userId, api);

      // Upgrade legitimately completed pre-server-marker installs. This runs
      // only when completion is already bound to the same Clerk user locally.
      if (done && (role === 'buyer' || role === 'seller')) {
        void api.auth.completeOnboarding(role).catch(() => {});
      }

      // A returning user can sign in on a new device or after reinstalling,
      // where AsyncStorage is empty. Restore completed role state from the
      // server-authoritative profile instead of forcing duplicate onboarding.
      if (!done) {
        try {
          const profile = await api.auth.sync();
          const serverRole =
            profile.accountType === 'buyer' || profile.accountType === 'seller'
              ? profile.accountType
              : null;
          if (profile.onboardingComplete && serverRole) {
            done = true;
            role = serverRole;
            await AsyncStorage.multiSet([
              [ONBOARDING_KEY, 'true'],
              [ONBOARDING_OWNER_KEY, profile.clerkId],
              ['user_role', serverRole],
            ]);
          }
        } catch {
          // Keep the local result. AuthGate remains recoverable if the network
          // is temporarily unavailable and will retry on the next route pass.
        }
      }

      // Invite-only launch mode: only a not-yet-onboarded account can be gated,
      // and only when the server says so (flag off => required is false).
      let gated = false;
      if (!done) {
        try { gated = (await api.access.status()).required; } catch { /* server still enforces */ }
      }

      // Local completion flags never substitute for a server-accepted age.
      // Preview identities return before this signed-in bootstrap branch.
      try {
        const ageProfile = await api.auth.me();
        if (ageProfile.ageBand !== '13_17' && ageProfile.ageBand !== '18_plus') done = false;
      } catch {
        // No unverified entry while offline or the age check is unavailable.
        done = false;
      }
      if (cancelled) return;
      setAccessRequired(gated);
      setOnboardingDone(done);
      setStoredRole(role);
      setThreadExplainerSeen(role !== 'buyer' || pairs[3][1] === 'true');
      setOnboardingChecked(true);
      // Publish authoritative seller state to SellerShellContext so
      // SellerBarGate can consume it without a parallel AsyncStorage read.
      setActiveSeller(done && role === 'seller');
    })();
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSignedIn, userId, topSegment, api]);

  useEffect(() => {
    // Expo Router's root navigator is mounted by the Stack below. Waiting for
    // its navigation key prevents the initial auth redirect from racing that
    // mount and producing a blank error screen in web previews.
    if (!rootNavigationState?.key) return;
    if (!devWebPreviewReady) return;

    const inAuthScreen    = AUTH_SCREENS.includes(segments[0] as string);
    const inOnboarding    = segments[0] === 'onboarding';
    const inPlans         = segments[0] === 'plans';
    const inPublicScreen  = PUBLIC_SCREENS.includes(segments[0] as string);
    const inProtectedArea = !inAuthScreen && !inOnboarding && !inPublicScreen;
    const inBuyerGroup    = segments[0] === '(buyer)';
    const inTabsGroup     = segments[0] === '(tabs)';
    // The index route ("/") has no segment — it only shows BootScreen and
    // must always be redirected away from once auth state is known.
    const atRoot          = !segments[0] || (segments[0] as string) === 'index';
    // Team invite links must be viewable signed-out (deep-link entry point)
    // (community invite links share this: the preview is public, joining needs sign-in)
    const inInvite        = (segments[0] as string) === 'team-invite' || (segments[0] as string) === 'community-join'
      // Referral invite links (brandthread.app/invite/CODE) are public entry points too.
      || (segments[0] as string) === 'invite';
    // Thread explainer is a post-onboarding buyer screen — let authenticated
    // users stay on it; the screen itself handles its own seen-state redirect.
    const inThreadExplainer = (segments[0] as string) === 'thread-explainer';
    const inAddAccountFlow = addAccount === '1' && (inAuthScreen || inOnboarding);

    // Development previews skip onboarding without writing completion flags.
    // PREVIEW_ROLE reads the query only once, while these dev-only web helpers
    // also recognize the persisted role when reloading a deep link without it.
    // Expo Go still uses DEV_BYPASS_ROLE; normal accounts remain auth-gated.
    const webPreviewRole = Platform.OS === 'web'
      ? (isSellerDevPreview() ? 'seller' : isBuyerDevPreview() ? 'buyer' : null)
      : null;
    const devRole = PREVIEW_ROLE ?? webPreviewRole ?? DEV_BYPASS_ROLE;
    if (devRole) {
      // The index route handles the "/" preview redirect after the root
      // Stack has mounted (redirecting from this root-level effect for
      // `atRoot` races Expo Router's initial navigator on web and produces
      // a blank error screen) — but a direct deep link to a route name
      // that exists, identically, in BOTH (buyer) and (tabs) (e.g.
      // "/profile") is a different problem: route groups add no path
      // segment, so Expo Router resolves the bare URL to whichever
      // same-named file it statically prefers, regardless of
      // `bt_preview=`. A real signed-in account gets this corrected by the
      // "Role mismatch corrections" block below (storedRole vs
      // inBuyerGroup/inTabsGroup) — preview mode has no storedRole to
      // check, but the exact same inBuyerGroup/inTabsGroup-vs-role
      // mismatch can happen here too (confirmed live:
      // "/profile?bt_preview=seller" loaded the buyer's own profile).
      // Mirroring that same correction for devRole, still without racing
      // the atRoot redirect above. Preserves whatever comes after the group
      // segment (e.g. "profile") rather than dropping to the group's own
      // root — confirmed live that redirecting to the bare group root landed
      // on the seller Dashboard instead of the seller Profile that
      // "/profile?bt_preview=seller" actually asked for.
      if (!atRoot) {
        const rest = (segments as string[]).slice(1).join('/');
        const previewQuery = Platform.OS === 'web' && typeof window !== 'undefined'
          ? window.location.search : '';
        if (devRole === 'buyer' && inTabsGroup) {
          router.replace(`/(buyer)/${rest}${previewQuery}` as never);
        } else if (devRole === 'seller' && inBuyerGroup && !SELLER_SHARED_BUYER_ROUTES.has((segments as string[])[1])) {
          router.replace(`/(tabs)/${rest}${previewQuery}` as never);
        }
      }
      return;
    }

    if (!isLoaded) return;
    if (splashSeen === null) return; // still reading AsyncStorage
    // Legal documents must remain reachable from App Store metadata, onboarding,
    // and direct browser links regardless of authentication/onboarding state.
    if (inPublicScreen) return;

    // Account wall, reconciled with claude/account-wall. Preview bypass is
    // deliberately above this branch. Never mount a guest app/inline prompt.
    if (!isSignedIn && inProtectedArea) {
      const routeParams = new Set((segments as string[])
        .filter(seg => seg.startsWith('['))
        .map(seg => seg.replace(/^\[(\.\.\.)?/, '').replace(/\]$/, '')));
      const query = Object.entries(globalParams)
        .filter(([key, value]) => typeof value === 'string' && value !== ''
          && !routeParams.has(key) && key !== 'returnTo' && key !== 'addAccount')
        .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value as string)}`)
        .join('&');
      pendingReturnRef.current = safeReturnTo(query ? `${pathname}?${query}` : pathname);
      router.replace('/onboarding');
      return;
    }
    if (!isSignedIn) return;

    if (!onboardingChecked) return; // AsyncStorage still loading — prevent loops

    // Account type is chosen inside onboarding before account creation.
    // Keep all incomplete authenticated users in that single flow.
    // Exception: sellers are allowed on /plans after finishing the onboarding
    // wizard but before picking a subscription plan (onboarding_complete is
    // only written by plans.tsx after plan selection).
    if (accessRequired && !onboardingDone && !isAccessCleared(userId)) {
      if (segments[0] !== 'access-code') router.replace('/access-code' as never);
      return;
    }

    if (!onboardingDone && !inOnboarding && !inAuthScreen && !inPlans) {
      router.replace('/onboarding');
      return;
    }

    // A team invite was pending when the user signed in/up — bring them back
    // to the accept screen once onboarding is finished.
    if (onboardingDone && pendingInvite && !inInvite) {
      router.replace(`/team-invite?token=${encodeURIComponent(pendingInvite)}` as never);
      return;
    }

    // Same for a community invite link opened before sign-in (cleared by community-join.tsx on arrival).
    if (onboardingDone && pendingCommunityInvite && !inInvite) {
      router.replace(`/community-join?code=${encodeURIComponent(pendingCommunityInvite)}` as never);
      return;
    }

    if (
      onboardingDone
      && storedRole === 'buyer'
      && threadExplainerSeen === false
      && !inThreadExplainer
    ) {
      router.replace('/thread-explainer' as never);
      return;
    }

    // Onboarding done → route away from auth/onboarding screens and the
    // bare "/" boot route to the correct dashboard.
    // Thread explainer is an intentional post-onboarding buyer screen — don't
    // redirect buyers away from it; it handles its own navigation.
    // Resume navigation only, never replay an account action.
    const returnDest = (inAuthScreen ? safeReturnTo(returnTo) : null)
      ?? (inAuthScreen || inOnboarding || atRoot ? pendingReturnRef.current : null);
    if (!inAuthScreen && !inOnboarding && !atRoot) pendingReturnRef.current = null;
    if (onboardingDone && returnDest && !inAddAccountFlow) {
      pendingReturnRef.current = null;
      router.replace(returnDest as never);
      return;
    }
    if (onboardingDone && (inAuthScreen || inOnboarding || atRoot) && !inThreadExplainer && !inAddAccountFlow) {
      const dest = storedRole === 'buyer' ? '/(buyer)/' : '/(tabs)/';
      router.replace(dest as never);
      return;
    }

    // Role mismatch corrections (seller-only users can't be in buyer group, etc.)
    // Preserve whatever comes after the group segment (e.g. "profile") rather
    // than dropping to the group's own root — same reasoning as the devRole
    // preview branch above: route groups add no path segment, so a bare route
    // name that exists, identically, in BOTH (buyer) and (tabs) (e.g.
    // "profile") resolves to whichever same-named file Expo Router statically
    // prefers, regardless of the signed-in user's actual role. Blanket-
    // replacing to the group root here used to bounce that mismatch straight
    // to the dashboard/discover root instead of the equivalent screen in the
    // correct group — which is indistinguishable, from the user's seat, from
    // "the back button threw me to home."
    if (onboardingDone && storedRole === 'buyer' && inTabsGroup) {
      const rest = (segments as string[]).slice(1).join('/');
      router.replace((rest ? `/(buyer)/${rest}` : '/(buyer)/') as never);
    } else if (onboardingDone && storedRole === 'seller' && inBuyerGroup && !isBuyerBrowseRoute(segments as string[]) && !SELLER_SHARED_BUYER_ROUTES.has((segments as string[])[1])) {
      const rest = (segments as string[]).slice(1).join('/');
      router.replace((rest ? `/(tabs)/${rest}` : '/(tabs)/') as never);
    }
  }, [addAccount, returnTo, globalParams, pathname, isSignedIn, isLoaded, segments, onboardingChecked, onboardingDone, accessRequired, storedRole, threadExplainerSeen, splashSeen, pendingInvite, pendingCommunityInvite, rootNavigationState?.key, devWebPreviewReady]);

  return null;
}

// ─── Wire background services + module-level API singleton to Clerk token ─────
function isDeletedProfileWithOthers(error: unknown): boolean {
  const e = error as { status?: number; body?: string } | null;
  if (e?.status !== 410) return false;
  try { return (JSON.parse(e.body ?? '{}') as { hasOtherProfiles?: boolean }).hasOtherProfiles === true; } catch { return false; }
}

function ServiceConfigurer() {
  const { getToken, isSignedIn, isLoaded } = useAuth();
  const { user } = useUser();
  const api = useApi();
  const handoffRouter = useRouter();
  const prevSignedInRef2 = useRef<boolean | null>(null);
  // Track the previously active user ID so we can clear their cache before
  // switching to the next user (or to 'anon' on sign-out).
  const prevUserIdRef = useRef<string | null>(null);

  useEffect(() => {
    const token = () => isLoaded && isSignedIn ? getToken() : Promise.resolve(null);
    configureServices(token);
    configureApi(token, () => user?.id ?? 'anonymous');
  }, [getToken, user?.id, isLoaded, isSignedIn]);

  useEffect(() => {
    if (isLoaded && !isSignedIn) dismissNetworkNotice();
  }, [isLoaded, isSignedIn]);

  // Replays likes etc. queued offline from any screen, not only the feed.
  useEffect(() => {
    if (!isSignedIn) return;
    return startEngagementRetryFallback();
  }, [isSignedIn]);

  // Scope social and cart AsyncStorage keys by Clerk user ID so two accounts
  // on the same device never share data — even without a full sign-out cycle.
  // Clears the OLD user's cache first (before resetting the service userId) so
  // clearSocialCache / clearCartCache always target the correct key prefix.
  useEffect(() => {
    const newUserId = user?.id ?? null;
    const oldUserId = prevUserIdRef.current;
    if (oldUserId !== null && oldUserId !== newUserId) {
      // User changed or signed out — wipe the previous user's local caches
      // using the explicit userId argument to avoid an 'anon' prefix race.
      clearSocialCache(oldUserId).catch(() => {});
      clearCartCache(oldUserId).catch(() => {});
      clearApiCache(oldUserId).catch(() => {});
      // The subscription-plan cache is keyed globally (not per-user), so it
      // must be dropped explicitly or the previous account's plan tier would
      // gate features for the next signed-in account.
      invalidatePlanCache();
      // Explicit sign-out (not a switch): the person is leaving, so their
      // cached orders/inbox/profile/feed and queued offline taps go too.
      if (newUserId === null) clearUserLocalData(oldUserId).catch(() => {});
      // Siri's "Sales today" answer belongs to the previous account.
      clearSiriSalesSnapshot();
    }
    prevUserIdRef.current = newUserId;
    // The shared TanStack queryClient (lib/queryClient.ts) and the two
    // instant-first-paint caches (tabDataCache/feedPostsCache) are now
    // namespaced by userId — same pattern as initSocialService/
    // initCartService/initProductService below — instead of being wiped on
    // every switch. Re-scoping (not clearing) is what makes switching BACK
    // to an already-visited account on this device instant: its entries
    // were never evicted, just filed under its own userId, so this multi-
    // account device gets true instant switching with zero bleed, not a
    // full clear()+refetch flicker every time.
    setQueryKeyScope(newUserId);
    initTabDataCache(newUserId);
    // Paint last-known Discover/Inbox content on a cold start's first visit
    // instead of a skeleton (lib/stickyState.ts reads this synchronously).
    void hydratePersistedTabData();
    initFeedPostsCache(newUserId);
    // Per-account local caches (settings, highlights, store draft, AI
    // settings, ...) — see lib/accountStorage.ts.
    setAccountStorageScope(newUserId);
    initEngagementRetryQueue(newUserId);
    initSocialService(newUserId);
    initCartService(newUserId);
    initDesignService(newUserId);
    // Storage is now scoped to the resolved identity (this component mounts
    // under <ClerkLoaded>, so `user` here is final, not a pre-load null).
    // Cold-loaded design screens await this mark before their first read —
    // see designService.whenDesignServiceReady.
    if (isLoaded) markDesignIdentityResolved();
    initBuyerProfile(newUserId);
    initProductService(newUserId);
    initOrderService(newUserId);
    initAnalyticsService(newUserId);
    // Last: every cache above now reads as this account. The tab shells
    // re-key on it and the account-switch cover waits for it
    // (lib/accountScope.ts, lib/accountSwitchTransition.ts).
    markAccountScope(newUserId);

    if (!newUserId || !isSignedIn) return;
    return runAfterFirstPaint(() => {
    if (prevUserIdRef.current !== newUserId) return;
    // Bring the signed-out bag into this account once (then it's cleared).
    void adoptGuestCart(newUserId);
    // Defense in depth for people who sign in on another device or have an
    // older session from before onboarding started provisioning local users.
    void api.auth.sync()
      .then((profile) => {
        // The request may finish after sign-out or an account switch. Never
        // hydrate identity into whichever account happens to be active then.
        if (prevUserIdRef.current !== newUserId) return;
        if (profile.accountType !== 'buyer') {
          // Seller equivalent of the buyer warmup below: no per-account
          // profile hydration to do here (that's buyer-only), just prime
          // each seller tab's first page of data.
          InteractionManager.runAfterInteractions(() => {
            warmSellerTabs(queryClient, api, newUserId);
          });
          return;
        }
        InteractionManager.runAfterInteractions(() => {
          warmBuyerTabs(queryClient, api, newUserId);
        });
        return hydrateMyProfileFromAccount({
          userId: newUserId,
          name: profile.displayName || profile.name,
          username: profile.username,
          bio: profile.bio,
          pronouns: profile.pronouns,
        }, socialKeysForUser(newUserId));
      })
      .catch((error) => {
        if (prevUserIdRef.current !== newUserId) return;
        // This profile was deleted but its login still owns the other
        // (buyer or seller) profile: take the person there, not to sign-in.
        if (isDeletedProfileWithOthers(error)) {
          handoffRouter.replace('/account-type-settings?handoff=1' as never);
          return;
        }
        console.warn('[identity] Local profile provisioning failed', error);
      });
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id, isSignedIn, api]);

  // Back in the foreground: retry a bag edit that never reached the server
  // (offline) and a guest-bag hand-off that couldn't finish. No-ops otherwise.
  useEffect(() => {
    const userId = user?.id;
    if (!userId || !isSignedIn) return;
    const sub = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      void flushDirtyCart();
      void adoptGuestCart(userId);
    });
    return () => sub.remove();
  }, [user?.id, isSignedIn]);

  useEffect(() => subscribeStoreContext((context) => {
    initDesignService(user?.id ?? null, context);
  }), [user?.id]);

  // Hydrate persisted store context once per sign-in session.
  useEffect(() => {
    if (!isLoaded) return;
    const prev = prevSignedInRef2.current;
    prevSignedInRef2.current = isSignedIn ?? false;

    if (isSignedIn) {
      // Restore the context that was active in the last session.
      const userId = user?.id;
      if (!userId) return;
      AsyncStorage.getItem(storeContextStorageKey(userId)).then((saved) => {
        setStoreContext(saved || null);
      }).catch(() => {});
    } else if (prev === true) {
      // Just signed out — clear context so the next user starts fresh.
      setStoreContext(null);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSignedIn, isLoaded, user?.id]);

  return null;
}

// ─── Register Expo push token once per session ────────────────────────────────
function PushRegistrar() {
  const api = useApi();
  const { isSignedIn, userId } = useAuth();
  const { sessions } = useSessionList();
  const registeredUserRef = useRef<string | null>(null);
  // Every account signed in on this device keeps its own pushes here
  // (labelled with the account), so registration lists them all and runs
  // again when one is added or signed out.
  const signedInKey = (sessions ?? [])
    .filter((session) => session.status === 'active' && session.user)
    .map((session) => session.user!.id)
    .sort()
    .join(',');
  useEffect(() => {
    setSignedInAccountIds(signedInKey ? signedInKey.split(',') : []);
    registeredUserRef.current = null;
  }, [signedInKey]);
  useEffect(() => {
    if (!isSignedIn) return;
    if (!userId || registeredUserRef.current === userId) return;
    // This checks/registers an existing grant only. Native prompting belongs to
    // the contextual value events below, never launch or onboarding.
    // Deferred past first paint: checking/registering a grant is not needed to show a screen.
    // The ref is set when the work runs, so a cancelled (re-rendered) pass retries.
    return runAfterFirstPaint(() => {
      if (registeredUserRef.current === userId) return;
      registeredUserRef.current = userId;
      void registerGrantedPushToken(userId, api);
    });
  }, [api, isSignedIn, userId, signedInKey]);
  return null;
}

/**
 * Lets a notification tap switch to the account the push is for before
 * opening its screen (lib/notificationNavigation.ts).
 */
function NotificationAccountSwitcherBridge() {
  const { userId } = useAuth();
  const { sessions, setActive } = useSessionList();
  const userIdRef = useRef(userId);
  userIdRef.current = userId;
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  useEffect(() => {
    configureNotificationAccountSwitcher({
      currentAccountId: () => userIdRef.current,
      async switchTo(accountId) {
        const target = (sessionsRef.current ?? []).find(
          (session) => session.status === 'active' && session.user?.id === accountId,
        );
        if (!target || !setActive) return false;
        await setActive({ session: target.id });
        return true;
      },
    });
    return () => configureNotificationAccountSwitcher(null);
  }, [setActive]);
  return null;
}

function MarketingPixelTracker() {
  const canUseMarketing = useCanUseMarketing();
  const segments = useSegments();
  const routeKey = `/${segments.join('/')}`;

  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const initialized = setMarketingPixelConsent(canUseMarketing);
    if (!canUseMarketing || !initialized) return;
    trackMarketingPixelEvent('PageView', {
      path: typeof window !== 'undefined' ? window.location.pathname : routeKey,
    });
  }, [canUseMarketing, routeKey]);

  return null;
}

function RootLayoutNav() {
  const segments = useSegments();
  const navigationKey = focusedNavigationKey(useRootNavigationState());
  const { isEnabled } = useFeatureFlags();
  const route = segments[segments.length - 1] ?? '';
  const gatedRoutes: Partial<Record<string, FeatureFlagKey>> = {
    'design-ai-photoshoot': 'aiPhotoShoot',
    boost: 'boosts',
    'manufacturer-hub': 'manufacturerHub',
    'manufacturer-find': 'manufacturerHub',
    'manufacturer-category': 'manufacturerHub',
  };
  const feature = gatedRoutes[route];
  const pathname = segments.join('/');

  useEffect(() => {
    // No-op outside dev / perf builds (lib/perf.ts).
    recordNavigationStart(pathname || '/', queryClient);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  useEffect(() => markNavigationCommit(pathname || '/'), [pathname, navigationKey]);
  // The "next push has no transition" flag is for that one push only.
  useEffect(() => clearAnimationOverride(), [navigationKey]);

  return <RootLayoutRuntime featurePaused={!!feature && !isEnabled(feature)} />;
}

// Route changes belong to the small observer above, not this entire tree of
// notification, auth, consent and modal hosts. Context-consuming descendants
// still receive their own navigation/auth/theme updates normally.
const RootLayoutRuntime = React.memo(function RootLayoutRuntime({ featurePaused }: { featurePaused: boolean }) {
  const router = useRouter();
  const api = useApi();
  const { userId } = useAuth();
  const { role } = useRole();
  const handledNotificationIdsRef = useRef(new Set<string>());
  const [backgroundReady, setBackgroundReady] = useState(false);
  useEffect(() => runAfterFirstPaint(() => {
    // Connectivity polling/replay is non-critical; don't start it while
    // the first screen's layout and images are being committed.
    startOfflineSync();
    setBackgroundReady(true);
  }), []);
  useEffect(() => {
    if (!userId && !isBuyerDevPreview() && !isSellerDevPreview()) return;
    let cancelWarmup = () => {};
    const cancelPaint = runAfterFirstPaint(() => {
      cancelWarmup = scheduleRouteWarmup(prefetchRouteCode, role);
    });
    return () => { cancelPaint(); cancelWarmup(); };
  }, [role, userId]);

  // Cold-start fallback reading: the navigator has painted and settled.
  useEffect(() => runAfterFirstPaint(recordShellInteractive), []);

  useEffect(() => {
    return runAfterFirstPaint(() => { void flushNotificationEvents(api, userId); });
  }, [api, userId]);

  useEffect(() => {
    if (Platform.OS === 'web' || !backgroundReady) return;
    // Leave Expo's last response intact until Clerk has resolved the account
    // that owns the account-scoped durable event outbox.
    if (!userId) return;

    const trackNotificationEvent = (
      notification: Notifications.Notification,
      eventType: 'receipt' | 'open' | 'tap',
    ) => {
      const notificationId = notification.request.content.data?.notificationId;
      if (typeof notificationId !== 'string' || !notificationId) return Promise.resolve();
      return captureNotificationEvent(api, userId, {
        notificationId,
        eventType,
        occurredAt: new Date().toISOString(),
      });
    };

    const navigateFromNotification = createNotificationResponseHandler(
      { push: (href) => router.push(href as never) },
      handledNotificationIdsRef.current,
    );

    const handleNotificationResponse = (response: Notifications.NotificationResponse) => {
      if (handleNotificationAction(response, { push: (href) => router.push(href as never) })) return;
      void Promise.all([
        trackNotificationEvent(response.notification, 'open'),
        trackNotificationEvent(response.notification, 'tap'),
      ]).catch(() => {
        // Navigation remains available if local analytics persistence fails.
      });
      navigateFromNotification(response);
    };

    const subscription = Notifications.addNotificationResponseReceivedListener(
      handleNotificationResponse,
    );
    void hydrateSaleAlertPrefs(userId ?? null);
    const receiptSubscription = Notifications.addNotificationReceivedListener(
      (notification) => {
        void trackNotificationEvent(notification, 'receipt').catch(() => {});

        // The OS alert is suppressed while foregrounded (see the handler
        // above) — this is the themed banner taking its place.
        const content = notification.request.content;
        const data = (content.data ?? {}) as Record<string, unknown>;
        if (typeof content.title === 'string') {
          showNotificationBanner({
            id: notification.request.identifier,
            title: content.title,
            body: typeof content.body === 'string' ? content.body : '',
            category: typeof data.category === 'string' ? data.category : undefined,
            data,
            haptic: bannerHapticFor(data, getSaleAlertPrefs()),
          });
        }

        // Thread Cash sent to me: every balance on screen refetches now.
        if (isThreadCashNotification(data)) emitThreadCashChanged();

        // Refresh the in-app feed so the unread badge count picks up this
        // notification immediately rather than waiting for the feed screen
        // to be opened.
        void getFeedNotifications()
          .catch(() => {})
          .then(() => syncNotificationBadge());
      },
    );
    void Notifications.getLastNotificationResponseAsync()
      .then(async (response) => {
        if (!response) return;
        // Expo's last response is the only recoverable cold-start record. Do
        // not clear it until both events are durably written to the outbox.
        await Promise.all([
          trackNotificationEvent(response.notification, 'open'),
          trackNotificationEvent(response.notification, 'tap'),
        ]);
        navigateFromNotification(response);
        await Notifications.clearLastNotificationResponseAsync();
      })
      .catch(() => {
        // Notification response handling is best-effort; normal app startup
        // should never be blocked by an unavailable native notification API.
      });

    return () => {
      subscription.remove();
      receiptSubscription.remove();
    };
  }, [api, router, userId, backgroundReady]);

  if (featurePaused) {
    return (
      <View style={{ flex: 1, backgroundColor: 'transparent', alignItems: 'center', justifyContent: 'center', padding: 28, gap: 12 }}>
        <Text style={{ color: '#F5F5F7', fontFamily: FONT.bold, fontSize: 22, textAlign: 'center' }}>
          Temporarily unavailable
        </Text>
        <Text style={{ color: MUTED, fontFamily: FONT.regular, fontSize: 15, lineHeight: 20, textAlign: 'center' }}>
          This feature is paused while we make improvements. Your existing work is still safe.
        </Text>
        <PrimaryButton
          label="Go back"
          small
          style={{ marginTop: 8 }}
          onPress={() => {
            if (router.canGoBack()) {
              goBackOr(router);
            } else {
              router.replace('/');
            }
          }}
        />
      </View>
    );
  }

  return (
    <View onTouchStart={onRootTouchStart} onTouchEnd={noteTouchEnd} onTouchCancel={noteTouchEnd} style={{ flex: 1, flexDirection: 'column' }}>
      <View
        testID="expo-go-startup-ready"
        accessibilityLabel="Brandthread startup ready"
        accessible
        pointerEvents="none"
        style={{ position: 'absolute', width: 1, height: 1, opacity: 0.01 }}
      />
      <StoreContextBanner />
      <NotificationBanner />
      <NetworkNoticeBanner />
      <OfflineBanner />
      <ActionSheetHost />
      <PushPrePromptHost />
      {backgroundReady && <React.Suspense fallback={null}><SystemSurfacesBridge /></React.Suspense>}
      <Pressable onPress={dismissKeyboardUnlessTextInput} accessible={false} style={{ flex: 1 }}>
        <View style={{ flex: 1 }}>
          <AppStack />
          <PackerRouteGuard />
        </View>
      </Pressable>
      <StatusBarScrollEdge />
      <SellerBarGate />
      <WhatsNewHost />
      <AuthGate />
      <ServiceConfigurer />
      {backgroundReady && (
        <React.Suspense fallback={null}>
          <RealtimeBridge />
          <PushRegistrar />
          <NotificationAccountSwitcherBridge />
          <AffiliateRefCapture />
          <MarketingPixelTracker />
          <AnalyticsBridge />
        </React.Suspense>
      )}
      <LegalAcceptanceGate />
      <AiConsentSheet />
      <AppLockGate />
      <AppAlertHost />
      <ToastHost />
      <UploadHairline />
      <ContextMenuHost />
      <ForceUpdateGate />
      <AppSettingsEffects />
    </View>
  );
});

// Route observers above must update on navigation. The static registration of
// hundreds of screens must not be rebuilt with them on every tap.
const AppStack = React.memo(function AppStack() {
  return (
      <Stack
        // Per-screen error boundary: Expo Router wraps every root-stack route
        // in its own instance, so a render crash in one screen shows a
        // Retry/back fallback for that screen only instead of the whole-app
        // ErrorBoundary above. The (tabs)/(buyer) group layouts install their
        // own per-tab boundary (TabScreenErrorFallback).
        unstable_screenErrorBoundary={ScreenErrorFallback}
        screenLayout={({ children, route, options, navigation }) => (
          <RetainedScene navigation={navigation}>
          <IsolatedStackScene routeName={route.name} presentation={(options as { presentation?: string } | undefined)?.presentation}>
            <GuestRouteBoundary routeName={route.name}>{children}</GuestRouteBoundary>
          </IsolatedStackScene>
          </RetainedScene>
        )}
        screenOptions={{
          headerShown: false,
          freezeOnBlur: true,
          animation: 'ios_from_right',
          // Design-system push duration (constants/motion.ts SCREEN_PUSH_MS) —
          // Android honors this exactly; iOS uses its native, equivalent-feel push.
          animationDuration: SCREEN_PUSH_MS,
          gestureEnabled: true,
          contentStyle: OPAQUE_SCREEN_CONTENT,
        }}
      >
        {/* Boot: "/" renders BootScreen until AuthGate redirects */}
        <Stack.Screen name="index"          options={{ headerShown: false, animation: 'fade', animationDuration: FADE_MS }} />
        {/* Auth & onboarding */}
        <Stack.Screen name="splash"         options={{ headerShown: false, animation: 'fade', animationDuration: FADE_MS }} />
        <Stack.Screen name="sign-in"        options={{ headerShown: false }} />
        <Stack.Screen name="forgot-password" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="onboarding"        options={{ headerShown: false, gestureEnabled: false }} />
        <Stack.Screen name="access-code"       options={{ headerShown: false, gestureEnabled: false }} />
        <Stack.Screen name="thread-explainer"  options={{ headerShown: false, animation: 'fade', animationDuration: FADE_MS, gestureEnabled: false }} />
        {/* Main app */}
        <Stack.Screen name="(tabs)"         options={{ headerShown: false }} />
        <Stack.Screen name="(buyer)"        options={{ headerShown: false }} />
        {NAVIGATION_ISOLATION_TEST ? (
          <Stack.Screen name="navigation-isolation-probe" options={{ headerShown: false, animation: 'none', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        ) : null}
        {/* Feature screens */}
        <Stack.Screen name="brand"            options={{ headerShown: false }} />
        <Stack.Screen name="seller-profile"   options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="seller-verification" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="create-post"      options={{ headerShown: false, animation: 'slide_from_bottom', presentation: 'fullScreenModal', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="post-analytics"   options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="post-captions-edit" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="setup"            options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="ai-studio"        options={{ headerShown: false }} />
        <Stack.Screen name="product-editor"   options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="plans"            options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="settings"         options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="design-canvas"    options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="manufacturer"     options={{ headerShown: false }} />
        <Stack.Screen name="finance" options={() => ({ headerShown: false, animation: consumeAnimationOverride('ios_from_right') })} />
        <Stack.Screen name="customers" options={() => ({ headerShown: false, animation: consumeAnimationOverride('ios_from_right') })} />
        <Stack.Screen name="shipping"         options={{ headerShown: false }} />
        <Stack.Screen name="team"             options={{ headerShown: false }} />
        <Stack.Screen name="team-invite"      options={{ headerShown: false }} />
        <Stack.Screen name="community" options={() => ({ headerShown: false, animation: consumeAnimationOverride('ios_from_right') })} />
        <Stack.Screen name="payments"         options={{ headerShown: false }} />
        <Stack.Screen name="integrations/klaviyo" options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="edit-profile"     options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="store-setup-name" options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="store-setup-brand" options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="store-setup-socials" options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        {/* Seller dashboard screens */}
        <Stack.Screen name="order-detail"     options={{ headerShown: false, animation: 'ios_from_right' }} />
        {/* Creation flows slide up; the profile retains its explicit modal. */}
        <Stack.Screen name="add-product" options={({ route }) => {
            const asModal = (route.params as { presentation?: string } | undefined)?.presentation === 'modal';
            return asModal
              ? { headerShown: false, presentation: 'modal', animation: 'slide_from_bottom', contentStyle: OPAQUE_SCREEN_CONTENT }
              : { headerShown: false, presentation: 'fullScreenModal', animation: consumeAnimationOverride('slide_from_bottom'), contentStyle: OPAQUE_SCREEN_CONTENT };
          }} />
        <Stack.Screen name="product-detail"   options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="product-store"    options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="product-import"   options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="store-builder"    options={{ headerShown: false }} />
        <Stack.Screen name="content" options={() => ({ headerShown: false, animation: consumeAnimationOverride('ios_from_right') })} />
        <Stack.Screen name="ai-helper" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="notifications-settings" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="notification-settings-page" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="notification-channels" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="sms-order-updates" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="help"             options={{ headerShown: false }} />
        <Stack.Screen name="tech-pack-generator" options={{ headerShown: false }} />
        {/* Manufacturer Hub screens */}
        <Stack.Screen name="manufacturer-hub" options={() => ({ headerShown: false, animation: consumeAnimationOverride('ios_from_right') })} />
        <Stack.Screen name="manufacturer-profile"  options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="manufacturer-find"     options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="manufacturer-category" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="quote-request"         options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="quote-detail"          options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="quote-compare"         options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="sample-detail"         options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="production-detail"     options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="cancel-request"        options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="manufacturer-messages" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="invite-manufacturer"   options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="return-detail"       options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="refund-detail"       options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="dispute-detail"      options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="disputes"            options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-order-detail"  options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-order-tracking" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="store-generate"       options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="store-generating"     options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="store-theme-picker"   options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="store-preview"        options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="store-editor"         options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="store-sections"       options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="store-collections"    options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="store-pages"          options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="store-nav"            options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="store-settings"       options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="store-policies"       options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="store-seo"            options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="store-domain"         options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="growth-links" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="growth-link-new" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="growth-link-detail" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="link-in-bio" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="link-in-bio-stats" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="store-pixels" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="store-publish"        options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="store-versions"       options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="store-from-logo"      options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="store-from-moodboard" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="store-from-social"    options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="store-ai-improve"     options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        {/* Analytics screens */}
        <Stack.Screen name="analytics-reports"     options={{ headerShown: false, animation: 'ios_from_right' }} />
        {/* Buyer commerce screens */}
        <Stack.Screen name="buyer-product-detail"  options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="draw-entry" options={{ headerShown: false, presentation: 'modal', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="draw-result" options={{ headerShown: false, presentation: 'modal', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        {/* The shared photo owns this route's entrance motion. Keep the
            interactive edge back-swipe without a second slide-in animation. */}
        <Stack.Screen name="thread-product-detail" options={{ headerShown: false, animation: 'none', gestureEnabled: true }} />
        <Stack.Screen name="ip-report"             options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-checkout"        options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="checkout-return"       options={{ headerShown: false, animation: 'none' }} />
        <Stack.Screen name="checkout-gift-message" options={{ headerShown: false, animation: 'ios_from_right' }} />
        {/*
          slide_from_bottom (not 'none'): Buy now from the Shop sheet needs a
          full-screen cover that slides up over BOTH the feed and the sheet in
          one motion — the sheet is removed the instant this push starts (see
          ShopProductSheet.handleBuyNow), so there is never a frame where the
          incoming Checkout and the outgoing sheet are both visible/animating
          at once. 'none' previously left this route with no transition of
          its own, which is what let the sheet's own trailing dismiss
          animation become the only visible motion, reading as Checkout
          appearing underneath a still-open sheet.
        */}
        <Stack.Screen name="thread-checkout"       options={{ headerShown: false, animation: 'slide_from_bottom', gestureEnabled: false }} />
        <Stack.Screen name="buyer-return-request"  options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-problem-report"  options={{ headerShown: false, animation: 'ios_from_right' }} />
        {/* return-request is an alias used by existing buyer-order-detail */}
        <Stack.Screen name="return-request"        options={{ headerShown: false, animation: 'ios_from_right' }} />
        {/* Buyer social screens */}
        <Stack.Screen name="buyer-conversation"      options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="seller-inbox"            options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="seller-conversation"     options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-other-profile"     options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-friend-requests"   options={{ headerShown: false, animation: 'ios_from_right' }} />
        {/* Full-screen search — its own page (TikTok-style), not a tab-bar
            morph: back button, search field, instant suggestions, tabbed
            results. A sibling of (buyer), so BuyerTabBar never mounts over
            it — the floating bar is hidden automatically. */}
        <Stack.Screen name="buyer-search"            options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-story-viewer"      options={{ headerShown: false, animation: 'slide_from_bottom', presentation: 'fullScreenModal', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="story-mention-viewer"    options={{ headerShown: false, animation: 'slide_from_bottom', presentation: 'fullScreenModal', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="story-mentions"          options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-story-create"      options={{ headerShown: false, animation: 'slide_from_bottom', presentation: 'fullScreenModal', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="buyer-notifications"     options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="activity-center"         options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="seller-activity" options={() => ({ headerShown: false, animation: consumeAnimationOverride('ios_from_right') })} />
        <Stack.Screen name="activity-people"         options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-privacy-settings"  options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="profile-music-picker"    options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="privacy"                 options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="terms"                   options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="community-guidelines"    options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="seller-agreement"        options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="refund-policy"           options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-saved"             options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="closet-outfit"           options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="wrapped"                 options={{ headerShown: false, animation: 'fade' }} />
        <Stack.Screen name="buyer-collection"        options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-blocked"              options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-payment-methods"     options={{ headerShown: false, animation: 'ios_from_right' }} />
        {/* Live Shopping */}
        <Stack.Screen name="seller-go-live" options={() => ({ headerShown: false, animation: consumeAnimationOverride('slide_from_bottom'), presentation: 'fullScreenModal', contentStyle: OPAQUE_SCREEN_CONTENT })} />
        <Stack.Screen name="seller-live"     options={{ headerShown: false, animation: 'slide_from_bottom', presentation: 'fullScreenModal', gestureEnabled: false, contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="seller-live-summary" options={{ headerShown: false, animation: 'fade', presentation: 'fullScreenModal', gestureEnabled: false, contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="buyer-live"      options={{ headerShown: false, animation: 'slide_from_bottom', presentation: 'fullScreenModal', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="live"            options={{ headerShown: false, animation: 'slide_from_bottom', presentation: 'fullScreenModal', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="live-moderation"    options={{ headerShown: false, animation: 'ios_from_right', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="live-cohost"        options={{ headerShown: false, animation: 'ios_from_right', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="live-cohost-invite" options={{ headerShown: false, animation: 'ios_from_right', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="live-summary"       options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="live-feed"       options={{ headerShown: false, animation: 'slide_from_bottom', presentation: 'fullScreenModal', contentStyle: OPAQUE_SCREEN_CONTENT }} />

        <Stack.Screen name="buyer-muted"               options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-hidden-posts"        options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-restricted"          options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-settings"        options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-addresses"       options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="appearance"             options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-settings-detail" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="open-source-licenses"  options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-account-center"  options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-personal-details" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-my-sizes" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="find-friends-contacts" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-security"        options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-download-data"   options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="seller-data-export"    options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-close-friends"   options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-story-hidden"    options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-pending-tags"    options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="seller-close-friends"  options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-your-activity"   options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-recently-watched" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-reposts" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-archive"         options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-qr-code"              options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-post-viewer"         options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="quote-post"                options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="stitch-post"               options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="fit-check-product"         options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="repost-request"            options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-drop-detail"        options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-category"           options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-trending"           options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="seller-drop-hype"         options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-rising-brands"      options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="seller-push-broadcast" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="seller-push-broadcast-results" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="seller-giveaways" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="seller-giveaway-create" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="seller-giveaway-detail" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="seller-ip-cases" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="seller-counter-notice" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="giveaway" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="drop-waitlist"            options={{ headerShown: false, animation: 'ios_from_right' }} />

        <Stack.Screen name="buyer-highlights-manager"  options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-highlight-stories"   options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="buyer-report"            options={{ headerShown: false, animation: 'slide_from_bottom', presentation: 'modal', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="buyer-post-comments"     options={{ headerShown: false, animation: 'slide_from_bottom', presentation: 'modal', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="ai-brain"         options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="ai-settings"      options={{ headerShown: false, animation: 'ios_from_right' }} />
        {/* Design Studio screens */}
        <Stack.Screen name="design" options={() => ({ headerShown: false, animation: consumeAnimationOverride('ios_from_right') })} />
        <Stack.Screen name="design-project"           options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="design-garment"           options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="design-templates"         options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="design-brand-assets"      options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="design-text-to-design" options={() => ({ headerShown: false, animation: consumeAnimationOverride('ios_from_right') })} />
        <Stack.Screen name="design-upload-sketch"     options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="design-mockup-to-model" options={() => ({ headerShown: false, animation: consumeAnimationOverride('ios_from_right') })} />
        <Stack.Screen name="design-ai-photoshoot" options={() => ({ headerShown: false, animation: consumeAnimationOverride('ios_from_right') })} />
        <Stack.Screen name="design-prompt-edit"       options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="design-bg-removal" options={() => ({ headerShown: false, animation: consumeAnimationOverride('ios_from_right') })} />
        <Stack.Screen name="design-bg-replace"        options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="design-campaign" options={() => ({ headerShown: false, animation: consumeAnimationOverride('ios_from_right') })} />
        <Stack.Screen name="meta-ads-connect"         options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="meta-ads-setup"           options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="meta-ads-manage"          options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="design-mockup-preview"    options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="design-export"            options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="design-versions"          options={{ headerShown: false, animation: 'ios_from_right' }} />
        {/* Settings sub-screens */}
        <Stack.Screen name="billing"            options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="users"              options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="roles"              options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="security"           options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="team-activity"      options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="general-settings"   options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="push-notifications" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="biometric-unlock"   options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="payout-setup" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="payouts" options={() => ({ headerShown: false, animation: consumeAnimationOverride('ios_from_right') })} />
        <Stack.Screen name="fees"               options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="payout-schedule"    options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="payout-detail"      options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="recoveries" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="thread-cash-history" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="thread-cash-ledger" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="statements" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="subscription"       options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="share-store"        options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        {/* The simple store website (brandthread.app/@handle): home, Design editor, Settings. */}
        <Stack.Screen name="my-store"           options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="store-product"      options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="store-profile"      options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="store-live"         options={{ headerShown: false, animation: 'fade', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="quick-import"       options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="launch-checklist"   options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="launch-publish"     options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="store-preview-as-buyer" options={{ headerShown: false, animation: 'fade', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="product-size-chart" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="product-page-details" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="product-bundles"    options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="product-bundle-edit" options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="product-pairings" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="mystery-box-edit" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="product-video" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="product-launches" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="membership-levels" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="waitlist-demand" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="products-bulk-edit" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="product-seo" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="product-variants" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="size-chart-templates" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="size-chart-template-edit" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="size-chart-template-apply" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="bundle-detail"      options={{ headerShown: false, animation: 'ios_from_right', presentation: 'card', contentStyle: OPAQUE_SCREEN_CONTENT }} />
        <Stack.Screen name="community-chat"     options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="community-members"  options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="community-create"   options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="community-join"     options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="freelancer-profile" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="freelancer-apply"   options={{ headerShown: false, animation: 'slide_from_bottom' }} />
        <Stack.Screen name="freelancer-jobs"    options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="manufacturer-onboard" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="request-sample"     options={{ headerShown: false, animation: 'ios_from_right' }} />
        {/* AI Studio sub-screens */}
        <Stack.Screen name="ai-mockup-chat"     options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="ai-photography-chat" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="lifestyle-images"   options={{ headerShown: false, animation: 'ios_from_right' }} />
        {/* Store settings sub-screens */}
        <Stack.Screen name="customer-accounts" options={() => ({ headerShown: false, animation: consumeAnimationOverride('ios_from_right') })} />
        <Stack.Screen name="customer-privacy"   options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="taxes-duties" options={() => ({ headerShown: false, animation: consumeAnimationOverride('ios_from_right') })} />
        <Stack.Screen name="shipping-delivery"  options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="locations"          options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="languages"          options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="app-language"       options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="metafields"         options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="metafield-definitions" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="mobile-app-builder" options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="orders"             options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="checkout"           options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="shopping-preferences"    options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="account-type-settings"   options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="login-methods"           options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="change-password"         options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="change-email"            options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="change-phone"            options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="backup-codes"            options={{ headerShown: false, animation: 'ios_from_right' }} />
        <Stack.Screen name="disable-two-factor"      options={{ headerShown: false, animation: 'ios_from_right' }} />
        {/* Account switching is a sheet on the profile screen now — see
            components/AccountSwitcherSheet.tsx — not a pushed route. */}
      </Stack>
  );
});

function RootLayout() {
  useEffect(() => {
    // Fire-and-forget: warms the Appearance screen's icon/theme thumbnails
    // in the background so it never has to show a loading/fade state for a
    // bitmap that was already resolved before the screen ever mounts. Never
    // gates app-ready — a slow preload just means the first Appearance visit
    // pays the (already-fast, bundled-locally) resolve cost instead.
    // Deferred until after the first paint: it is only ever needed when the
    // user opens Appearance, so it must not compete with the first screen.
    return runAfterFirstPaint(() => { void preloadAppearanceAssets(); });
  }, []);

  // UI text is still system-native. Only the six used icon faces preload
  // behind the existing intro, with a bounded wait and per-glyph readiness.
  const appReady = useSyncExternalStore(subscribeIconFonts, getIconFontBootReady, getIconFontServerReady);

  const appTree = (
    <SafeAreaProvider>
      <PhoneFrameSafeArea>
      <ErrorBoundary>
        <PersistQueryClientProvider
          client={queryClient}
          persistOptions={{ persister: queryPersister, maxAge: 24 * 60 * 60_000, buster: cacheStamp() }}
        >
          <GestureHandlerRootView style={{ flex: 1 }}>
          <KeyboardProvider>
            <CookieConsentProvider>
            <AppThemeProvider>
              <DisplayPrefsProvider>
              <AppIconProvider>
                <RoleProvider>
                  <SellerShellProvider>
                    <RevenueCatProvider>
                      <FeatureFlagProvider>
                        <UndoToastProvider>
                          <CelebrationHost>
                            <RuntimeThemeShell>
                              <ThreadPullProvider>
                                <CallSessionProvider>
                                  <FirstRunTipsProvider>
                                    <ReportSheetProvider>
                                      <QuickAccountSwitchProvider>
                                        <RootLayoutNav />
                                      </QuickAccountSwitchProvider>
                                    </ReportSheetProvider>
                                    <GlobalCallOverlay />
                                    <PerfOverlay />
                                    <SaveHeartHost />
                                    <ShareStoreSheetHost />
                                    <SharedPhotoOverlay />
                                    <PhotoZoomHost />
                                  </FirstRunTipsProvider>
                                </CallSessionProvider>
                              </ThreadPullProvider>
                            </RuntimeThemeShell>
                          </CelebrationHost>
                        </UndoToastProvider>
                      </FeatureFlagProvider>
                    </RevenueCatProvider>
                  </SellerShellProvider>
                </RoleProvider>
              </AppIconProvider>
              </DisplayPrefsProvider>
            </AppThemeProvider>
            </CookieConsentProvider>
          </KeyboardProvider>
          </GestureHandlerRootView>
        </PersistQueryClientProvider>
      </ErrorBoundary>
      </PhoneFrameSafeArea>
    </SafeAreaProvider>
  );

  return (
    <AppIntroSplash ready={appReady}>
      <ClerkLoadErrorBoundary>
        <ClerkProvider publishableKey={publishableKey} tokenCache={tokenCache} proxyUrl={proxyUrl}>
          {PREVIEW_SESSION_ROLE || DEV_BYPASS_ROLE ? (
            // Explicit / persisted dev previews and the local dev bypass render without waiting for Clerk.
            appTree
          ) : (
            <>
              <ClerkLoading>
                <ClerkBootGate />
              </ClerkLoading>
              <ClerkLoaded>{appTree}</ClerkLoaded>
            </>
          )}
        </ClerkProvider>
      </ClerkLoadErrorBoundary>
    </AppIntroSplash>
  );
}

export default wrapRootComponent(RootLayout);

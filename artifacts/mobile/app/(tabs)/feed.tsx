import { haptics, hapticLight, hapticMedium, hapticSelection, haptic, hapticFollow } from '@/lib/haptics';

import { spotlightPagePropsEqual } from '@/lib/feedPageMemo';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useThreadRefresh } from '@/components/ui/ThreadRefresh';
import { resolveAspect } from '@/lib/mediaFrame';
import { goBackOr } from '@/lib/navigation/goBackOr';
import { useShopperRoutes } from '@/hooks/useShopperRoutes';

import { DEMO_RUNWAY_VIDEO_SOURCES, DEMO_RUNWAY_VIDEO_URIS } from '@/lib/demoMedia';

import { UploadProgressPill } from '@/components/feed/UploadProgressPill';
import { View, Text, StyleSheet, FlatList, TouchableOpacity, TouchableWithoutFeedback, Animated, TextInput, Modal, Pressable, PanResponder, AccessibilityInfo, ScrollView, RefreshControl, ActivityIndicator, Easing, useWindowDimensions, type LayoutChangeEvent, type ViewToken, Platform, type ImageSourcePropType } from 'react-native';
import { KeyboardAvoidingView } from '@/components/KeyboardProviderCompat';

import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useHeaderTopInset } from '@/hooks/useHeaderTopInset';

import { FontAwesome } from '@expo/vector-icons';

import { Icon } from '@/components/ui/Icon';

import { useRouter, useIsFocused, useScrollToTop, useLocalSearchParams, useNavigation } from 'expo-router';

import { useReportSheet } from '@/components/safety/ReportSheet';

import { useAuth, useUser } from '@clerk/expo';
import { useBlockAction } from '@/lib/useBlockAction';

import { ForYouEmptyShop } from '@/components/feed/ForYouEmptyShop';

import { useSignInGate } from '@/hooks/useSignInGate';

import AsyncStorage from '@react-native-async-storage/async-storage';
import { createThreadFeedCursor, getSellerFollowStates, getThreadPostsPage, setSellerFollowing, subscribeSocial, type SellerThreadPost } from '@/services/socialService';

import { confirmSponsoredImpression } from '@/services/sponsoredService';

import { getThreadsFirstPage } from '@/services/threadsFollowedFirst';
import { BTS_LABEL_TEXT, type PostProductMention } from '@/lib/captionMentions';
import * as Haptics from 'expo-haptics';
import { isPreviewDemoMode, isBuyerDevPreview } from '@/lib/devPreview';


import { LinearGradient } from 'expo-linear-gradient';

import { useVideoPlayer, VideoView, type VideoSource } from 'expo-video';
import { canPlayFeedAudio, observeFeedVideoFrame } from '@/lib/feedVideoPresentation';

import { useMeaningfulVideoWatch } from '@/hooks/useMeaningfulVideoWatch';

import { useFeedWatchSignals } from '@/hooks/useFeedWatchSignals';

import { useAppActive } from '@/hooks/useAppActive';

import { Asset } from 'expo-asset';

import { Image as ExpoImage } from 'expo-image';

import { prefetchImage } from '@/lib/prefetch';

import { enqueueEngagementRetry, isRetryableFailure, setEngagementRetryExecutor, startEngagementRetryQueuePump } from '@/lib/engagementRetryQueue';

import { computeJustDroppedDrops, type FollowedDrop } from '@/lib/justDroppedDrops';

import { useApi, type RecommendedBrand } from '@/lib/api';

import { useSettled } from '@/lib/animationUtils';

import { BG, SCREEN_BG, SURFACE, CARD, OVERLAY, BORDER, BORDER_SUBTLE, FG, MUTED, SUBTLE, ON_DARK, ON_DARK_MUTED, SUCCESS, RED, GOLD, FONT, FS, SP, RADIUS, COMP, ICON, ANIM, GRID_MAX_WIDTH } from '@/lib/theme';

import { useAppTheme } from '@/contexts/AppThemeContext';

import { matchesGuestMutedWords, readGuestMutedWords } from '@/lib/guestMutedWords';
import { LoadingSkeleton, PressableScale, SkeletonText } from '@/components/BrandthreadUI';
import { EmptyState, ListSkeleton, ResponsiveContainer } from '@/components/layout';

import { CachedImage } from '@/components/CachedImage';

import { SponsoredAdCard } from '@/components/ads/SponsoredAdCard';

import { useFeedAds } from '@/hooks/useFeedAds';

import { isSponsoredFeedItem, type SponsoredFeedItem } from '@/lib/feedAds';

import { useThreadPull } from '@/contexts/ThreadPullTransitionContext';

import { verticalPagerListProps, VERTICAL_PAGER_VIEWABILITY } from '@/lib/feedPager';

import { FEED_VIDEO_BUFFER_OPTIONS, pickPlaybackUri, remoteVideoUri, shouldRevealVideo, withVideoCaching } from '@/lib/videoPreload';
import { beginFeedVideoTiming, completeFeedVideoTiming } from '@/lib/feedVideoTiming';

import { useFeedVideoPreload } from '@/hooks/useFeedVideoPreload';
import { recordFeedVideoError } from '@/lib/feedVideoDiagnostics';

import { FEED_FRAME_SAMPLER_PROPS, mark as perfMark, useScreenInteractive } from '@/lib/perf';

import { getLiveDirectory, useOpenLive } from '@/lib/live/useLiveDirectory';

import { LiveHostRing } from '@/components/live/LiveAvatarRing';

import { ClaimedRemainingLabel, TimeRemainingLabel, UrgencyBar, HighDemandSectionHead, URGENCY_UNITS_THRESHOLD, type CommerceSignalData } from '@/components/CommerceSignal';

import { ShopProductSheet, type ShopSheetSelection } from '@/components/ShopProductSheet';

import { FeedGestureGuide } from '@/components/FeedGestureGuide';
import { BuyerNavIcon } from '@/components/buyer-nav/BuyerNavIcon';

import { hasSeenFeedGestureGuide, markFeedGestureGuideSeen } from '@/lib/feedGestureGuideStorage';


import { getCachedFeedPosts, getFollowGraphVersion, hydrateFeedPostsCache, setCachedFeedPosts } from '@/lib/feedPostsCache';

import { useCommentCountDelta } from '@/lib/commentCountBus';
import { emitSaveHeartEvent } from '@/lib/saved/saveHeartBus';
import { savedPostToast } from '@/lib/saved/savedPostToast';
import type { BuyerProduct } from '@/services/cartTypes';
import { getCart } from '@/services/cartService';

import { EngagementButton, FeedToastProvider, useFeedToast } from '@/components/EngagementButton';

import { formatCount, isUUID as isUUIDId } from '@/lib/engagementUtils';

import { ThreadShareSheet } from '@/components/ThreadShareSheet';
import { ThreadCommentsSheet } from '@/app/buyer-post-comments';

import { useCartBadgeBump } from '@/hooks/useCartBadgeBump';
import { TickingCount } from '@/components/motion/TickingCount';
import { NewPostsPill, useNewPostsCheck } from '@/components/buyer-feed/NewPostsPill';
import { NEW_POSTS_CHECK_LIMIT } from '@/lib/feed/newPostsPill';
import { edgeTapDirection } from '@/lib/feed/edgeTap';

import { useBuyerTabBarInset, useBuyerTabBarMetrics, useBuyerTabBarTopInset } from '@/components/buyer-nav/buyerTabBarMetrics';

import { Sheet } from '@/components/ui/BottomSheet';

import ActivityBellButton from '@/components/ActivityBellButton';
import { RADII, radius } from '@/constants/radii';

import { minHitSlop } from '@/lib/hitSlop';

import { TABULAR_NUMS } from '@/constants/typography';

import { getVideoFeedPage, loadExactCreatorVideoReplay, loadVideoFeedThrough } from '@/services/profileService';

import { profileHref, type VideoFeedSource } from '@/lib/profileNavigation';
import { RAIL_RIGHT, RAIL_DISC_TO_PROGRESS, RightActionRail } from '@/components/buyer-feed/RightActionRail';
import { PausedPlayIcon } from '@/components/buyer-feed/PausedPlayIcon';
import { useFeedSound } from '@/hooks/useFeedSound';
import { TapHeartBurst } from '@/components/buyer-feed/TapHeartBurst';
import { persistPostAction, postActionPending, subscribePostEngagement } from '@/lib/postEngagement';
import { loadDiscoverAnchorPost, loadDiscoverPlayerPage } from '@/lib/discoverPlayerQueue';
import { CaptionBlock, CAPTION_BLOCK_HEIGHT_WITH_REPOST } from '@/components/buyer-feed/CaptionBlock';
import { PollCard } from '@/components/social/PollCard';
import { ShopTagPill } from '@/components/buyer-feed/ShopSideTab';

import { LongPressMenu, type NotInterestedReason } from '@/components/buyer-feed/LongPressMenu';

import { CaptionsOverlay, type CaptionSegment } from '@/components/social/CaptionsOverlay';

import { useCaptionsPreference, useReadyCaptionTrack, type CaptionTrack } from '@/lib/captions';

import { saveVideoToPhotos } from '@/lib/saveVideoToPhotos';

import { buildPostUrl } from '@/lib/shareLinks';

import * as Clipboard from 'expo-clipboard';
import { useFeatureFlag } from '@/contexts/FeatureFlagContext';

import { finishedVideoIds, loadFinishedVideos, markVideoFinished, reachedEnd, unseenFirst } from '@/lib/finishedVideos';

import { useDataSaverSetting } from '@/hooks/useDataSaverSetting';
import { useProductSoldOut } from '@/hooks/useProductSoldOut';
import { DiscoverEntityCard } from '@/components/discover/DiscoverEntityCard';
import { ParentScrollGestureScope } from '@/components/media/ParentScrollGesture';
import { PhotoCarousel } from '@/components/buyer-feed/PhotoCarousel';
import { SoundDisc } from '@/components/buyer-feed/SoundDisc';
import { clearModeChromeStyle } from '@/components/buyer-feed/clearMode';
import { usePhotoAutoAdvance } from '@/components/buyer-feed/photoAutoAdvance';
import { claimsProfileSwipe, firesProfileSwipe } from '@/components/buyer-feed/horizontalProfileSwipe';
import { ClearModeExit } from '@/components/buyer-feed/ClearModeExit';
import { isGuestFollowing } from '@/components/buyer-feed/guestFollowing';
import { FollowingTrendingCreators, type TrendingCreator } from '@/components/buyer-feed/FollowingTrendingCreators';
import { creditLabel, OFFICIAL_AVATAR_SOURCE } from '@/lib/officialAccount';
import { noteThreadOnScreen } from '@/services/officialSeedService';
import { previewOfficialPosts } from '@/lib/previewOfficialAccount';
import type { PostCredit } from '@/services/socialService';
import { LiveNowList } from '@/components/buyer-feed/LiveNowList';
import { HomeFeedTabs, type HomeFeedTabId } from '@/components/buyer-feed/HomeFeedTabs';
import { a11yHidden } from '@/lib/a11yHidden';

import { WEB_INPUT_RESET } from '@/lib/inputReset';

import { remixCreditLabel } from '@/lib/interactionSettings';

import { prefetchSellerOnPressIn } from '@/lib/detailPrefetch';

/** Looped feed copies carry `<postId>__loopN` keys; every API call uses the real post id. */
const feedPostId = (id: string) => id.replace(/__loop\d+$/, '');
import { crispPx } from '@/lib/crispPixel';

import { formatMoney } from '@/lib/format';

/**
 * Scopes the feed player to one creator's videos (profile grid tap) or to the
 * videos that feature one product (product detail "Featured in"), opened at
 * `startPostId`. Same pages, rail, comments, share and shop sheet as the main
 * feed — only the data source and the chrome differ.
 *
 * `source: 'discover'` is a Discover tile tap (app/discover-player.tsx): `id`
 * is a lib/discoverPlayerQueue token, the tapped post plays first, then the
 * rest of that Discover grid, then the regular Threads For You pages.
 */
export interface CreatorFeedConfig {
  source: VideoFeedSource | 'discover';
  id: string;
  startPostId?: string;
  title?: string;
  /** Explicit history replay: fetch the exact post even if the creator grid omits it. */
  exactPost?: boolean;
}

const THREAD_PAGE_SIZE = 30;
// Small so the tapped Discover post opens without waiting on the whole grid.
const DISCOVER_PLAYER_PAGE_SIZE = 6;

// Vertical rhythm in the bottom chrome zone, measured from TikTok: the
// scrub/progress bar sits just above the tab bar (at `bottomClearance`,
// 0-4pt of gap to the bar), so the right rail's last item (share) and the
// caption block's last line (the sound row) both need extra clearance above
// that same `bottomClearance` anchor, or they end up touching/overlapping
// the bar — which is exactly what a bare `bottom: bottomClearance` on both
// of them used to do. These two constants are that clearance:
//   - RAIL_BOTTOM_GAP: clearance from the rail's last item (share) to the
//     bar's top, raised from 16 to 24 so the share count clears the bar
//     with real room and roughly tracks the caption block's first line
//     (creator name row) rather than sitting near its own last line (the
//     sound row) — see the PR description for the exact numbers; this was
//     tuned from the code's own layout constants, not a rendered screen.
//   - CAPTION_BOTTOM_GAP: >=12pt from the sound line to the bar's top.
const CAPTION_BOTTOM_GAP = 8;
const SCRUB_TAB_GAP = 7;
const PROGRESS_LINE_HEIGHT = 2;
// Less-AI pass (V1): the rail's bottom is aligned to the caption block's
// last line — the share count's baseline sits on the sound line's baseline
// (TikTok For You, Mobbin:
// https://mobbin.com/screens/e8a9730d-ff55-4ed9-b969-3918178bdf4a). Both
// stacks are bottom-anchored to the same `bottomClearance`; the 3pt is the
// difference between the sound text's baseline inside its 24pt pill (~7.5pt
// up) and the 12pt count's baseline inside its 15pt line box (~4.5pt up).
const RAIL_BOTTOM_GAP = CAPTION_BOTTOM_GAP + 3;
// Less-AI pass (V6): the 2pt progress line sits on the very bottom edge of
// the video, just above the floating tab bar's top pixel (track center this
// far above `barTopInset`), not on the padded chrome line above it.
const PROGRESS_ABOVE_BAR = 6;
// How long the paused play glyph stays before fading (V9).
const PAUSE_GLYPH_HOLD_MS = 600;
// Long-press → Video options (the old 250ms hold that raced it is removed;
// 2x stays reachable via the options sheet's Playback speed).
const LONG_PRESS_MS = 450;
// Less-AI pass (V5): the bottom gradient only covers the caption area —
// the caption stack's usual height (product chip + name + 2-line caption +
// sound line) plus a short fade above it.
const CAPTION_SCRIM_HEIGHT = 190;

// Top chrome rhythm — measured from TikTok's For You feed (Mobbin refs cited
// in the PR): one row (icons + centered Following/Threads switcher) raised
// as high as the safe area allows.
// 44pt (less-AI pass, V8): LIVE, cart and search share one 44pt row.
const TOP_TABS_ROW_HEIGHT = 44;
// How many times a feed's content repeats (under unique keys) once it has
// no more real pages behind it, so scrolling never dead-ends or shows an
// end card — see the `canLoopFeed`/`displayItems` comment below.
const FEED_LOOP_REPEAT = 6;
// Product tag chip appears this long after a video becomes active (#138).
const SHOP_TAG_DELAY_MS = 1000;

/** Double-tap heart glyph size (pt). */
const HEART_BURST_SIZE = 110;
/** How many posts ahead of the visible one get their images warmed (item 90). */
const FEED_IMAGE_PRELOAD_AHEAD = 3;

// ─── Buyer demand page — sentinel and type guard ──────────────────────────────
// The sentinel is the first element in displayItems when buyerMode=true.
// It is never stored in the DB and is never passed through the regular feed
// pipeline. getItemLayout is uniform for all items, using the measured tab scene
// the sentinel so snapping works with zero per-index special cases.

const DEMAND_PAGE_SENTINEL: { _isDemandPage: true; id: string } = {
  _isDemandPage: true,
  id: '__buyer_demand_page__',
};

type BuyerDemandPageItem = typeof DEMAND_PAGE_SENTINEL;

function isDemandPageItem(item: FeedItem): item is BuyerDemandPageItem {
  return (item as BuyerDemandPageItem)._isDemandPage === true;
}

// ─── High Demand page (full-screen) ──────────────────────────────────────────
// Rendered at scroll index 0 only when buyerMode=true.
// Data from publicProducts.highDemand(6) — only qualified product-backed rows.
// Empty array = nothing qualifies → show empty state; no ordinary-product fallback.

interface HighDemandProduct {
  id: string;
  productId: string;
  brand: string;
  name: string;
  imageUri?: string;
  initials: string;
  commerce: CommerceSignalData;
}

/** One row of `api.publicProducts.highDemand()` (only the fields read here). */
interface HighDemandRow {
  id: string;
  name: string;
  sellerDisplayName?: string | null;
  images?: string[] | null;
  currentPriceCents?: number | null;
  variants?: Array<{ priceCents?: number | null }> | null;
  claimedUnits?: unknown;
  remainingUnits?: unknown;
  demandCount?: unknown;
  endsAt?: string | null;
}

function BuyerHighDemandPage({ pageWidth, pageHeight, bottomClearance = 100, topInset }: { pageWidth: number; pageHeight: number; bottomClearance?: number; topInset: number }) {
  const { theme } = useAppTheme();
  const { push } = useThreadPull();
  const api = useApi();

  const [items, setItems]       = useState<HighDemandProduct[]>([]);
  const [loading, setLoading]   = useState(true);

  // api.publicProducts.highDemand(limit) → PublicProduct[]
  // Direct array response — no {items} wrapper.
  // Only qualified product-backed rows; empty = nothing qualifies.
  // No fallback fetch — empty array shows the empty state.
  const fetchDemand = useCallback(async () => {
    setLoading(true);
    try {
      const rows = await api.publicProducts.highDemand(6);
      const safe = Array.isArray(rows) ? rows : [];
      setItems(safe.map((p: HighDemandRow): HighDemandProduct => ({
        id:        `hd_${p.id}`,
        productId: p.id,
        brand:     p.sellerDisplayName ?? 'Seller',
        name:      p.name,
        imageUri:  (p.images ?? [])[0] ?? undefined,
        initials:  (p.name ?? 'P')[0].toUpperCase(),
        commerce: {
          currentPriceCents: p.currentPriceCents ?? (p.variants ?? [])[0]?.priceCents ?? null,
          claimedUnits:      typeof p.claimedUnits  === 'number' ? p.claimedUnits  : 0,
          remainingUnits:    typeof p.remainingUnits === 'number' ? p.remainingUnits : 0,
          demandCount:       typeof p.demandCount    === 'number' ? p.demandCount    : null,
          endsAt:            p.endsAt ?? null,
        },
      })));
    } catch {
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => { fetchDemand(); }, [fetchDemand]);

  // Clear the floating top overlay (Friends/Following/For You/Cart row) plus
  // breathing room, so the "High Demand" header never renders behind it.
  const topPad = topInset + 16;

  return (
    <View style={{ width: pageWidth, height: pageHeight, backgroundColor: BG }}>
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingTop: topPad, paddingBottom: bottomClearance }}
        showsVerticalScrollIndicator={false}
      >
        <ResponsiveContainer maxWidth={GRID_MAX_WIDTH}>
        <HighDemandSectionHead
          title="High Demand"
          subtitle="Products moving fast across the platform"
          style={{ marginBottom: 20 }}
        />

        {loading ? (
          <ListSkeleton rows={3} />
        ) : items.length === 0 ? (
          <EmptyState icon="trending-up" message="No high-demand products right now" />
        ) : (
          <View style={{ gap: 12 }}>
            {items.map(item => {
              const isUrgent =
                (item.commerce.remainingUnits ?? 0) > 0 &&
                (item.commerce.remainingUnits ?? 0) <= URGENCY_UNITS_THRESHOLD;
              return (
                <TouchableOpacity
                  key={item.id}
                  style={[hdStyles.row, { borderColor: isUrgent ? `${theme.accent}44` : BORDER }]}
                  activeOpacity={0.8}
                  onPress={() => {
                    push((`/thread-product-detail?productId=${encodeURIComponent(item.productId)}&productName=${encodeURIComponent(item.name)}`) as never);
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={`${item.name} by ${item.brand}`}
                >
                  {item.imageUri ? (
                    <CachedImage source={{ uri: item.imageUri }} style={hdStyles.avatar} contentFit="cover" />
                  ) : (
                    <View style={[hdStyles.avatar, { backgroundColor: theme.accentDim, alignItems: 'center', justifyContent: 'center' }]}>
                      <Text style={{ fontSize: 13, fontFamily: FONT.bold, color: ON_DARK }}>{item.initials}</Text>
                    </View>
                  )}
                  <View style={{ flex: 1 }}>
                    <Text style={hdStyles.name} numberOfLines={1}>{item.name}</Text>
                    <Text style={hdStyles.brand} numberOfLines={1}>{item.brand}</Text>
                    <ClaimedRemainingLabel
                      claimedUnits={item.commerce.claimedUnits ?? 0}
                      remainingUnits={item.commerce.remainingUnits ?? 0}
                      urgent={isUrgent}
                      accent={theme.accent}
                      style={{ marginTop: 3 }}
                    />
                    {!!item.commerce.endsAt && (
                      <TimeRemainingLabel endsAt={item.commerce.endsAt} accent={theme.accent} />
                    )}
                  </View>
                  <View style={{ alignItems: 'flex-end', gap: 4 }}>
                    {item.commerce.currentPriceCents != null && (
                      <Text style={[hdStyles.price, isUrgent && { color: theme.accent }]}>
                        {formatMoney(item.commerce.currentPriceCents)}
                      </Text>
                    )}
                    {isUrgent && (
                      <UrgencyBar
                        claimedUnits={item.commerce.claimedUnits ?? 0}
                        remainingUnits={item.commerce.remainingUnits ?? 0}
                        accentColor={theme.accent}
                        style={{ width: 64 }}
                      />
                    )}
                  </View>
                </TouchableOpacity>
              );
            })}
          </View>
        )}
        </ResponsiveContainer>
      </ScrollView>
    </View>
  );
}

const hdStyles = StyleSheet.create({
  row:      { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 13, borderRadius: RADIUS.xs, borderWidth: 1, backgroundColor: CARD },
  avatar:   { width: 44, height: 44, borderRadius: RADIUS.xs, overflow: 'hidden' },
  name:     { fontSize: 13, fontFamily: FONT.semibold, color: FG },
  brand:    { fontSize: 11, fontFamily: FONT.regular, color: MUTED, marginTop: 2 },
  price:    { fontSize: 13, fontFamily: FONT.bold, color: FG, fontVariant: ['tabular-nums'] },
  skelRow:  { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 13, borderRadius: RADIUS.xs, borderWidth: 1, borderColor: BORDER, backgroundColor: CARD },
  skelAvatar: { width: 44, height: 44, borderRadius: RADIUS.xs, backgroundColor: SURFACE },
  skelLine: { height: 10, borderRadius: 4, backgroundColor: SURFACE },
});

// ─── Loading state ─────────────────────────────────────────────────────────────
// Full-bleed like a real Thread: one shimmer that covers the whole page
// (behind the header and the floating tab bar) with caption placeholders
// where the caption sits — never a card with bands around it.
function ThreadPageSkeleton({ bottomClearance }: { bottomClearance: number }) {
  return (
    <View style={[StyleSheet.absoluteFill, { zIndex: 5 }]} pointerEvents="none" testID="thread-page-skeleton">
      <LoadingSkeleton height={0} style={[StyleSheet.absoluteFill, { borderRadius: 0, height: '100%' }]} />
      <View style={{ position: 'absolute', left: 16, right: 84, bottom: bottomClearance + CAPTION_BOTTOM_GAP + 8, gap: 8 }}>
        <SkeletonText width="38%" height={14} />
        <SkeletonText width="82%" height={11} />
        <SkeletonText width="56%" height={11} />
      </View>
    </View>
  );
}

// ─── Feed item display type ───────────────────────────────────────────────────

interface SpotlightItem {
  id: string;
  /** "Remix of @handle" when this video remixes another post. */
  remixCredit?: string | null;
  creator: string;
  handle: string;
  avatarColor: string;
  avatarUri?: string;
  initials: string;
  verified: boolean;
  mediaUris: string[];
  videoSource?: VideoSource;
  videoPosterUri?: string;
  photoAspect?: number;
  mediaAspects?: Array<number | null>;
  videoPosterSource?: ImageSourcePropType;
  contentType: 'photo' | 'slideshow' | 'video';
  caption: string;
  hashtags?: string[];
  sound: string;
  productName: string;
  productPrice: string;
  productOriginalPrice: string | null;
  accentColor: string;
  likes: number;
  likedByMe?: boolean;
  comments: { id: string; user: string; text: string }[];
  reposts: number;
  repostedByMe?: boolean;
  friendReposts?: SellerThreadPost['friendReposts'];
  shares: number;
  saves: number;
  savedByMe?: boolean;
  location?: string;
  // Optional fields present on real seller posts
  productId?: string;
  sellerId?: string;
  /** Who posted it — decides which profile the avatar/name opens. Feed posts default to seller. */
  authorAccountType?: 'seller' | 'buyer';
  productTags?: { productId: string; productName: string; priceCents: number; imageUri?: string }[];
  /** Authoritative comment count from the server (preferred over local comments array length) */
  commentsCount?: number;
  /** Admin-approved paid promotion served in For You; rendered with a "Sponsored" label. */
  sponsored?: boolean;
  sponsoredBoostId?: string;
  /** Seller's "Allow downloads" post option (missing = allowed). */
  allowDownloads?: boolean;
  /** Seller's "Allow reposts" post option (missing = allowed). */
  allowReposts?: boolean;
  /** Caption labels linked to the seller's products (tappable in the caption). */
  productMentions?: PostProductMention[];
  /** Post labels, e.g. 'bts' → "Behind the scenes" line above the caption. */
  labels?: string[];
  /** Official @brandthread post: silver B avatar + "Official" badge. */
  official?: boolean;
  /** "Video: @handle" creator credit under the caption (official reposts). */
  credit?: PostCredit | null;
}
type SpotlightProductTag = NonNullable<SpotlightItem['productTags']>[number];

/** A caption product mention opens the same Shop sheet as a product tag, scoped to just the mentioned product (straight to its detail). */
/** Minimal SpotlightItem for the shared, role-aware handleOpenCreator (profile / live). */
function trendingCreatorAsItem(c: TrendingCreator): SpotlightItem {
  return {
    id: c.startPostId ?? `trending-${c.sellerId}`, creator: c.name, handle: c.handle ?? '', avatarColor: '#000', avatarUri: c.avatarUri,
    initials: c.name.trim().slice(0, 2).toUpperCase(), verified: c.verified, mediaUris: [], contentType: 'video', caption: '', sound: '',
    productName: '', productPrice: '', productOriginalPrice: null, accentColor: '#000', likes: 0, comments: [], reposts: 0, shares: 0, saves: 0,
    sellerId: c.sellerId, authorAccountType: c.accountType, official: c.official,
  };
}

function mentionShopTarget(item: SpotlightItem, mention: PostProductMention): [SpotlightItem, SpotlightProductTag] {
  const tag: SpotlightProductTag = item.productTags?.find((t) => t.productId === mention.productId) ?? {
    productId: mention.productId,
    productName: mention.name ?? mention.label,
    priceCents: mention.priceCents ?? 0,
    imageUri: mention.imageUri,
  };
  return [{ ...item, productTags: [tag] }, tag];
}


// Demo clips are fetched on demand from public/demo-media (or a CDN), never
// bundled into the app — see lib/demoMedia.ts.
const FASHION_PREVIEW_VIDEO_SOURCES: VideoSource[] = DEMO_RUNWAY_VIDEO_SOURCES;

const FASHION_PREVIEW_VIDEO_URIS = DEMO_RUNWAY_VIDEO_URIS;

const FASHION_PREVIEW_POSTER_SOURCES = [
  require('../../assets/videos/fashion_runway_01.jpg'),
  require('../../assets/videos/fashion_runway_02.jpg'),
  require('../../assets/videos/fashion_runway_03.jpg'),
  require('../../assets/videos/fashion_runway_04.jpg'),
  require('../../assets/videos/fashion_runway_05.jpg'),
  require('../../assets/videos/fashion_runway_06.jpg'),
  require('../../assets/videos/fashion_runway_07.jpg'),
  require('../../assets/videos/fashion_runway_08.jpg'),
  require('../../assets/videos/fashion_runway_09.jpg'),
  require('../../assets/videos/fashion_runway_10.jpg'),
];

const FASHION_PREVIEW_POSTER_URIS = FASHION_PREVIEW_POSTER_SOURCES.map(
  module => Asset.fromModule(module).uri,
);

// "Leather Ankle Boots" own bundled photo (see the productTags comment
// below, and lib/previewCatalog.ts's matching BOOTS_IMAGE, for why it needs
// one instead of reusing a runway poster) — used as this tag's `imageUri`
// fallback so the ShopProductSheet's tag-switcher card always has a real
// photo for it too, not just its hydrated catalog row.
const BOOTS_TAG_IMAGE_URI = Asset.fromModule(
  require('../../assets/images/products/leather-ankle-boots.jpg'),
).uri;

// Kick off the very first feed item's poster (and its video) the instant this
// module evaluates — at import time, not inside a component's useEffect. The
// JS bundle finishing is the earliest possible moment any network request
// can fire, and everything downstream of it (routing/redirect resolution,
// Clerk, the tab navigator mounting, FlatList committing its first render
// batch) previously sat in between the bundle loading and this exact
// request going out, worth single-digit seconds on a cold load. Requesting
// it here means it's already in flight — often already resolved — by the
// time the feed's own <SpotlightPage> for index 0 mounts and asks for it,
// so ExpoImage/the browser HTTP cache just serves the in-flight/completed
// request instead of starting a fresh one.
// Dev builds only: these sample posts only ever render behind __DEV__, so a
// release build never downloads them (less-AI pass, item 47).
if (__DEV__ && FASHION_PREVIEW_POSTER_URIS[0]) {
  ExpoImage.prefetch(FASHION_PREVIEW_POSTER_URIS[0]).catch(() => {});
}
// (The first demo clip is no longer downloaded here: it is a remote file
// now, and fetching ~4 MB at import time would cost every visitor, not just
// the demo feed. The player streams it when its page mounts.)

// Exported for the buyer search page's empty-state reference video grid,
// which reuses these bundled 9:16 assets so it renders instantly with no
// network/spinner.
export const FASHION_PREVIEW_POSTS: SpotlightItem[] = [
  {
    id: 'preview-fashion-01',
    creator: 'Atelier Noire',
    handle: '@ateliernoire',
    avatarColor: '#232323',
    initials: 'AN',
    verified: true,
    mediaUris: [FASHION_PREVIEW_VIDEO_URIS[0]],
    videoSource: FASHION_PREVIEW_VIDEO_SOURCES[0],
    videoPosterUri: FASHION_PREVIEW_POSTER_URIS[0],
    videoPosterSource: FASHION_PREVIEW_POSTER_SOURCES[0],
    contentType: 'video',
    caption: 'Midnight tailoring, cut for movement.',
    sound: 'After Dark · Atelier Noire',
    productName: 'Sculpted Wool Coat',
    productPrice: '$480',
    productOriginalPrice: null,
    accentColor: '#232323',
    likes: 12400,
    comments: [],
    reposts: 842,
    shares: 2045,
    saves: 3100,
    location: 'Paris, France',
    productId: 'preview-product-01',
    sellerId: 'preview-seller-01',
    // Two tags on this preview post (not one) so the ShopSideTab's
    // product-count badge and ShopProductSheet's multi-tag switcher have
    // real multi-product data to render against in dev/e2e preview, the
    // same way a seller who tagged more than one product on a real post
    // would show up here — see ShopSideTab's module comment for why the
    // badge only appears once count > 1.
    //
    // imageUri on each tag (overnight follow-up): the sheet's multi-tag
    // switcher (ShopProductSheet's tagListWrap) only has a real photo for
    // whichever tag is currently hydrated (`product`/`previewProduct`) —
    // any OTHER tag in the row falls back to a bag-icon placeholder until
    // it's tapped. Sculpted Wool Coat (the tag opened first) always reads
    // as hydrated, so it never showed the gap; Leather Ankle Boots, never
    // the initially-active tag, did. Both carry an `imageUri` fallback so
    // the tag card always has a real photo instead of a placeholder, active
    // or not.
    //
    // Bug fix (live-check follow-up): Leather Ankle Boots used to carry
    // both the SAME `imageUri` as Sculpted Wool Coat (this post's own
    // poster) and a made-up productId ('preview-product-01b') with no
    // matching catalog row, so it never actually hydrated through
    // getBuyerProduct()/getPreviewBuyerProduct() — no seller row, and the
    // list/detail steps always fell back to that shared poster image. It's
    // now a real seeded catalog product (lib/previewCatalog.ts,
    // `preview-product-11`) with its own photo and full seller data, same
    // as every other tagged product in the app.
    //
    // Photo audit follow-up: this used to carry FASHION_PREVIEW_POSTER_URIS[3]
    // (the "Ivory Column Set" white gown photo — correct THERE, wrong here),
    // which put a white bridal dress on a boots listing. No bundled runway
    // poster actually shows footwear (see the audit note in
    // lib/previewCatalog.ts), so this tag now points at its own bundled
    // product photo (`BOOTS_TAG_IMAGE_URI` above), matching its hydrated
    // catalog row's real photo instead of falling back to a placeholder.
    productTags: [
      { productId: 'preview-product-01', productName: 'Sculpted Wool Coat', priceCents: 48000, imageUri: FASHION_PREVIEW_POSTER_URIS[0] },
      { productId: 'preview-product-11', productName: 'Leather Ankle Boots', priceCents: 21000, imageUri: BOOTS_TAG_IMAGE_URI },
    ],
    commentsCount: 980,
  },
  {
    id: 'preview-fashion-02',
    creator: 'Maison Vela',
    handle: '@maisonvela',
    avatarColor: '#474747',
    initials: 'MV',
    verified: true,
    mediaUris: [FASHION_PREVIEW_VIDEO_URIS[1]],
    videoSource: FASHION_PREVIEW_VIDEO_SOURCES[1],
    videoPosterUri: FASHION_PREVIEW_POSTER_URIS[1],
    videoPosterSource: FASHION_PREVIEW_POSTER_SOURCES[1],
    contentType: 'video',
    caption: 'Silver lines and a clean architectural silhouette.',
    sound: 'Chrome Room · Vela Studios',
    productName: 'Liquid Silver Dress',
    productPrice: '$325',
    productOriginalPrice: '$390',
    accentColor: '#474747',
    likes: 9800,
    comments: [],
    reposts: 567,
    shares: 1780,
    saves: 2200,
    location: 'Milan, Italy',
    productId: 'preview-product-02',
    sellerId: 'preview-seller-02',
    productTags: [{ productId: 'preview-product-02', productName: 'Liquid Silver Dress', priceCents: 32500 }],
    commentsCount: 1240,
  },
  {
    id: 'preview-fashion-03',
    creator: 'Saint Rue',
    handle: '@saintrue',
    avatarColor: '#171717',
    initials: 'SR',
    verified: true,
    mediaUris: [FASHION_PREVIEW_VIDEO_URIS[2]],
    videoSource: FASHION_PREVIEW_VIDEO_SOURCES[2],
    videoPosterUri: FASHION_PREVIEW_POSTER_URIS[2],
    videoPosterSource: FASHION_PREVIEW_POSTER_SOURCES[2],
    contentType: 'video',
    caption: 'Street tailoring with couture proportions.',
    sound: 'Concrete Waltz · Saint Rue',
    productName: 'Oversized Tuxedo',
    productPrice: '$560',
    productOriginalPrice: null,
    accentColor: '#171717',
    likes: 15600,
    comments: [],
    reposts: 910,
    shares: 2600,
    saves: 4300,
    location: 'New York, NY',
    productId: 'preview-product-03',
    sellerId: 'preview-seller-03',
    productTags: [{ productId: 'preview-product-03', productName: 'Oversized Tuxedo', priceCents: 56000 }],
    commentsCount: 2100,
  },
  {
    id: 'preview-fashion-04',
    creator: 'Orison',
    handle: '@orisonstudio',
    avatarColor: '#626262',
    initials: 'OR',
    verified: false,
    mediaUris: [FASHION_PREVIEW_VIDEO_URIS[3]],
    videoSource: FASHION_PREVIEW_VIDEO_SOURCES[3],
    videoPosterUri: FASHION_PREVIEW_POSTER_URIS[3],
    videoPosterSource: FASHION_PREVIEW_POSTER_SOURCES[3],
    contentType: 'video',
    caption: 'A study in ivory, volume, and soft structure.',
    sound: 'Still Form · Orison',
    productName: 'Ivory Column Set',
    productPrice: '$410',
    productOriginalPrice: null,
    accentColor: '#626262',
    likes: 8300,
    comments: [],
    reposts: 320,
    shares: 990,
    saves: 1500,
    location: 'London, UK',
    productId: 'preview-product-04',
    sellerId: 'preview-seller-04',
    productTags: [{ productId: 'preview-product-04', productName: 'Ivory Column Set', priceCents: 41000 }],
    commentsCount: 640,
  },
  {
    id: 'preview-fashion-05',
    creator: 'Kuro Line',
    handle: '@kuroline',
    avatarColor: '#0F0F0F',
    initials: 'KL',
    verified: true,
    mediaUris: [FASHION_PREVIEW_VIDEO_URIS[4]],
    videoSource: FASHION_PREVIEW_VIDEO_SOURCES[4],
    videoPosterUri: FASHION_PREVIEW_POSTER_URIS[4],
    videoPosterSource: FASHION_PREVIEW_POSTER_SOURCES[4],
    contentType: 'video',
    caption: 'Monochrome layers designed from every angle.',
    sound: 'Parallel · Kuro Line',
    productName: 'Asymmetric Layer Jacket',
    productPrice: '$295',
    productOriginalPrice: '$350',
    accentColor: '#0F0F0F',
    likes: 22100,
    comments: [],
    reposts: 1200,
    shares: 3200,
    saves: 5800,
    location: 'Tokyo, Japan',
    productId: 'preview-product-05',
    sellerId: 'preview-seller-05',
    productTags: [{ productId: 'preview-product-05', productName: 'Asymmetric Layer Jacket', priceCents: 29500 }],
    commentsCount: 3400,
  },
  {
    id: 'preview-fashion-06',
    creator: 'Forme 22',
    handle: '@forme22',
    avatarColor: '#353535',
    initials: 'F2',
    verified: false,
    mediaUris: [FASHION_PREVIEW_VIDEO_URIS[5]],
    videoSource: FASHION_PREVIEW_VIDEO_SOURCES[5],
    videoPosterUri: FASHION_PREVIEW_POSTER_URIS[5],
    videoPosterSource: FASHION_PREVIEW_POSTER_SOURCES[5],
    contentType: 'video',
    caption: 'Draped jersey meets precision hardware.',
    sound: 'Soft Machine · Forme 22',
    productName: 'Draped Hardware Gown',
    productPrice: '$375',
    productOriginalPrice: null,
    accentColor: '#353535',
    likes: 6700,
    comments: [],
    reposts: 210,
    shares: 720,
    saves: 1100,
    location: 'Berlin, Germany',
    productId: 'preview-product-06',
    sellerId: 'preview-seller-06',
    productTags: [{ productId: 'preview-product-06', productName: 'Draped Hardware Gown', priceCents: 37500 }],
    commentsCount: 480,
  },
  {
    id: 'preview-fashion-07',
    creator: 'Astrae',
    handle: '@astraeofficial',
    avatarColor: '#555555',
    initials: 'AS',
    verified: true,
    mediaUris: [FASHION_PREVIEW_VIDEO_URIS[6]],
    videoSource: FASHION_PREVIEW_VIDEO_SOURCES[6],
    videoPosterUri: FASHION_PREVIEW_POSTER_URIS[6],
    videoPosterSource: FASHION_PREVIEW_POSTER_SOURCES[6],
    contentType: 'video',
    caption: 'Evening light caught in hand-finished crystal.',
    sound: 'Glass Light · Astrae',
    productName: 'Crystal Mesh Top',
    productPrice: '$245',
    productOriginalPrice: null,
    accentColor: '#555555',
    likes: 18900,
    comments: [],
    reposts: 1050,
    shares: 2850,
    saves: 4900,
    location: 'Los Angeles, CA',
    productId: 'preview-product-07',
    sellerId: 'preview-seller-07',
    productTags: [{ productId: 'preview-product-07', productName: 'Crystal Mesh Top', priceCents: 24500 }],
    commentsCount: 2700,
  },
  {
    id: 'preview-fashion-08',
    creator: 'Noma Archive',
    handle: '@nomaarchive',
    avatarColor: '#292929',
    initials: 'NA',
    verified: true,
    mediaUris: [FASHION_PREVIEW_VIDEO_URIS[7]],
    videoSource: FASHION_PREVIEW_VIDEO_SOURCES[7],
    videoPosterUri: FASHION_PREVIEW_POSTER_URIS[7],
    videoPosterSource: FASHION_PREVIEW_POSTER_SOURCES[7],
    contentType: 'video',
    caption: 'Archival shapes, reconstructed for now.',
    sound: 'Reissue 08 · Noma Archive',
    productName: 'Reconstructed Trench',
    productPrice: '$520',
    productOriginalPrice: null,
    accentColor: '#292929',
    likes: 11200,
    comments: [],
    reposts: 610,
    shares: 1650,
    saves: 2600,
    location: 'Copenhagen, Denmark',
    productId: 'preview-product-08',
    sellerId: 'preview-seller-08',
    productTags: [{ productId: 'preview-product-08', productName: 'Reconstructed Trench', priceCents: 52000 }],
    commentsCount: 890,
  },
  {
    id: 'preview-fashion-09',
    creator: 'Echelon',
    handle: '@echelonmode',
    avatarColor: '#404040',
    initials: 'EC',
    verified: false,
    mediaUris: [FASHION_PREVIEW_VIDEO_URIS[8]],
    videoSource: FASHION_PREVIEW_VIDEO_SOURCES[8],
    videoPosterUri: FASHION_PREVIEW_POSTER_URIS[8],
    videoPosterSource: FASHION_PREVIEW_POSTER_SOURCES[8],
    contentType: 'video',
    caption: 'Sharp shoulders. Fluid finish. No compromise.',
    sound: 'Forward Motion · Echelon',
    productName: 'Satin Power Suit',
    productPrice: '$445',
    productOriginalPrice: '$510',
    accentColor: '#404040',
    likes: 27500,
    comments: [],
    reposts: 1600,
    shares: 3900,
    saves: 6700,
    location: 'Seoul, South Korea',
    productId: 'preview-product-09',
    sellerId: 'preview-seller-09',
    productTags: [{ productId: 'preview-product-09', productName: 'Satin Power Suit', priceCents: 44500 }],
    commentsCount: 4100,
  },
  {
    id: 'preview-fashion-10',
    creator: 'Vale Studio',
    handle: '@valestudio',
    avatarColor: '#1E1E1E',
    initials: 'VS',
    verified: true,
    mediaUris: [FASHION_PREVIEW_VIDEO_URIS[9]],
    videoSource: FASHION_PREVIEW_VIDEO_SOURCES[9],
    videoPosterUri: FASHION_PREVIEW_POSTER_URIS[9],
    videoPosterSource: FASHION_PREVIEW_POSTER_SOURCES[9],
    contentType: 'video',
    caption: 'Closing look: black silk, sculpted by hand.',
    sound: 'Finale · Vale Studio',
    productName: 'Sculpted Silk Gown',
    productPrice: '$690',
    productOriginalPrice: null,
    accentColor: '#1E1E1E',
    likes: 5400,
    comments: [],
    reposts: 180,
    shares: 610,
    saves: 950,
    location: 'Paris, France',
    productId: 'preview-product-10',
    sellerId: 'preview-seller-10',
    productTags: [{ productId: 'preview-product-10', productName: 'Sculpted Silk Gown', priceCents: 69000 }],
    commentsCount: 390,
  },
];

// ─── Live Stream feed item ────────────────────────────────────────────────────
interface LiveStreamFeedItem {
  _isLive: true;
  id: string;
  streamId: string;
  sellerName: string;
  brandName: string | null;
  thumbnailUrl: string | null;
  title: string;
  viewerCount: number;
  productTags: { productName: string; priceCents: number }[];
}

// ─── "Just dropped from brands you follow" rail ───────────────────────────────
interface JustDroppedRailItem {
  _isJustDropped: true;
  id: string;
  drops: FollowedDrop[];
}
function isJustDroppedItem(item: unknown): item is JustDroppedRailItem {
  return !!item && typeof item === 'object' && (item as JustDroppedRailItem)._isJustDropped === true;
}

// ─── End of feed: brands to follow (less-AI pass, V12) ────────────────────────
interface FeedEndItem {
  _isFeedEnd: true;
  id: string;
  brands: RecommendedBrand[];
}
function isFeedEndItem(item: unknown): item is FeedEndItem {
  return !!item && typeof item === 'object' && (item as FeedEndItem)._isFeedEnd === true;
}

// Union of all possible displayable items in the FlatList
type FeedItem = SpotlightItem | LiveStreamFeedItem | BuyerDemandPageItem | JustDroppedRailItem | SponsoredFeedItem | FeedEndItem;
/**
 * Where the real For You content runs out: a row of brands to follow from
 * the buyer's own recommendations (GET /api/buyer/recommended-brands — the
 * same source as Discover's "Brands you might like"), each with its real
 * Follow button, instead of nothing/a text line. Only inserted when that
 * endpoint returns brands; otherwise the feed simply continues.
 */
function FeedEndRecommendationsPage({
  brands, pageWidth, pageHeight, onOpenBrand,
}: {
  brands: RecommendedBrand[];
  pageWidth: number;
  pageHeight: number;
  onOpenBrand: (brand: RecommendedBrand) => void;
}) {
  const { theme } = useAppTheme();
  return (
    <View
      style={{ width: pageWidth, height: pageHeight, backgroundColor: theme.background, justifyContent: 'center' }}
      testID="feed-end-recommendations"
    >
      <Text style={[styles.feedEndTitle, { color: theme.text }]} accessibilityRole="header">Brands to follow</Text>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.feedEndScroller} contentContainerStyle={styles.feedEndTrack}>
        {brands.map((brand) => (
          <View key={brand.id} style={styles.feedEndCard}>
            <DiscoverEntityCard
              id={brand.sellerId}
              name={brand.name}
              imageUri={brand.logoUrl ?? undefined}
              verified={brand.verified}
              subline={brand.reason}
              fallbackIcon="shopping-bag"
              onPress={() => onOpenBrand(brand)}
            />
          </View>
        ))}
      </ScrollView>
    </View>
  );
}

function JustDroppedRailPage({
  drops, pageWidth, pageHeight, bottomClearance, onOpenDrop, onSeeAll,
}: {
  drops: FollowedDrop[];
  pageWidth: number;
  pageHeight: number;
  bottomClearance: number;
  onOpenDrop: (drop: FollowedDrop) => void;
  onSeeAll: () => void;
}) {
  const { theme } = useAppTheme();
  return (
    <View style={{ width: pageWidth, height: pageHeight, backgroundColor: theme.background, justifyContent: 'center' }}>
      <View style={{ paddingHorizontal: SP.md, marginBottom: SP.md, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
        <View style={{ flex: 1 }}>
          <Text style={{ fontSize: FS.lg, fontFamily: FONT.bold, color: theme.text }}>Just dropped</Text>
          <Text style={{ fontSize: FS.sm, fontFamily: FONT.regular, color: theme.muted, marginTop: 2 }}>From brands you follow</Text>
        </View>
        <PressableScale onPress={onSeeAll} accessibilityRole="button" accessibilityLabel="See all drops from brands you follow">
          <Text style={{ fontSize: FS.sm, fontFamily: FONT.semibold, color: theme.accent }}>See all</Text>
        </PressableScale>
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: SP.md, gap: SP.sm }}>
        {drops.map(drop => (
          <PressableScale
            key={drop.id}
            onPress={() => onOpenDrop(drop)}
            style={{ width: 160 }}
            accessibilityRole="button"
            accessibilityLabel={`${drop.name} by ${drop.sellerName}`}
          >
            <View style={{ width: 160, height: 200, borderRadius: RADIUS.lg, overflow: 'hidden', backgroundColor: theme.cardElevated }}>
              {drop.heroImageUrl ? (
                <CachedImage source={{ uri: drop.heroImageUrl }} style={StyleSheet.absoluteFill} contentFit="cover" />
              ) : (
                <View style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center' }]}>
                  <Icon name="zap" size={28} color={theme.muted} />
                </View>
              )}
              <View style={{ position: 'absolute', top: 8, left: 8, backgroundColor: 'rgba(0,0,0,0.6)', borderRadius: RADIUS.pill, paddingHorizontal: 8, paddingVertical: 3 }}>
                <Text style={{ fontSize: 11, fontFamily: FONT.bold, color: '#fff' }}>
                  {drop.releaseAt && new Date(drop.releaseAt).getTime() > Date.now() ? 'SOON' : 'LIVE'}
                </Text>
              </View>
            </View>
            <Text style={{ fontSize: FS.sm, fontFamily: FONT.semibold, color: theme.text, marginTop: 6 }} numberOfLines={1}>{drop.name}</Text>
            <Text style={{ fontSize: FS.xs, fontFamily: FONT.regular, color: theme.muted }} numberOfLines={1}>{drop.sellerName}</Text>
          </PressableScale>
        ))}
      </ScrollView>
      <Text style={{ position: 'absolute', bottom: bottomClearance + 16, left: 0, right: 0, textAlign: 'center', fontSize: FS.xs, fontFamily: FONT.regular, color: theme.muted }}>
        Swipe to keep browsing
      </Text>
    </View>
  );
}

type EngagementState = {
  liked: boolean; likes: number;
  saved: boolean; saves: number;
  reposted: boolean; reposts: number;
  shares?: number;
  following: boolean;
  comments: { id: string; user: string; text: string }[];
};

/** Avatar / name press-in: warm the seller profile the tap opens (a buyer
 *  creator's profile loads through a different screen, left as-is). */
function prefetchCreatorProfile(item: SpotlightItem): void {
  if (!item.sellerId || item.authorAccountType === 'buyer') return;
  prefetchSellerOnPressIn(item.sellerId);
}

function initialEngagement(item: SpotlightItem): EngagementState {
  return {
    liked: item.likedByMe === true, likes: item.likes,
    saved: item.savedByMe === true, saves: item.saves,
    reposted: item.repostedByMe === true, reposts: item.reposts,
    shares: item.shares,
    following: false,
    // Some feed items arrive without a comments array (e.g. posts restored
    // from the feed cache); never let that reach the memo comparator below.
    comments: item.comments ?? [],
  };
}

const DEFAULT_ENGAGEMENT: EngagementState = {
  liked: false, likes: 0, saved: false, saves: 0, reposted: false, reposts: 0, following: false, comments: [],
};

// formatCount is imported from @/components/EngagementButton

// ─── Full-screen media page ───────────────────────────────────────────────────

/** mm:ss (or h:mm:ss past an hour) for the scrub bubble. */
function formatPlaybackTime(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  return h > 0 ? `${h}:${mm}:${String(sec).padStart(2, '0')}` : `${mm}:${String(sec).padStart(2, '0')}`;
}

/** Scrubbable playback bar — sits exactly on the seam where the sharp video
 * stops and the blurred tab-bar strip begins (Reels-style: a thin line right
 * above the bar, not floating inside either region).
 *
 * Real scrubbing, not a passive indicator: drag anywhere on the hit area to
 * seek live; the video pauses for the duration of the drag (so it doesn't
 * fight the seek) and resumes automatically on release, unless the post was
 * already manually paused (tap-to-pause elsewhere on the video is untouched
 * — this component only ever touches the player directly, never the parent's
 * `paused` state). While dragging: the line thickens, a round
 * thumb appears on it, a "current / total" time bubble tracks the thumb, and
 * a selection haptic "tick" fires every ~3% of the scrub so long drags feel
 * textured rather than silent.
 *
 * The time bubble's vertical position is NOT a fixed offset above the thumb
 * — it's derived from `chromeTop` (the screen-space top edge of the
 * bottom-left caption/sound stack, passed in by the caller, which already
 * knows CaptionBlock's real height). A fixed offset is how this bug
 * happened in the first place: the bubble used to hug the thumb at a
 * hand-picked `bottom: 22`, which put it squarely behind the caption block
 * (CaptionBlock renders after this bar, so it painted on top) whenever a
 * drag showed the bubble. Deriving the clearance from CaptionBlock's real
 * height instead of a second hand-tuned number means the two can't drift
 * apart. (Only this drag bubble uses the measured height; the caption and
 * rail positions are fixed constants.) */
function ScrubProgressBar({
  player, progress, bottom, chromeTop, externallyPaused = false, onScrubbingChange,
}: {
  onScrubbingChange?: (scrubbing: boolean) => void;
  player: ReturnType<typeof useVideoPlayer>;
  progress: number;
  bottom: number;
  /** Screen-space y (measured from the bottom of the video frame, same
   *  frame `bottom` is measured from) that the drag-time bubble must clear
   *  — i.e. the top edge of the caption/sound stack, plus a margin. */
  chromeTop: number;
  /** True while the post is deliberately paused (tap or hold) — on release,
   * the scrubber leaves it paused instead of resuming playback. */
  externallyPaused?: boolean;
}) {
  const [dragging, setDragging] = useState(false);
  const onScrubRef = useRef(onScrubbingChange);
  onScrubRef.current = onScrubbingChange;
  useEffect(() => { onScrubRef.current?.(dragging); }, [dragging]);
  const [dragProgress, setDragProgress] = useState(progress);
  const [trackWidth, setTrackWidth] = useState(0);
  const thickness = useRef(new Animated.Value(2)).current;
  const thumbScale = useRef(new Animated.Value(0)).current;
  const trackWidthRef = useRef(0);
  const lastTickFraction = useRef(0);
  const pausedRef = useRef(externallyPaused);
  const progressRef = useRef(progress);
  pausedRef.current = externallyPaused;
  progressRef.current = progress;

  useEffect(() => { trackWidthRef.current = trackWidth; }, [trackWidth]);
  useEffect(() => { if (!dragging) setDragProgress(progress); }, [progress, dragging]);

  const seekToLocationX = useRef((x: number) => {
    const width = trackWidthRef.current;
    if (width <= 0) return;
    const fraction = Math.min(1, Math.max(0, x / width));
    setDragProgress(fraction);
    const duration = player.duration;
    if (duration > 0) player.currentTime = fraction * duration;
    if (Math.abs(fraction - lastTickFraction.current) >= 0.03) {
      lastTickFraction.current = fraction;
      haptic('select');
    }
  }).current;

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderGrant: (evt) => {
        setDragging(true);
        lastTickFraction.current = progressRef.current;
        player.pause();
        Animated.parallel([
          Animated.timing(thickness, { toValue: 7, duration: 120, useNativeDriver: true }),
          Animated.spring(thumbScale, { toValue: 1, useNativeDriver: true, speed: 30 }),
        ]).start();
        seekToLocationX(evt.nativeEvent.locationX);
      },
      onPanResponderMove: (evt) => {
        seekToLocationX(evt.nativeEvent.locationX);
      },
      onPanResponderRelease: () => {
        setDragging(false);
        Animated.parallel([
          Animated.timing(thickness, { toValue: 2, duration: 150, useNativeDriver: true }),
          Animated.timing(thumbScale, { toValue: 0, duration: 120, useNativeDriver: true }),
        ]).start();
        if (!pausedRef.current) player.play();
      },
      onPanResponderTerminate: () => {
        setDragging(false);
        Animated.parallel([
          Animated.timing(thickness, { toValue: 2, duration: 150, useNativeDriver: true }),
          Animated.timing(thumbScale, { toValue: 0, duration: 120, useNativeDriver: true }),
        ]).start();
        if (!pausedRef.current) player.play();
      },
    }),
  ).current;

  const shown = dragging ? dragProgress : progress;
  const thumbLeft = trackWidth > 0 ? shown * trackWidth : 0;
  const duration = player.duration || 0;
  const hitAreaScreenBottom = bottom - 13;
  // Never *less* than the thumb-hugging 22 this used to always be (so on a
  // short/no-caption post the bubble still sits close to the thumb) — only
  // ever pushed higher, and only as far as `chromeTop` actually requires.
  const bubbleBottom = Math.max(22, chromeTop - hitAreaScreenBottom);

  return (
    <View
      style={[styles.progressHitArea, { bottom: hitAreaScreenBottom }]}
      onLayout={e => setTrackWidth(e.nativeEvent.layout.width)}
      {...panResponder.panHandlers}
      accessibilityRole="adjustable"
      accessibilityLabel="Video progress"
      accessibilityValue={{ min: 0, max: 100, now: Math.round(shown * 100) }}
    >
      {dragging && (
        <View style={[styles.scrubBubble, { bottom: bubbleBottom }]} pointerEvents="none" testID="scrub-timestamp">
          <Text style={styles.scrubBubbleText}>
            {formatPlaybackTime(shown * duration)} / {formatPlaybackTime(duration)}
          </Text>
        </View>
      )}
      {/* Plain white fill (styles.progressFill's own backgroundColor) —
          the LinearGradient that used to sit on top of it painted the
          brand accent color over the whole bar, which is both an
          unrequested color for this monochrome polish pass and not what
          "white 90% on a 25% track" asked for. */}
      <Animated.View style={[styles.progressTrack, { height: 7, transform: [{ scaleY: thickness.interpolate({ inputRange: [2, 7], outputRange: [2 / 7, 1] }) }] }]}>
        <View style={[styles.progressFill, { width: `${shown * 100}%` }]} />
      </Animated.View>
      <Animated.View
        pointerEvents="none"
        style={[
          styles.scrubThumb,
          {
            left: thumbLeft,
            opacity: thumbScale,
            transform: [{ scale: thumbScale }],
          },
        ]}
      />
    </View>
  );
}

type VideoVisualProps = {
  source: VideoSource;
  isActive: boolean;
  paused: boolean;
  onWatched?: () => void;
  /** Feed post id to record watch time / skips for (For You ranking). */
  signalPostId?: string;
  muted?: boolean;
  posterUri?: string;
  posterSource?: ImageSourcePropType;
  /** Solid cover shown pre-decode when there's no poster image at all — a
   * black frame before the first decoded frame paints is otherwise visible
   * for any clip whose post has no thumbnail. */
  fallbackColor?: string;
  /** Buyer Home: portrait clips fill the screen edge to edge behind the bar. */
  immersive?: boolean;
  /** When set, a thin playback progress line sits this far above the bottom. */
  progressBottom?: number;
  /** Screen-space top edge (measured the same way as `progressBottom`) of
   *  the bottom-left caption/sound stack the scrub bar's drag-time bubble
   *  must clear — see ScrubProgressBar's own comment. Required whenever
   *  `progressBottom` is set. */
  chromeTop?: number;
  /** Width / height of the page the clip is shown in. */
  pageAspect?: number;
  /** Playback rate — 2 while the right side of the video is pressed and held. */
  rate?: number;
  /** Page pixel size — needed to clip the sharp frame above the tab bar. */
  pageWidth?: number;
  pageHeight?: number;
  /**
   * Height of the floating-tab-bar zone at the bottom of an immersive page.
   * The sharp video stops above it; a separate blurred/darkened mirror of the
   * same clip fills that strip instead, so nothing sharp ever plays under
   * the bar and the bar's icons stay pin-sharp on top.
   */
  bottomStripHeight?: number;
  /** Within one page of the active index — should be decoding/buffered
   * in the background even while not the active page. Anything further
   * away gets no live player at all (see `VideoVisual` below). */
  preload?: boolean;
  /** expo-image `priority` for this item's poster — set to 'high' only for
   * the very first feed item so it wins the network/decode queue over
   * everything else competing for bandwidth right after the bundle loads;
   * every other item stays at the default priority so this doesn't just
   * shift the contention elsewhere. */
  posterPriority?: 'low' | 'normal' | 'high';
  /** Fired once this item actually has a frame ready to paint (poster loaded,
   * or the video player reaching `readyToPlay`) — used only by the feed's
   * very first item, to know when it's safe to swap away the plain overlay
   * poster FeedScreen renders above the whole list on first mount. */
  onFirstFramePainted?: () => void;
  /** Ready auto-caption segments to draw over the clip (CC on). */
  captions?: CaptionSegment[];
  /** Fired once per play-through when the clip reaches its end (or loops). */
  onFinished?: () => void;
  /** True while the viewer drags the scrub bar (feed hides chrome, watch-7). */
  onScrubbingChange?: (scrubbing: boolean) => void;
};

/**
 * Caps how many real video players/decoders ever exist at once to the active
 * page plus its immediate neighbours (≤3), independent of how many rows are
 * DOM-mounted. On native the FlatList's own windowSize already keeps mounted
 * rows near that count, but on web the whole (short) preview list is mounted
 * up front to dodge a react-native-web blank-page bug (see
 * `verticalPagerListProps`) — every mounted row would otherwise construct its
 * own `useVideoPlayer`/`<video>` regardless of how far it is from the active
 * page. Rows outside the active±1 window render a poster-only placeholder
 * instead (same layout, no player), and the real `<video>` element is
 * released the moment a page scrolls out of that window.
 */
export function VideoVisual(props: VideoVisualProps) {
  if (props.isActive || props.preload) return <LiveVideoVisual {...props} />;
  return <PosterOnlyVisual {...props} />;
}

// Cover-vs-contain crop tolerance: a clip within ~30% of the FRAME's own
// aspect (the full page — the frame is always full-bleed, see
// immersiveFrameHeight below) is center-cover-cropped on its sides only;
// anything further off (a landscape or square clip) is letterboxed instead
// so it's never cropped through the top/head. One threshold for every
// caller now that the frame is always the full page — a typical 9:16 clip
// against a taller phone screen's own aspect (e.g. 390x844) already differs
// by ~15-18%, so the tighter Reels-style 15% tolerance this used when the
// frame was shrunk by the tab-bar strip (pre-full-bleed) would wrongly
// letterbox perfectly ordinary vertical clips.
const FULL_PAGE_COVER_CROP_THRESHOLD = 0.3;
const IMMERSIVE_FRAME_COVER_CROP_THRESHOLD = 0.15;

/**
 * Height of the sharp video frame. Full-bleed: the video always fills the
 * WHOLE page, all the way to the bottom edge — there is no shorter "stops at
 * the line" frame any more (that was PR #196's approach, rejected for
 * reading as an instant dead-stop). There is no overlay of any kind behind
 * the floating tab bar either (a later frosted-glass strip there was itself
 * deleted — it read as a flickering dark band); clearance from the tab bar
 * is handled purely by bottom padding on the scrollable content.
 *
 * `bottomStripHeight` is accepted purely so existing callers don't need to
 * change, but it no longer shrinks the frame itself or renders anything.
 */
function immersiveFrameHeight(pageHeight: number | undefined, _bottomStripHeight: number): number | undefined {
  return pageHeight;
}

function PosterOnlyVisual({
  posterUri,
  posterSource,
  fallbackColor,
  immersive = false,
  pageAspect = 9 / 16,
  pageWidth,
  pageHeight,
  bottomStripHeight = 0,
  posterPriority,
}: VideoVisualProps) {
  const videoAspect = 9 / 16;
  // Full-bleed frame (the whole page); `bottomStripHeight` only narrows the
  // cover/contain crop tolerance below, so a clip still only ever crops its
  // sides, never its top/head.
  const frameHeight = immersiveFrameHeight(pageHeight, bottomStripHeight);
  const frameAspect = pageWidth != null && frameHeight ? pageWidth / frameHeight : pageAspect;
  const cropFraction = 1 - Math.min(videoAspect, frameAspect) / Math.max(videoAspect, frameAspect);
  const coverThreshold = bottomStripHeight > 0 ? IMMERSIVE_FRAME_COVER_CROP_THRESHOLD : FULL_PAGE_COVER_CROP_THRESHOLD;
  const fit = 'cover' as const;
  const posterImage = posterSource ?? (posterUri ? { uri: posterUri } : undefined);
  const frameStyle = pageWidth != null && frameHeight != null
    ? { position: 'absolute' as const, top: 0, left: 0, width: pageWidth, height: frameHeight }
    : StyleSheet.absoluteFill;
  return (
    <>
      <View style={frameStyle}>
        {posterImage ? (
          <CachedImage source={posterImage} style={StyleSheet.absoluteFill} contentFit={fit} priority={posterPriority} />
        ) : (
          <View style={[StyleSheet.absoluteFill, { backgroundColor: fallbackColor ?? '#0a0a0a' }]} pointerEvents="none" />
        )}
      </View>
    </>
  );
}

function LiveVideoVisual({
  source,
  isActive,
  paused,
  onWatched,
  signalPostId,
  muted = false,
  posterUri,
  posterSource,
  fallbackColor,
  immersive = false,
  progressBottom,
  chromeTop,
  pageAspect = 9 / 16,
  rate = 1,
  pageWidth,
  pageHeight,
  bottomStripHeight = 0,
  posterPriority,
  onFirstFramePainted,
  captions,
  onFinished,
  onScrubbingChange,
}: VideoVisualProps) {
  const player = useVideoPlayer(source, p => {
    p.loop = true;
    // A play request is not a displayed frame. Decode silently first.
    p.muted = true;
    if (progressBottom != null) p.timeUpdateEventInterval = 0.25;
    if (Platform.OS !== 'web') p.bufferOptions = FEED_VIDEO_BUFFER_OPTIONS;
  });
  const appActive = useAppActive();
  const videoViewRef = useRef<VideoView>(null);
  const [surfaceLaidOut, setSurfaceLaidOut] = useState(false);
  const [captionTime, setCaptionTime] = useState(0);
  React.useEffect(() => {
    if (!captions || !isActive) return undefined;
    if (!player.timeUpdateEventInterval) player.timeUpdateEventInterval = 0.25;
    const subscription = player.addListener('timeUpdate', ({ currentTime }) => setCaptionTime(currentTime));
    return () => subscription.remove();
  }, [captions, isActive, player]);
  const [hasStarted, setHasStarted] = useState(false);
  // Kept mounted (opacity-only), not conditionally rendered — conditional
  // mount/unmount can only pop the pause glyph in, never fade it out on
  // release, since it's gone from the tree the instant `paused` flips back.
  //
  // A paused video keeps its translucent play affordance until resumed.
  // Inactive prepared players must never paint a pause overlay.
  const pauseOverlayOpacity = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    pauseOverlayOpacity.stopAnimation();
    Animated.timing(pauseOverlayOpacity, { toValue: paused && isActive ? 1 : 0, duration: 120, useNativeDriver: true }).start();
    return () => pauseOverlayOpacity.stopAnimation();
  }, [paused, isActive, pauseOverlayOpacity]);
  // `playingChange`'s `isPlaying: true` (used alone, previously) fires the
  // instant `player.play()` is *called* — on web this is wired to the
  // HTMLVideoElement's `play` event (see expo-video's VideoPlayer.web.tsx
  // `video.onplay`), which the HTML5 spec fires as soon as playback is
  // requested, not once a frame has actually decoded. Combined with a cold
  // dev-server video fetch, that dismissed the poster (below) and swapped in
  // the video *before* it had any frame to show — a black gap of several
  // seconds where hasStarted was already true but the video was still
  // buffering. `status === 'readyToPlay'` (backed by the video element's own
  // `canplay`/readyState>=3 on web, and the native player's real load state
  // on iOS/Android) is a real "has a frame ready" signal, so the poster now
  // only comes down once both have happened: playback was requested AND the
  // player actually has something to paint.
  const [readyToPlay, setReadyToPlay] = useState(player.status === 'readyToPlay');
  // Fill the page when that crops little (a vertical clip on a phone or a
  // portrait iPad); otherwise letterbox so a vertical clip on a landscape
  // iPad, or a wide clip on a phone, is never cropped to a sliver.
  const [videoAspect, setVideoAspect] = useState(9 / 16);
  const [progress, setProgress] = useState(0);
  // The poster (or fallback cover) stays up until the video has actually
  // painted its first frame (VideoView onFirstFrameRender), so a swipe never
  // flashes black between poster and video. A player that is preloaded as the
  // next page renders that frame while hidden, so revealing it is instant.
  const [firstFrameRendered, setFirstFrameRendered] = useState(false);
  const videoVisible = shouldRevealVideo({ hasStarted, readyToPlay, firstFrameRendered, firstFrameTimedOut: false });
  const timingRef = useRef<ReturnType<typeof beginFeedVideoTiming> | null>(null);
  React.useLayoutEffect(() => {
    if (!isActive) { timingRef.current = null; return; }
    timingRef.current ??= beginFeedVideoTiming(signalPostId ?? 'feed-video');
    if (videoVisible) completeFeedVideoTiming(timingRef.current);
  }, [isActive, videoVisible, signalPostId]);
  React.useLayoutEffect(() => {
    // Reusing a prepared player must not reuse another activation's audio
    // permission, including a fast swipe back to an earlier post.
    player.muted = true;
    setFirstFrameRendered(false);
    setHasStarted(false);
    setReadyToPlay(player.status === 'readyToPlay');
  }, [player, isActive]);
  React.useEffect(() => {
    if (Platform.OS !== 'web') return;
    const view = videoViewRef.current as unknown as { nativeRef?: { current: HTMLVideoElement | null } } | null;
    const element = view?.nativeRef?.current;
    if (!element) return;
    return observeFeedVideoFrame(element, () => setFirstFrameRendered(true), () => {
      player.muted = true;
      setFirstFrameRendered(false);
    });
  }, [player, isActive]);
  React.useLayoutEffect(() => {
    if (Platform.OS === 'web' || !isActive) return;
    // Native onFirstFrameRender is one-shot. A retained surface may already
    // have emitted it while preloading; advancing native progress is the
    // fallback when that same surface becomes active again.
    let lastTime = player.currentTime;
    player.timeUpdateEventInterval = 0.05;
    const subscription = player.addListener('timeUpdate', ({ currentTime }) => {
      if (currentTime > lastTime && player.status === 'readyToPlay') setFirstFrameRendered(true);
      lastTime = currentTime;
    });
    return () => subscription.remove();
  }, [player, isActive]);
  React.useEffect(() => {
    if (Platform.OS !== 'web' && firstFrameRendered) player.timeUpdateEventInterval = 0.25;
  }, [player, firstFrameRendered]);
  const showPoster = Boolean(posterSource || posterUri) && !videoVisible;
  const showFallbackCover = !showPoster && !videoVisible;
  // Fit/crop math runs against the full-bleed frame's aspect (the whole
  // page — see immersiveFrameHeight) against FULL_PAGE_COVER_CROP_THRESHOLD,
  // so a clip only ever crops its sides, never its top/head, exactly as PR
  // #196 fixed.
  const frameHeight = immersiveFrameHeight(pageHeight, bottomStripHeight);
  const frameAspect = pageWidth != null && frameHeight ? pageWidth / frameHeight : pageAspect;
  const cropFraction = 1 - Math.min(videoAspect, frameAspect) / Math.max(videoAspect, frameAspect);
  const coverThreshold = bottomStripHeight > 0 ? IMMERSIVE_FRAME_COVER_CROP_THRESHOLD : FULL_PAGE_COVER_CROP_THRESHOLD;
  const fit = 'cover' as const;
  const posterImage = posterSource ?? (posterUri ? { uri: posterUri } : undefined);
  React.useLayoutEffect(() => {
    const subscription = player.addListener('playingChange', ({ isPlaying }) => {
      if (isPlaying) setHasStarted(true);
    });
    const statusSubscription = player.addListener('statusChange', ({ status, error }) => {
      setReadyToPlay(status === 'readyToPlay');
      if (status !== 'readyToPlay') {
        player.muted = true;
        setFirstFrameRendered(false);
      }
      if (status === 'error') recordFeedVideoError(signalPostId ?? 'feed-video', remoteVideoUri(source), error?.message ?? 'Unknown player error');
    });
    if (player.status === 'readyToPlay') setReadyToPlay(true);
    const trackSubscription = player.addListener('videoTrackChange', ({ videoTrack }) => {
      const size = videoTrack?.size;
      if (size && size.width > 0 && size.height > 0) setVideoAspect(size.width / size.height);
    });
    return () => { subscription.remove(); statusSubscription.remove(); trackSubscription.remove(); };
  }, [player, signalPostId, source]);
  const firstFramePaintedRef = React.useRef(false);
  const reportFirstFramePainted = React.useCallback(() => {
    if (firstFramePaintedRef.current || !onFirstFramePainted) return;
    firstFramePaintedRef.current = true;
    onFirstFramePainted?.();
  }, [onFirstFramePainted]);
  React.useEffect(() => {
    if (videoVisible) reportFirstFramePainted();
  }, [videoVisible, reportFirstFramePainted]);
  const lastTimeRef = useRef(0);
  const finishedRef = useRef(false);
  React.useEffect(() => {
    if (progressBottom == null || !isActive) return undefined;
    const subscription = player.addListener('timeUpdate', ({ currentTime }) => {
      const duration = player.duration;
      setProgress(duration > 0 ? Math.min(1, Math.max(0, currentTime / duration)) : 0);
      if (!finishedRef.current && reachedEnd(lastTimeRef.current, currentTime, duration)) {
        finishedRef.current = true;
        onFinished?.();
      }
      lastTimeRef.current = currentTime;
    });
    return () => subscription.remove();
  }, [isActive, player, progressBottom, onFinished]);
  // Background/lock screen pauses the clip (and its watch timer) the same
  // way leaving the screen does.
  // Held (Watch Threads under the Studio menu) pauses exactly like leaving
  // the screen: muted, paused, position kept.
  const playbackHeld = React.useContext(FeedPlaybackHoldContext);
  const isScreenFocused = useIsFocused() && appActive && !playbackHeld;
  React.useLayoutEffect(() => {
    player.muted = true;
    if (!canPlayFeedAudio({
      active: isActive, focused: isScreenFocused, paused, laidOut: surfaceLaidOut, videoVisible,
    })) return;
    // React has removed the poster in this commit; allow that commit to
    // paint before releasing audio from this exact player.
    const frame = requestAnimationFrame(() => { player.muted = muted; });
    return () => {
      cancelAnimationFrame(frame);
      player.muted = true;
    };
  }, [player, isActive, isScreenFocused, paused, surfaceLaidOut, videoVisible, muted]);
  useMeaningfulVideoWatch(player, isActive && !paused && isScreenFocused, onWatched);
  useFeedWatchSignals(player, isActive, signalPostId);
  React.useEffect(() => {
    // Expo web attaches its HTML video view in a child passive effect;
    // a layout-effect play() runs too early and has no mounted view to start.
    // isFocused is required (not just isActive) so navigating to a modal on
    // top of the feed (e.g. the comments sheet) pauses this clip, and — the
    // real fix here — coming back explicitly re-issues play() rather than
    // relying on isActive alone, which never changes across that round trip
    // and left the last decoded frame frozen/gray on web until some other
    // state change happened to re-run this effect.
    //
    // pageWidth/pageHeight are also dependencies: on web, this cell can
    // mount (and this effect can first run) before the FlatList/parent has
    // measured a non-zero size for it, which — combined with the container-
    // sizing bug above — used to leave the player permanently paused with
    // nothing ever re-triggering play() once a real size arrived. Re-running
    // this effect when the page's measured size changes closes that gap.
    if (isActive && !paused && isScreenFocused && surfaceLaidOut && (pageWidth ?? 0) > 0 && (pageHeight ?? 0) > 0) {
      player.play();
    } else {
      player.pause();
      if (!isActive) player.currentTime = 0;
    }
  }, [isActive, paused, isScreenFocused, surfaceLaidOut, player, pageWidth, pageHeight]);
  React.useEffect(() => {
    player.playbackRate = rate;
  }, [player, rate]);

  // Full-bleed: the sharp video plays all the way to the bottom of the page
  // again (frameHeight === pageHeight, see immersiveFrameHeight above). There
  // is no overlay behind the floating tab bar at all any more — clearance
  // from it is handled by bottom padding on the scrollable content, not a
  // blurred strip.
  //
  // Explicit size on the sharp-clip wrapper itself rather than trusting it
  // to inherit height from an ancestor: on web, absoluteFill inside a
  // virtualized FlatList cell can resolve against an ancestor whose own
  // height collapsed to 0 (flex/auto sizing there doesn't behave like
  // native), which silently zeroed the entire video area while the
  // separately explicit-sized blurred mirror strip kept rendering fine —
  // exactly the all-black-with-nothing-playing symptom this was causing.
  const frameStyle = pageWidth != null && frameHeight != null
    ? { position: 'absolute' as const, top: 0, left: 0, width: pageWidth, height: frameHeight }
    : StyleSheet.absoluteFill;

  return (
    <>
      <View style={frameStyle} onLayout={event => {
        const { width, height } = event.nativeEvent.layout;
        setSurfaceLaidOut(width > 0 && height > 0);
      }}>
        {showPoster && (
          <CachedImage
            source={posterSource ?? { uri: posterUri! }}
            style={[StyleSheet.absoluteFill, { zIndex: 1 }]}
            contentFit={fit}
            priority={posterPriority}
            onLoad={reportFirstFramePainted}
          />
        )}
        {showFallbackCover && (
          <View
            style={[StyleSheet.absoluteFill, { zIndex: 1, backgroundColor: fallbackColor ?? '#0a0a0a' }]}
            pointerEvents="none"
          />
        )}
        <VideoView
          ref={videoViewRef}
          player={player}
          // Explicit size: on web the style lands on a <video>, which ignores
          // inset-only sizing and would otherwise render at its intrinsic size.
          style={[StyleSheet.absoluteFill, styles.videoFill]}
          contentFit={fit}
          nativeControls={false}
          onFirstFrameRender={() => {
            if (Platform.OS !== 'web') setFirstFrameRendered(true);
          }}
        />
        {/* Stays up for as long as the video is paused, gone on resume. */}
        <Animated.View style={[styles.pauseOverlay, { opacity: pauseOverlayOpacity }]} pointerEvents="none" testID="feed-paused-icon">
          <PausedPlayIcon />
        </Animated.View>
      </View>
      {captions && isActive ? (
        // Sits just above the caption/sound stack, clear of the rail.
        <CaptionsOverlay segments={captions} currentTime={captionTime} bottomOffset={(chromeTop ?? 140) + 8} />
      ) : null}
      {progressBottom != null && isActive && (
        <ScrubProgressBar
          player={player}
          progress={progress}
          bottom={progressBottom}
          chromeTop={chromeTop ?? progressBottom + 34}
          externallyPaused={paused}
          onScrubbingChange={onScrubbingChange}
        />
      )}
    </>
  );
}

function PhotoVisual({ uris, pageWidth, pageHeight, onPageChange, onFirstImagePainted }: { uris: string[]; pageWidth: number; pageHeight: number; onPageChange?: (index: number) => void; onFirstImagePainted?: () => void }) {
  const pages = uris.length > 0 ? uris : [''];
  return (
    <FlatList
      data={pages}
      style={StyleSheet.absoluteFill}
      keyExtractor={(uri, index) => `${uri}-${index}`}
      horizontal
      pagingEnabled
      showsHorizontalScrollIndicator={false}
      directionalLockEnabled
      nestedScrollEnabled
      onMomentumScrollEnd={(e) => {
        if (!onPageChange || pageWidth <= 0) return;
        const index = Math.round(e.nativeEvent.contentOffset.x / pageWidth);
        onPageChange(Math.max(0, Math.min(pages.length - 1, index)));
      }}
      renderItem={({ item: uri, index }) => (
        <View style={{ width: pageWidth, height: pageHeight }}>
          {uri ? (
            <CachedImage
              source={{ uri }}
              style={StyleSheet.absoluteFill}
              contentFit="contain"
              onLoad={index === 0 ? onFirstImagePainted : undefined}
            />
          ) : (
            <View style={[StyleSheet.absoluteFill, styles.mediaPlaceholder]}>
              <Icon name="image" size={42} color="#FFFFFF99" />
            </View>
          )}
        </View>
      )}
      getItemLayout={(_, index) => ({ length: pageWidth, offset: pageWidth * index, index })}
    />
  );
}

// The old inline ShopPill/right-rail/caption-block/top-bar JSX previously
// defined in this file has been rebuilt as its own component tree under
// components/buyer-feed/ (ShopSideTab, RightActionRail, CaptionBlock,
// FeedTopBar, LongPressMenu) — see the imports above. ShopSideTab and
// RightActionRail's *content* were updated to match dev PR #129's
// TikTok-exact sizing/placement (see those files); this file keeps the
// video player logic and gesture handling (SpotlightPage, VideoVisual,
// ScrubProgressBar) and the data/engagement hooks, and wires the
// presentational components to them below.

function SpotlightPageImpl({
  item, isActive, preload = false, isFirstItem = false, pageWidth, pageHeight, bottomClearance, headerClearance = 0, videoFrameInset, immersive: immersiveProp = false, hasTabBar = true, engagement, onLike, onDoubleTapLike, onSave, onRepost, onFollow, onOpenComments, onShopTag, onOpenCreator, onNotInterested, onBlockCreator, onVideoWatched, soundOn, onPausedChange, onChromeHiddenChange, onOpenShare, onFirstFramePainted, reduceMotion = false,
}: {
  item: SpotlightItem;
  isActive: boolean;
  /** Immediate neighbour of the active page — keep its player warm/buffered
   * (paused, muted) rather than tearing it down, so the swipe to it is
   * instant instead of starting a fresh decode. */
  preload?: boolean;
  /** The very first item in the feed — its poster gets `priority="high"`
   * so it wins the network/decode queue immediately after the bundle
   * loads, instead of competing evenly with every other prefetch. */
  isFirstItem?: boolean;
  pageWidth: number;
  pageHeight: number;
  /** The progress line's distance from the page bottom — the one fixed
   *  anchor the scrubber and caption hang off (see SCRUB_TAB_GAP). */
  bottomClearance: number;
  /** Measured overlay header bottom: clear-mode exit must remain tappable. */
  headerClearance?: number;
  /**
   * Height of the sharp video frame's bottom cutoff, from the page's bottom
   * edge — "the line" the immersive video stops at. Distinct from
   * `bottomClearance`, which is where the RAIL/CAPTION/scrub-bar chrome
   * anchors and includes extra breathing room above the bar
   * (`buyerTabBarMetrics`' `occupiedHeight`); the video frame instead needs
   * to land exactly on the bar's own top pixel (`barTopInset`), or a gap
   * of sharp (unblurred) video would show between the frame and the strip.
   * Falls back to `bottomClearance` when omitted, matching every caller
   * that predates this distinction (e.g. the full-screen creator player,
   * which has no tab bar at all).
   */
  videoFrameInset?: number;
  /** Buyer Home behind the floating tab bar. */
  immersive?: boolean;
  /** False for the full-screen creator player, which has no tab bar to blur under. */
  hasTabBar?: boolean;
  /** Opens the creator's profile (or returns to it from the creator player). */
  onOpenCreator: (item: SpotlightItem) => void;
  engagement: EngagementState | undefined;
  onLike: (id: string) => Promise<void>;
  onSave: (id: string) => Promise<void>;
  onRepost: (id: string) => Promise<void>;
  onFollow: (id: string) => Promise<void>;
  onOpenComments: (id: string) => void;
  onDoubleTapLike: (id: string) => void;
  onShopTag: (item: SpotlightItem, tag: SpotlightProductTag) => void;
  onNotInterested: (id: string, reason?: NotInterestedReason) => void;
  onBlockCreator?: (item: SpotlightItem) => void;
  onVideoWatched: (id: string) => void;
  /** Feed sound (always on; on web, on after the first gesture — see useFeedSound). */
  soundOn: boolean;
  /** The rail's animation values — the rail renders once above the pager
   *  (ThreadRailOverlay), and double-tap-to-like bumps its heart. */
  onOpenShare: (id: string) => void;
  /** Tells the feed when the active post is paused, so the rail's disc stops. */
  onPausedChange?: (id: string, paused: boolean) => void;
  onChromeHiddenChange?: (id: string, hidden: boolean) => void;
  /** Only passed for the very first feed item — see `VideoVisualProps`. */
  onFirstFramePainted?: () => void;
  /** Gates the follow badge's rotate/color-fill/fade sub-steps. */
  reduceMotion?: boolean;
}) {
  const { theme } = useAppTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { openReport } = useReportSheet();
  const { push } = useThreadPull();
  const feedApi = useApi();
  const commentCountDelta = useCommentCountDelta(item.id, item.commentsCount);
  // The creator player (no tab bar) always plays edge to edge like Buyer Home.
  const immersive = immersiveProp || !hasTabBar;
  const { userId: railViewerId } = useAuth();
  const { user: railViewer } = useUser();
  const [paused, setPaused] = useState(false);
  /** Which page of a multi-photo post is currently visible, for the pager dots. */
  /** Pause while the buyer is holding down on the left/center of the video — distinct from the tap-to-toggle `paused` above, so releasing always resumes rather than fighting a manual pause. */
  /** 2x while holding the right side of the video. */
  const [speedActive, setSpeedActive] = useState(false);

  const [captionExpanded, setCaptionExpanded] = useState(false);
  useEffect(() => { if (!isActive) setCaptionExpanded(false); }, [isActive]);
  // Shop tag pill's shared expand/collapse state — see ShopSideTab.tsx's
  // module comment for why this is lifted up here (its backdrop and its
  // visual pill render in two different places below).

  // Product tag waits ~1s after the video starts (polish #138), so the
  // first thing on screen is the video, then the thing to buy. The seller
  // name and caption stay static (#150).
  const [shopTagShown, setShopTagShown] = useState(false);
  const shopTagOpacity = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!isActive || !item.productTags?.length) {
      setShopTagShown(false);
      shopTagOpacity.setValue(0);
      return undefined;
    }
    const timer = setTimeout(() => {
      setShopTagShown(true);
      Animated.timing(shopTagOpacity, { toValue: 1, duration: reduceMotion ? 0 : 180, useNativeDriver: true }).start();
    }, SHOP_TAG_DELAY_MS);
    return () => clearTimeout(timer);
  }, [isActive, item.productTags?.length, reduceMotion, shopTagOpacity]);
  const onVideoFinished = useCallback(() => markVideoFinished(item.id), [item.id]);
  // Real sold-out state for the tagged product chip (V10) — asked only for
  // the active page and its neighbours, cached per product.
  const tagSoldOut = useProductSoldOut(item.productTags?.[0]?.productId, isActive || preload);
  // Real rendered height of the caption/sound stack below — see
  // CaptionBlock's `onHeightChange` and ScrubProgressBar's own comment.
  // Starts at the taller of the two nominal minimums so the very first
  // frame (before layout fires) still clears a repost row if there is one.
  const [captionBlockHeight, setCaptionBlockHeight] = useState(CAPTION_BLOCK_HEIGHT_WITH_REPOST);
  const [captionBottomOffset, setCaptionBottomOffset] = useState(item.credit ? 76 : 52);
  /** Long-press "Video options" sheet (components/buyer-feed/LongPressMenu). */
  const [menuOpen, setMenuOpen] = useState(false);
  const [watchedForRepost, setWatchedForRepost] = useState(false);
  React.useEffect(() => {
    if (!isActive || item.contentType === 'video') return;
    const timer = setTimeout(() => setWatchedForRepost(true), 4000);
    return () => clearTimeout(timer);
  }, [isActive, item.id, item.contentType]);
  const { showToast } = useFeedToast();
  // Auto-captions (lib/captions): only the active page asks for its track.
  const captionsFlag = useFeatureFlag('autoCaptions');
  const [captionsOn, setCaptionsOn] = useCaptionsPreference();
  const fetchCaptionTracks = useCallback(
    (id: string) => feedApi.posts.captions(id) as Promise<{ tracks: CaptionTrack[] }>,
    [feedApi],
  );
  const captionTrack = useReadyCaptionTrack(
    isActive ? item.id : undefined, item.contentType === 'video', captionsFlag, fetchCaptionTracks,
  );
  const postUrl = buildPostUrl(item.id);
  const downloadAbortRef = useRef<AbortController | null>(null);
  const handleDownload = useCallback(() => {
    const uri = item.mediaUris[0];
    if (!uri || downloadAbortRef.current) return;
    const controller = new AbortController();
    downloadAbortRef.current = controller;
    showToast('Saving video…', 'info');
    void saveVideoToPhotos(uri, item.id, { signal: controller.signal }).then(result => {
      downloadAbortRef.current = null;
      if (result.ok) showToast('Video saved to Photos.', 'info');
      else showToast(result.message, result.reason === 'cancelled' ? 'info' : 'error');
    });
  }, [item.id, item.mediaUris, showToast]);
  /** Where the double-tap heart appears: the second tap's point inside the
   *  page (TikTok / Instagram Reels), not a fixed spot. */
  const [heartBurstPoint, setHeartBurstPoint] = useState<{ x: number; y: number } | null>(null);
  const lastPressPoint = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const speedPillOpacity = useRef(new Animated.Value(0)).current;
  const lastTap = useRef(0);
  /** Steps the photo carousel one slide (edge taps); null for videos. */
  const photoStepRef = useRef<((delta: number) => boolean) | null>(null);
  /** Finger is down on the page: holds photo auto-advance (press-and-hold). */
  const [pressHolding, setPressHolding] = useState(false);
  const pauseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // No entrance animation on the overlay chrome (rail + bottom-info block):
  // it must move 1:1 with its own page as part of the same cell, exactly
  // like the video does, with zero opacity/position animation when a cell
  // becomes active — a previous "rise and fade in" spring keyed off
  // `isActive` becoming true fired on every single swipe (every cell starts
  // inactive, becomes active, that transition ran the spring every time),
  // reading as the whole overlay bouncing in on every swipe instead of
  // holding sturdy with the page. `chromeStyle` is now a plain, static,
  // always-settled style — kept as a style object (not removed outright) so
  // every call site below stays unchanged.
  const [clearMode, setClearMode] = useState(false);
  const [scrubbing, setScrubbing] = useState(false);
  const chromeStyle = clearModeChromeStyle(clearMode || scrubbing);
  useEffect(() => { if (isActive) onChromeHiddenChange?.(item.id, clearMode || scrubbing); }, [item.id, isActive, clearMode, scrubbing, onChromeHiddenChange]);
  const [photoAutoAdvance, setPhotoAutoAdvance] = usePhotoAutoAdvance();
  const openCreatorRef = useRef(() => onOpenCreator(item));
  openCreatorRef.current = () => onOpenCreator(item);
  const isVideoPost = item.contentType === 'video';
  const profileSwipe = useMemo(() => PanResponder.create({
    onMoveShouldSetPanResponder: (_e, g) => isVideoPost && claimsProfileSwipe(g.dx, g.dy),
    onPanResponderTerminationRequest: () => true,
    onPanResponderRelease: (_e, g) => { if (firesProfileSwipe(g.dx, g.dy, g.vx)) { haptic('select'); openCreatorRef.current(); } },
  }), [isVideoPost]);
  const friendReposts = item.friendReposts ?? [];
  const hasRepostIdentity = engagement?.reposted === true || friendReposts.length > 0;
  const repostLabel = engagement?.reposted
    ? friendReposts.length > 0
      ? `You and ${friendReposts[0].displayName} reposted`
      : 'You reposted'
    : friendReposts.length > 1
      ? `${friendReposts[0].displayName} and ${friendReposts.length - 1} friend${friendReposts.length === 2 ? '' : 's'} reposted`
      : `${friendReposts[0]?.displayName ?? 'A friend'} reposted`;

  React.useEffect(() => () => {
    if (pauseTimer.current) clearTimeout(pauseTimer.current);
  }, []);

  useEffect(() => { if (!isActive) setPaused(false); }, [isActive]);
  useEffect(() => { if (isActive) onPausedChange?.(item.id, paused); }, [item.id, isActive, paused, onPausedChange]);

  /** Double-tap heart: appears where the second tap landed, pops once
   *  (0.6 -> 1.1 -> 1), holds, fades. No particles, no second burst. */
  function burstHeart(point: { x: number; y: number }) {
    setHeartBurstPoint({ ...point });
  }

  function handleQuickTap() {
    const now = Date.now();
    if (now - lastTap.current < 280) {
      lastTap.current = 0;
      if (pauseTimer.current) { clearTimeout(pauseTimer.current); pauseTimer.current = null; }
      onDoubleTapLike(item.id);
      if (railViewerId) burstHeart(lastPressPoint.current);
    } else {
      lastTap.current = now;
      // Decided at the first tap's point, acted on only once it's clearly a
      // single tap: outer quarters of a multi-photo post step photos.
      const edge = item.contentType === 'video' ? 0 : edgeTapDirection(lastPressPoint.current.x, pageWidth, item.mediaUris?.length ?? 0);
      pauseTimer.current = setTimeout(() => {
        pauseTimer.current = null;
        if (edge !== 0) {
          if (photoStepRef.current?.(edge)) haptic('select');
          return;
        }
        setPaused(p => !p);
      }, 290);
    }
  }

  // Long-press opens Video options (2x lives in its Playback speed action);
  // single/double tap run from onPress, which RN skips after a long-press
  // or when a scroll steals the touch — no spurious pause.
  const longPressHandled = useRef(false);
  function cancelPressTimers() {
    if (pauseTimer.current) { clearTimeout(pauseTimer.current); pauseTimer.current = null; }
    lastTap.current = 0;
  }
  function handleLongPress() {
    cancelPressTimers();
    longPressHandled.current = true;
    haptic('longPress');
    setMenuOpen(true);
  }
  // Paging away mid-press must not leave a queued pause behind.
  useEffect(() => { if (!isActive) { cancelPressTimers(); longPressHandled.current = false; } }, [isActive]);
  // The "2x" pill follows the menu's Playback speed toggle.
  useEffect(() => {
    Animated.timing(speedPillOpacity, { toValue: speedActive ? 1 : 0, duration: 120, useNativeDriver: true }).start();
  }, [speedActive, speedPillOpacity]);
  function handlePressIn(evt: { nativeEvent: { locationX: number; locationY: number } }) {
    longPressHandled.current = false;
    if (item.contentType !== 'video') setPressHolding(true);
    lastPressPoint.current = { x: evt.nativeEvent.locationX, y: evt.nativeEvent.locationY };
  }
  function handlePressOut() {
    setPressHolding(false);
    if (longPressHandled.current) longPressHandled.current = false;
  }

  return (
    <View style={{ width: pageWidth, height: pageHeight, backgroundColor: '#000', ...(Platform.OS === 'web' ? { scrollSnapAlign: 'start', scrollSnapStop: 'always' } : {}) }} {...profileSwipe.panHandlers}>
      {/* Explicit width/height on the Pressable itself, not just its
          absoluteFill'd parent: on web, a plain Pressable/View with no
          intrinsic content and only absolutely-positioned children can
          collapse to 0 height inside a virtualized FlatList cell (flex/auto
          sizing there doesn't reliably inherit the ancestor's height the way
          native does) — which silently zeroed out the whole video area
          (390x0) while the separately-sized blurred mirror strip kept
          rendering, producing an all-black screen with nothing playing. */}
      <Pressable
        onPress={() => { if (!longPressHandled.current) handleQuickTap(); longPressHandled.current = false; }}
        onLongPress={handleLongPress}
        delayLongPress={LONG_PRESS_MS}
        testID={`video-touch-surface-${item.id}`}
        onPressIn={handlePressIn} onPressOut={handlePressOut} style={{ width: pageWidth, height: pageHeight }}>
        <View style={[StyleSheet.absoluteFill, { width: pageWidth, height: pageHeight }]}>
          {item.contentType === 'video'
            ? (
              <VideoVisual
                source={withVideoCaching(item.videoSource ?? item.mediaUris[0], Platform.OS !== 'web')}
                isActive={isActive}
                preload={preload}
                paused={paused}
                onWatched={() => { setWatchedForRepost(true); onVideoWatched(item.id); }}
                signalPostId={item.id}
                onFinished={onVideoFinished}
                rate={speedActive ? 2 : 1}
                muted={!soundOn}
                posterUri={item.videoPosterUri}
                posterSource={item.videoPosterSource}
                posterPriority={isFirstItem ? 'high' : undefined}
                fallbackColor={item.accentColor}
                immersive={immersive}
                progressBottom={immersive ? bottomClearance : undefined}
                // Drag-time scrub bubble must clear the WHOLE caption
                // stack (see ScrubProgressBar's comment) — its top edge is
                // this same bottomClearance anchor plus CAPTION_BOTTOM_GAP
                // plus the stack's *measured* height (captionBlockHeight,
                // from CaptionBlock's onHeightChange below), plus a small
                // margin. This moves only the bubble, never the caption.
                chromeTop={immersive
                  ? bottomClearance + CAPTION_BOTTOM_GAP + captionBlockHeight + 8
                  : undefined}
                pageAspect={pageHeight > 0 ? pageWidth / pageHeight : undefined}
                pageWidth={pageWidth}
                pageHeight={pageHeight}
                // Media continues behind the floating bar. Only chrome,
                // captions and the progress control reserve its clearance.
                bottomStripHeight={0}
                onFirstFramePainted={isFirstItem ? onFirstFramePainted : undefined}
                captions={captionTrack && captionsOn ? captionTrack.segments : undefined}
                onScrubbingChange={setScrubbing}
              />
            )
            : (
              <PhotoCarousel
                aspects={item.mediaAspects ?? item.mediaUris?.map(() => item.photoAspect)}
                postId={item.id}
                uris={item.mediaUris}
                pageWidth={pageWidth}
                pageHeight={pageHeight}
                isActive={isActive || preload}
                // Below the floating header; tappable dots clear the entire
                // measured caption/sound stack, not just the tab bar.
                counterTop={insets.top + (hasTabBar ? 60 : 16)}
                indicatorBottom={bottomClearance + CAPTION_BOTTOM_GAP + captionBlockHeight + 8}
                onFirstImagePainted={isFirstItem ? onFirstFramePainted : undefined}
                autoAdvance={photoAutoAdvance && isActive && !menuOpen}
                holding={paused || pressHolding}
                stepRef={photoStepRef}
              />
            )}
          <TapHeartBurst point={heartBurstPoint} reduceMotion={reduceMotion} />
          {item.contentType === 'video' && (
            <Animated.View
              pointerEvents="none"
              style={[styles.speedPill, { opacity: speedPillOpacity, transform: [{ scale: speedPillOpacity.interpolate({ inputRange: [0, 1], outputRange: [0.8, 1] }) }] }]}
              {...a11yHidden(true, 'no')}
            >
              <Icon name="fast-forward" size={12} color={ON_DARK} />
              <Text style={styles.speedPillText}>2x</Text>
            </Animated.View>
          )}
        </View>
      </Pressable>

      {/* Legibility scrims moved out of this per-cell component — see the
          fixed overlay siblings rendered once above the FlatList in
          FeedScreen, so they no longer scroll away with the page during a
          swipe (each cell used to carry its own copy, which visibly slid
          off with the content). */}

      {/* "more" caption: dim the video a little so the full text reads,
          TikTok-style (#151). Tapping the dimmed video collapses it. */}
      {clearMode && <ClearModeExit top={Math.max(insets.top + 8, headerClearance + 12)} right={12 + insets.right} onExit={() => setClearMode(false)} />}

      {captionExpanded && (
        <Pressable
          style={[StyleSheet.absoluteFill, styles.captionDim]}
          onPress={() => setCaptionExpanded(false)}
          accessibilityRole="button"
          accessibilityLabel="Collapse caption"
        />
      )}

      {/* ─ Shop tag pill (components/buyer-feed/ShopSideTab) ─ resting
          pill now lives inside CaptionBlock's stack (its `topSlot`, below)
          instead of floating at this top level. Only this full-screen
          "tap outside collapses it" backdrop stays here — it has to cover
          the whole video, not just the small caption-stack box the pill
          itself renders inside. */}

      {/* The right action rail and its share sheet render once above the
          pager (ThreadRailOverlay in FeedScreen), not per cell, so they
          never move while swiping. */}

      <LongPressMenu
        visible={menuOpen}
        creator={item.creator}
        isVideo={item.contentType === 'video'}
        speedActive={speedActive}
        onToggleSpeed={() => setSpeedActive(v => !v)}
        saved={engagement?.saved === true}
        onToggleSave={() => { void onSave(item.id); }}
        reposted={engagement?.reposted === true}
        canRepost={item.allowReposts !== false}
        onToggleRepost={() => { void onRepost(item.id); }}
        onShare={() => onOpenShare(item.id)}
        onCopyLink={postUrl ? () => {
          void Clipboard.setStringAsync(postUrl).then(
            () => {
              showToast('Link copied.', 'info');
              if (isUUIDId(item.id)) void feedApi.posts.interact(item.id, { type: 'share' }).catch(() => {});
            },
            () => showToast('Could not copy the link. Try again.', 'error'),
          );
        } : undefined}
        captions={captionTrack ? { on: captionsOn, onToggle: () => setCaptionsOn(!captionsOn) } : undefined}
        canDownload={item.allowDownloads !== false && !!item.mediaUris[0]}
        onDownload={handleDownload}
        onNotInterested={(reason) => onNotInterested(item.id, reason)}
        onBlock={onBlockCreator ? () => onBlockCreator(item) : undefined}
        blockLabel={`Block ${item.creator}`}
        onReport={() => openReport({
          targetType: item.contentType === 'video' ? 'video' : 'post',
          targetId: item.id,
          label: 'Post',
          ownerId: item.sellerId,
          ownerName: item.creator,
        })}
        clearMode={clearMode}
        photoAutoAdvance={item.contentType !== 'video' && item.mediaUris.length > 1 ? { on: photoAutoAdvance, onToggle: () => setPhotoAutoAdvance(!photoAutoAdvance) } : undefined}
        onToggleClearMode={() => setClearMode(v => !v)}
        onClose={() => setMenuOpen(false)}
      />

      {/* Bottom legibility fade, under the caption (not over it) so the name
          and caption stay pure white on light clips. */}
      {immersive && (
        <LinearGradient
          pointerEvents="none"
          colors={['rgba(0,0,0,0)', 'rgba(0,0,0,0.2)', 'rgba(0,0,0,0.42)', 'rgba(0,0,0,0.6)']}
          locations={[0, 0.35, 0.7, 1]}
          style={[styles.bottomScrim, { height: 260 }]}
          testID="caption-scrim"
        />
      )}

      {/* ─ Bottom-left overlay: Shop pill, creator, caption (components/buyer-feed/CaptionBlock) ─
          One fixed anchor for every post: CAPTION_BOTTOM_GAP above the
          progress line (bottomClearance). */}
      <CaptionBlock
        style={[chromeStyle, { bottom: bottomClearance + CAPTION_BOTTOM_GAP }]}
        onCaptionBottomOffsetChange={setCaptionBottomOffset}
        location={item.location}
        creator={item.creator}
        verified={!!item.verified}
        sponsored={item.sponsored}
        remixCredit={item.remixCredit}
        postLabel={item.labels?.includes('bts') ? BTS_LABEL_TEXT : undefined}
        productMentions={item.productMentions}
        onProductMention={(mention) => onShopTag(...mentionShopTarget(item, mention))}
        official={item.official}
        credit={item.credit ? {
          label: creditLabel(item.credit, item.contentType === 'video' ? 'video' : 'photos'),
          onPress: item.credit.userId
            ? () => router.push(profileHref({
                userId: item.credit!.userId!,
                accountType: item.credit!.accountType ?? 'buyer',
                handle: item.credit!.handle ? `@${item.credit!.handle}` : undefined,
              }) as never)
            : undefined,
        } : undefined}
        caption={item.caption}
        friendReposts={friendReposts}
        selfRepost={engagement?.reposted ? { avatarUri: railViewer?.imageUrl, name: railViewer?.fullName ?? 'You' } : undefined}
        hasRepostIdentity={hasRepostIdentity}
        repostLabel={repostLabel}
        onOpenRepostIdentity={() => {
          const friend = friendReposts[0];
          // buyer-other-profile reads `userId` — the old `id` param opened a blank profile.
          if (friend) router.push(profileHref({ userId: friend.userId, accountType: 'buyer', name: friend.displayName }) as never);
        }}
        captionExpanded={captionExpanded}
        onToggleCaptionExpanded={() => setCaptionExpanded(v => !v)}
        onOpenCreator={() => onOpenCreator(item)}
        onPressInCreator={() => prefetchCreatorProfile(item)}
        onHeightChange={setCaptionBlockHeight}
        belowCaptionSlot={<PollCard postId={feedPostId(item.id)} variant="overlay" />}
        soundActive={isActive}
        reduceMotion={reduceMotion}
        topSlot={!!item.productTags?.length && shopTagShown && <View style={{ alignItems: 'flex-start', gap: 8 }}>
          {!!item.productTags?.length && shopTagShown && (
          <Animated.View style={{ opacity: shopTagOpacity }}>
            <ShopTagPill
              tag={item.productTags[0]}
              extraCount={Math.max(0, item.productTags.length - 1)}
              onPress={() => onShopTag(item, item.productTags![0])}
              soldOut={tagSoldOut}
            />
          </Animated.View>
          )}
        </View>}
      />
    </View>
  );
}

// Compares `engagement` by value and every callback by identity — see
// lib/feedPageMemo.ts for why a like then re-renders only its own page.
const SpotlightPage = React.memo(SpotlightPageImpl, (before, after) =>
  before.headerClearance === after.headerClearance && spotlightPagePropsEqual(before, after));

// ─── Right action rail, rendered once above the pager ─────────────────────────

/**
 * The rail (and its share sheet) for whichever post is on screen. Rendered
 * ONCE as an overlay above the pager instead of inside every page, so it
 * physically never moves during a swipe: when the active post changes, the
 * avatar, follow badge, like/save state and counts swap in place with no
 * animation. Its position is one constant (`bottom`), the same for every
 * post type.
 */
function ThreadRailOverlay({
  item, engagement, bottom, paused, reduceMotion, shareOpen, onOpenShare, onCloseShare,
  onLike, onSave, onRepost, onFollow, onOpenCreator, onNotInterested, onBlockCreator,
}: {
  item: SpotlightItem; engagement: EngagementState | undefined; bottom: number;
  onBlockCreator?: (item: SpotlightItem) => void;
  paused: boolean; reduceMotion: boolean; shareOpen: boolean;
  onOpenShare: (id: string) => void; onCloseShare: () => void;
  onLike: (id: string) => Promise<void>; onSave: (id: string) => Promise<void>;
  onRepost: (id: string) => Promise<void>; onFollow: (id: string) => Promise<void>;
  onOpenComments: (id: string) => void;
  onOpenCreator: (item: SpotlightItem) => void; onNotInterested: (id: string) => void;
}) {
  const insets = useSafeAreaInsets();
  const { userId } = useAuth();
  const focused = useIsFocused();
  const appActive = useAppActive();
  const playbackHeld = React.useContext(FeedPlaybackHoldContext);
  const { openReport } = useReportSheet();
  const { showToast } = useFeedToast();
  const commentCountDelta = useCommentCountDelta(feedPostId(item.id));
  const [commentsOpen, setCommentsOpen] = useState(false);
  useEffect(() => { setCommentsOpen(false); onCloseShare(); }, [item.id]);
  const report = () => openReport({ targetType: item.contentType === 'video' ? 'video' : 'post',
    targetId: feedPostId(item.id), label: 'Post', ownerId: item.sellerId, ownerName: item.creator });
  return <>
    <RightActionRail
      style={{ bottom, right: RAIL_RIGHT + insets.right }} creator={item.creator} hostId={item.sellerId}
      avatarColor={item.avatarColor} avatarUri={item.avatarUri} avatarSource={item.official ? OFFICIAL_AVATAR_SOURCE : undefined}
      isOfficial={item.official} isSelf={!!userId && item.sellerId === userId} initials={item.initials}
      engagement={engagement} commentsCount={(item.commentsCount ?? (engagement?.comments ?? []).length) + commentCountDelta}
      shares={engagement?.shares ?? item.shares} saves={item.saves}
      onOpenCreator={() => onOpenCreator(item)} onPressInCreator={() => prefetchCreatorProfile(item)}
      onFollow={() => onFollow(item.id)} onLike={() => onLike(item.id)}
      onOpenComments={() => { haptic('sheet'); setCommentsOpen(true); }}
      onSave={() => onSave(item.id)} onSaveLongPress={() => {
        const toast = savedPostToast({ ...item, id: feedPostId(item.id) });
        if (toast.action?.kind === 'save-to-collection') emitSaveHeartEvent({ type: 'post-sheet', item: toast.action.item, thumbnailUri: toast.thumbnailUri });
      }}
      onShare={() => onOpenShare(item.id)} testIdBase={item.id} reduceMotion={reduceMotion}
      footerSlot={<SoundDisc avatarUri={item.avatarUri} avatarSource={item.official ? OFFICIAL_AVATAR_SOURCE : undefined}
        initials={item.initials} sound={item.sound} spinning={focused && appActive && !playbackHeld && item.contentType === 'video' && !paused}
        reduceMotion={reduceMotion} soundOn onPress={() => {}} testID={`sound-disc-${item.id}`} />}
    />
    <ThreadCommentsSheet visible={commentsOpen} postId={feedPostId(item.id)} postAuthorId={item.sellerId}
      postAuthorName={item.creator} postCaption={item.caption} onClose={() => setCommentsOpen(false)} />
    <ThreadShareSheet visible={shareOpen} postId={feedPostId(item.id)} creator={item.creator} caption={item.caption}
      productName={item.productName} mediaUri={item.mediaUris[0]} isVideo={item.contentType === 'video'}
      shareCount={engagement?.shares ?? item.shares} reposted={!!engagement?.reposted} onRepost={() => onRepost(item.id)}
      recommendationReason={item.sponsored ? 'This is a paid promotion.' : 'You are viewing a post in the Threads feed. Posts can include accounts you follow and posts available to you.'}
      onClose={onCloseShare} onReport={report} onNotInterested={() => onNotInterested(item.id)} onFeedback={showToast}
      onBlock={onBlockCreator ? () => onBlockCreator(item) : undefined} />
  </>;
}

// CommentsModal replaced by navigation to /buyer-post-comments (see handleOpenComments).

// ─── Type guard for the feed union ───────────────────────────────────────────

function isLiveStreamItem(item: SpotlightItem | LiveStreamFeedItem | JustDroppedRailItem): item is LiveStreamFeedItem {
  return (item as LiveStreamFeedItem)._isLive === true;
}

// demo=1 preview only: lay the official @brandthread samples out the way the
// server seeds a brand-new user (official in slot 1, then every 3rd slot).
function withPreviewOfficialPosts(posts: SpotlightItem[]): SpotlightItem[] {
  if (!isPreviewDemoMode()) return posts;
  const [video, slideshow, photo] = previewOfficialPosts().map(mapSellerPost).filter((p): p is SpotlightItem => p !== null);
  return [video, ...posts.slice(0, 2), slideshow, ...posts.slice(2, 4), photo, ...posts.slice(4)];
}

// ─── Map a service SellerThreadPost to the feed display format ────────────────
// Returns null only when a post has no displayable media. Photo, slideshow, and
// video posts all share the same full-screen Thread surface.

/** Fields some feed payloads carry beyond `SellerThreadPost` (read when present). */
type FeedPostExtras = { savesCount?: number | null; location?: string | null; locationName?: string | null };

function mapSellerPost(post: SellerThreadPost): SpotlightItem | null {
  if (!post.mediaUris?.length) return null;
  const tag = post.productTags?.[0];
  return {
    id: post.id,
    remixCredit: remixCreditLabel(post.remixOf),
    creator: post.authorName,
    handle: post.authorHandle,
    avatarColor: post.authorColor,
    avatarUri: post.authorAvatarUri,
    initials: post.authorInitials,
    mediaUris: post.mediaUris,
    videoSource: post.contentType === 'video' ? pickPlaybackUri(post.hlsUrl, post.mediaUris[0], Platform.OS !== 'web') : undefined,
    videoPosterUri: post.thumbnailUri,
    mediaAspects: post.mediaUris.map((_, i) => resolveAspect(post.mediaDims?.[i], {
      postId: post.id, what: `media[${i}]`, ratio: post.aspectRatio,
    })),
    photoAspect: (() => {
      const [w, h] = (post.aspectRatio ?? '').split(':').map(Number);
      return w > 0 && h > 0 ? w / h : undefined;
    })(),
    contentType: post.contentType === 'video' || post.contentType === 'slideshow' ? post.contentType : 'photo',
    caption: post.caption,
    hashtags: post.hashtags,
    sound: post.sound
      ? `${post.sound.soundTitle} · ${post.sound.artist}`
      : `Original Sound · ${post.authorHandle.slice(1)}`,
    productName: tag?.productName ?? 'Shop Now',
    productPrice: tag ? formatMoney(tag.priceCents) : '',
    productOriginalPrice: null,
    accentColor: post.authorColor,
    likes: post.likesCount,
    likedByMe: post.likedByMe === true,
    comments: [],
    reposts: post.repostsCount,
    repostedByMe: post.repostedByMe,
    friendReposts: post.friendReposts,
    shares: Number(post.sharesCount ?? 0),
    saves: Number(post.savedCount ?? (post as FeedPostExtras).savesCount ?? 0),
    savedByMe: post.savedByMe === true,
    location: (post as FeedPostExtras).location ?? (post as FeedPostExtras).locationName ?? undefined,
    productId: tag?.productId,
    sellerId: post.authorId,
    authorAccountType: post.authorAccountType === 'buyer' ? 'buyer' : 'seller',
    productTags: post.productTags ?? [],
    commentsCount: post.commentsCount,
    sponsored: post.sponsored === true ? true : undefined,
    sponsoredBoostId: post.sponsoredBoostId,
    allowDownloads: post.visibility?.allowDownloads !== false,
    allowReposts: post.visibility?.allowReposts !== false,
    productMentions: post.productMentions,
    labels: post.labels,
    official: post.isOfficial === true ? true : undefined,
    verified: post.isOfficial === true,
    credit: post.credit ?? null,
  };
}

/**
 * Preview catalog products need a real multi-photo gallery to test the
 * full-bleed swipeable carousel (product shots + "model photos"), not just
 * the single video poster frame. Reuse the runway poster set — 3-5 images
 * per product, cycled by an offset derived from the product id so different
 * preview products don't all show the same sequence.
 */
function buildPreviewGalleryUris(item: SpotlightItem, productId: string): string[] {
  const pool = FASHION_PREVIEW_POSTER_URIS;
  if (pool.length === 0) return item.videoPosterUri ? [item.videoPosterUri] : [];
  let seed = 0;
  for (let i = 0; i < productId.length; i++) seed = (seed * 31 + productId.charCodeAt(i)) >>> 0;
  const count = 3 + (seed % 3); // 3-5 images
  const start = seed % pool.length;
  const uris = Array.from({ length: count }, (_, i) => pool[(start + i) % pool.length]);
  // Lead with this post's own poster so the first frame still matches the tag.
  if (item.videoPosterUri && !uris.includes(item.videoPosterUri)) uris[0] = item.videoPosterUri;
  return uris;
}

function buildPreviewShopProduct(
  item: SpotlightItem,
  tag: { productId: string; productName: string; priceCents: number },
): BuyerProduct {
  const optionId = `${tag.productId}-size`;
  const sizes = ['XS', 'S', 'M', 'L'].map(label => ({
    id: `${optionId}-${label.toLowerCase()}`,
    label,
  }));
  const galleryUris = buildPreviewGalleryUris(item, tag.productId);
  return {
    id: tag.productId,
    sellerId: item.sellerId ?? `preview-seller-${item.id}`,
    sellerName: item.creator,
    sellerHandle: item.handle,
    // Preview posts don't have a separate seller-profile photo asset — the
    // post's own poster is a real, already-loaded image for this fixture,
    // and a reasonable stand-in so the cart's seller-group header shows a
    // real avatar instead of always falling back to the initial.
    sellerAvatarUri: item.videoPosterUri,
    name: tag.productName,
    description: item.caption,
    priceCents: tag.priceCents,
    imageUris: galleryUris,
    category: 'High Fashion',
    isPreOrder: false,
    cancellationPolicy: 'Preview item — no real order will be placed.',
    // Bug fix (live-check follow-up): this used to be a dev-mode disclaimer
    // ('Preview item — no payment will be collected.') that leaked straight
    // into the buyer-facing shipping/returns line in ShopProductSheet.tsx
    // (`{SHIPPING_ESTIMATE_COPY} · {product.refundPolicy}`) — real per-
    // product returns copy, same convention as the seeded catalog's own
    // RETURNS_POLICY (lib/previewProducts.ts), not an internal note.
    refundPolicy: 'Returns accepted within 14 days of delivery for unworn items with tags attached.',
    options: [{ id: optionId, name: 'Size', values: sizes }],
    variants: sizes.map((size, index) => ({
      id: `${tag.productId}-variant-${size.label.toLowerCase()}`,
      title: size.label,
      optionValues: [{ optionId, valueId: size.id }],
      priceCents: tag.priceCents,
      inventoryQuantity: 3 + index * 2,
      isAvailable: true,
      imageUri: item.videoPosterUri,
    })),
    isActive: true,
    tags: ['runway', 'preview', 'high-fashion'],
  };
}

// ShopProductSheet is now imported from @/components/ShopProductSheet

// ─── Screen ──────────────────────────────────────────────────────────────────
// buyerMode = false: standard seller/shared feed — no demand sentinel.
// buyerMode = true:  buyer feed — [DEMAND_PAGE_SENTINEL, ...contentItems].
//   Index 0 renders BuyerHighDemandPage; indices 1+ are regular SpotlightPage/LiveStreamPage items.
//   getItemLayout is uniform for all items and uses the measured tab scene.

interface FeedScreenProps {
  buyerMode?: boolean;
  showFashionPreview?: boolean;
  creatorFeed?: CreatorFeedConfig;
  /**
   * Discover tile tap (app/discover-player.tsx?postId=): this IS the Threads
   * feed — same header, data and interactions — with the tapped post as its
   * first item, then the normal For You content after it.
   */
  anchorPostId?: string;
  /**
   * Watch Threads (app/(tabs)/watch-threads.tsx): the top row leads with a
   * Back control to wherever the seller came from.
   */
  onBack?: () => void;
  /**
   * Watch Threads: true while the seller's Studio menu covers the feed —
   * the playing clip pauses and goes silent, keeping its place, and
   * resumes when the menu closes back onto it.
   */
  playbackHeld?: boolean;
  /**
   * Watch Threads sits above the seller's floating tab bar (regular size,
   * Studio + AI circles) instead of buyer Home's compact one, so the
   * rail, caption and progress line clear that bar instead.
   */
  overSellerTabBar?: boolean;
}

/** FeedScreen's playbackHeld, read by the video player and the rail's sound disc. */
const FeedPlaybackHoldContext = React.createContext(false);

export default function FeedScreen(props: FeedScreenProps) {
  const { userId } = useAuth();
  return (
    <FeedPlaybackHoldContext.Provider value={!!props.playbackHeld}>
      <FeedToastProvider key={userId ?? 'guest'}><FeedScreenContent {...props} /></FeedToastProvider>
    </FeedPlaybackHoldContext.Provider>
  );
}

function FeedScreenContent({
  buyerMode = false,
  showFashionPreview = false,
  creatorFeed,
  anchorPostId,
  onBack,
  overSellerTabBar = false,
  playbackHeld = false,
}: FeedScreenProps) {
  const { theme } = useAppTheme();
  const palette = theme as typeof theme & { background?: string; surface?: string; card?: string; border?: string; text?: string; muted?: string; subtle?: string; };
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const { accent: PURPLE, accentLight: PURPLE_LIGHT, secondary: CYAN } = theme;
  const insets = useSafeAreaInsets();
  // Same fix as components/layout/TabPageHeader.tsx: outside of a real
  // device (or a preview frame that actually emulates one), the browser
  // never fills in a non-zero `env(safe-area-inset-top)`, so
  // react-native-safe-area-context's web implementation reads 0 for
  // `insets.top` — which put the buyer top row (paddingTop:
  // previewTopInset + 4, below) flush against, and partly behind, a
  // simulated Dynamic Island in the 390x844 web preview.
  // `useHeaderTopInset()` (this polish pass's standard notch gate, was a
  // flat 52) still uses a real, non-zero `insets.top` when the environment
  // actually provides one (a real device, or a preview frame that does
  // emulate the notch) instead of always overriding it on web.
  const previewTopInset = useHeaderTopInset();
  const previewBottomInset = insets.bottom;
  const isBuyerSurface = buyerMode || showFashionPreview;
  // Seeded fashion-preview posts (and their first-frame poster) only under the
  // explicit web preview demo opt-in (`?bt_preview=…&demo=1`). Latched at
  // mount: Expo Router drops the query on in-app navigation, and the seeded
  // feed must not vanish mid-session. Dev builds on a fresh account see the
  // real (possibly empty) feed.
  const [previewFeedEnabled] = useState(() => isPreviewDemoMode());
  const isCreatorFeed = !!creatorFeed;
  const creatorSource = creatorFeed?.source;
  const creatorId = creatorFeed?.id;
  const creatorStartPostId = creatorFeed?.startPostId;
  const creatorExactPost = creatorFeed?.exactPost;
  // Search collapsed from its own bar row into a plain icon inside
  // buyerTopRow (TikTok-style), so the floating top overlay is now just
  // topBar's own paddingTop plus that one row's height — single source of
  // truth so BuyerHighDemandPage's content never renders underneath it
  // (see styles.topBar / styles.buyerTopRow below).
  //
  // V8 (less-AI pass): the row is 44pt tall; its top padding drops by the
  // same 5pt its half-height grew, so the icons/tabs' center line (and
  // buyerHeaderHeight below) stays where it was.
  const buyerTopRowPaddingTop = Math.max(0, previewTopInset - 1);
  const buyerHeaderHeight = buyerTopRowPaddingTop + TOP_TABS_ROW_HEIGHT + 1;
  // Cart and Search flank the centered LIVE / Following / Threads tabs.
  const topRowIconGap = windowWidth < 350 ? 8 : 14;
  const topRowSideGutter = windowWidth < 350 ? 12 : 16;
  // Guard width for the centered tabs (buyerTabSwitcherWrap below): the
  // left cluster is the inset cart, the right is search alone.
  // Bounding the tabs' wrap symmetrically by the wider cluster's
  // width (not a flat 0) keeps the tabs screen-centered (both bounds equal
  // — that's what centering means here) while guaranteeing the underline
  // labels' own box never physically reaches into either icon cluster's
  // tap area at any screen width, down to 320pt.
  // Watch Threads (onBack) is one icon a side too — Back left, bag right
  // (Dev: no LIVE, no search there) — so the same single-icon guard keeps
  // its two tabs dead center.
  const topRowSideGuard = 24 + 6;
  // The feed is the buyer Home tab, always shown with the tab bar's compact
  // (Instagram iOS 26-style) sizing — see BuyerTabBar/buyerTabBarMetrics —
  // so its own layout math uses the compact inset, not the regular one every
  // other buyer screen still gets.
  const compactBarInset = useBuyerTabBarInset('compact');
  // Distinct from `buyerBarInset` above (which pads ordinary chrome with
  // extra breathing room) — this is the tab bar's own top pixel, the exact
  // "line" the immersive video frame stops at. See videoFrameInset's doc
  // comment on SpotlightPageImpl for why the two must stay separate.
  const compactBarTopInset = useBuyerTabBarTopInset('compact');
  // The compact capsule is the regular one scaled down about its centre
  // (BuyerTabBar's capsuleAnimatedStyle), so its visible top edge sits half
  // the height difference below the compact layout's barTopInset.
  const regularBarMetrics = useBuyerTabBarMetrics(1, 'regular');
  const compactBarMetrics = useBuyerTabBarMetrics(1, 'compact');
  const compactBarVisualTop = compactBarTopInset + (regularBarMetrics.capsuleHeight - compactBarMetrics.capsuleHeight) / 2;
  // Watch Threads: the seller bar (2 side circles, regular size, never
  // scaled) — its occupied height, and its own top pixel for the video frame
  // and the progress line.
  const sellerBarMetrics = useBuyerTabBarMetrics(2, 'regular');
  const buyerBarInset = overSellerTabBar ? sellerBarMetrics.occupiedHeight : compactBarInset;
  const buyerBarTopInset = overSellerTabBar ? sellerBarMetrics.barTopInset : compactBarTopInset;
  const buyerBarVisualTop = overSellerTabBar ? sellerBarMetrics.barTopInset : compactBarVisualTop;
  const router = useRouter();
  const shopperRoutes = useShopperRoutes();
  const { userId, isLoaded: authLoaded } = useAuth();
  // Guests browse the feed; like/save/repost/follow prompt sign-in (returnTo).
  const { requireSignIn } = useSignInGate();
  const { push } = useThreadPull();
  const { showToast } = useFeedToast();

  const [engagements, setEngagements] = useState<Record<string, EngagementState>>({});
  // Latest engagements for the like/save/repost/follow handlers. Reading it
  // through a ref keeps those callbacks' identities stable across a like, so
  // SpotlightPage's memo comparator only re-renders the page whose own
  // `engagement` changed instead of every mounted page.
  const engagementsRef = useRef(engagements);
  const followPendingRef = useRef(new Set<string>());
  engagementsRef.current = engagements;
  const actionAccountRef = useRef(userId);
  actionAccountRef.current = userId;
  useEffect(() => userId ? subscribePostEngagement(userId, (id, patch) => {
    setEngagements(previous => {
      if (!previous[id]) return previous;
      return { ...previous, [id]: { ...previous[id], ...patch } };
    });
  }) : undefined, [userId]);
  // Sound is always on (no mute control) — see hooks/useFeedSound.ts.
  const soundOn = useFeedSound();
  const [hiddenRailFor, setHiddenRailFor] = useState<string | null>(null);
  const handleChromeHiddenChange = useCallback((id: string, hidden: boolean) => { setHiddenRailFor(prev => hidden ? id : prev === id ? null : prev); }, []);
  const [sharePostId, setSharePostId] = useState<string | null>(null);
  const handleOpenShare = useCallback((id: string) => setSharePostId(id), []);
  // Which post is paused right now (tap/hold), so the rail's disc stops with it.
  const [pausedPostId, setPausedPostId] = useState<string | null>(null);
  const handlePausedChange = useCallback((id: string, isPaused: boolean) => {
    setPausedPostId(prev => (isPaused ? id : prev === id ? null : prev));
  }, []);
  const [showGestureGuide, setShowGestureGuide] = useState(false);
  // Measured height of the absolutely-positioned top bar overlay (status
  // area + header row + tabs) so the first-load FeedSkeleton starts below
  // it instead of under the status bar/header (QA-0441/0442).
  const [topBarHeight, setTopBarHeight] = useState(0);
  const onTopBarLayout = useCallback((e: LayoutChangeEvent) => {
    const h = Math.round(e.nativeEvent.layout.height);
    setTopBarHeight(prev => (prev === h ? prev : h));
  }, []);
  const [activeIndex, setActiveIndex] = useState(0);
  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 });
  const pageWidth = viewportSize.width || windowWidth;
  const pageHeight = viewportSize.height || windowHeight;
  const viewportReady = viewportSize.width > 0 && viewportSize.height > 0;
  const [showSearch, setShowSearch] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [showNotifs, setShowNotifs] = useState(false);
  const [feedTab, setFeedTab] = useState<'following' | 'for-you'>('for-you');
  // `?tab=following` (the weekly followed-brands digest push) opens Home on
  // Following. Cleared once applied so the next push can select it again.
  const { tab: tabParam } = useLocalSearchParams<{ tab?: string }>();
  useEffect(() => {
    if (creatorFeed || tabParam !== 'following') return;
    setFeedTab('following');
    router.setParams({ tab: undefined });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabParam]);
  // Buyer Home's LIVE tab (header: LIVE · Following · Threads). Kept apart
  // from `feedTab` so the post feed underneath keeps its tab, position and
  // loaded pages — switching LIVE -> Threads is instant, no reload.
  const [liveTabActive, setLiveTabActive] = useState(false);
  // Header tab tap (HomeFeedTabs already updated its own label/underline;
  // this runs in a transition). Returning to the tab the feed was already
  // on keeps its place.
  const handleHomeTabChange = useCallback((tab: HomeFeedTabId) => {
    if (tab === 'live') { setLiveTabActive(true); return; }
    setLiveTabActive(false);
    if (tab === feedTab) return;
    setActiveIndex(0);
    setFeedTab(tab);
  }, [feedTab]);
  // Following|Threads content cross-fade: a soft 150ms dissolve on the
  // list's own opacity when the tab (and therefore its underlying data)
  // changes, instead of the new content just popping in. Gated by
  // `reduceMotion` (declared below) via the effect that sets it from
  // AccessibilityInfo.
  const feedContentOpacity = useRef(new Animated.Value(1)).current;
  const [shopSelection, setShopSelection] = useState<ShopSheetSelection | null>(null);
  const [cartCount, setCartCount] = useState(0);
  const [reduceMotion, setReduceMotion] = useState<boolean | null>(null);
  const [hasUnread, setHasUnread] = useState(false);
  // Real TikTok never shows a placeholder/skeleton box over the feed. Seed
  // the very first render from whatever we already have in memory for this
  // tab (instant on a tab switch within the session) so there is a real post
  // — poster included — on screen from frame one instead of an empty list
  // that would otherwise need a loading state to cover. A cold app start has
  // nothing in memory yet; `hydrateFeedPostsCache` below fills it in from
  // AsyncStorage a beat later, still well before any skeleton would ever be
  // justified, and with no placeholder shapes in between either way.
  const [guestMutedPhrases, setGuestMutedPhrases] = useState<string[] | null>(null);
  const [sellerFeedPosts, setSellerFeedPosts] = useState<SpotlightItem[]>(() => (
    creatorSource && creatorId ? [] : getCachedFeedPosts<SpotlightItem>('for-you') ?? []
  ));
  const [feedLoading, setFeedLoading] = useState(() => (
    creatorSource && creatorId ? true : (getCachedFeedPosts<SpotlightItem>('for-you') ?? []).length === 0
  ));
  const [feedRefreshing, setFeedRefreshing] = useState(false);
  const [feedLoadingMore, setFeedLoadingMore] = useState(false);
  const [feedHasMore, setFeedHasMore] = useState(true);
  const [feedError, setFeedError] = useState(false);
  const [creatorStartIndex, setCreatorStartIndex] = useState(0);
  // Discover tap-through: the tapped post, held apart from the paged feed so
  // refreshes and pages never drop it from the top. Nothing renders until it
  // resolves, so the feed opens on it rather than on cached posts.
  const [anchorPost, setAnchorPost] = useState<SpotlightItem | null>(null);
  const [anchorPending, setAnchorPending] = useState(!!anchorPostId);
  useEffect(() => {
    if (!anchorPostId) return;
    let cancelled = false;
    loadDiscoverAnchorPost(anchorPostId)
      .then((post) => { if (!cancelled) setAnchorPost(post ? mapSellerPost(post) : null); })
      .catch(() => {})
      .finally(() => { if (!cancelled) setAnchorPending(false); });
    return () => { cancelled = true; };
  }, [anchorPostId]);
  const creatorOffsetRef = useRef(0);
  // Discover player: true once its parked grid is used up and paging has
  // moved on to the regular Threads For You feed.
  const discoverQueueDoneRef = useRef(false);
  const viewedPostIdsRef = useRef(new Set<string>());
  /** The post on screen now — a background refresh never pulls it out. */
  const activePostIdRef = useRef<string | null>(null);
  /** For You / Following each keep their list, cursor and position (#149). */
  const tabSnapshotsRef = useRef<Partial<Record<'following' | 'for-you', {
    posts: SpotlightItem[]; cursor: ReturnType<typeof createThreadFeedCursor>; hasMore: boolean; index: number;
  }>>>({});
  const restoringTabRef = useRef<'following' | 'for-you' | null>(null);
  const pendingRestoreIndexRef = useRef<number | null>(null);
  const api = useApi();
  const feedCursorRef = useRef(createThreadFeedCursor());
  const feedGenerationRef = useRef(0);
  const feedLoadKeyRef = useRef<string | null>(null);
  const feedLoadingMoreRef = useRef(false);
  const feedHasMoreRef = useRef(true);
  const repostPendingRef = useRef(new Set<string>());
  const openLive = useOpenLive();
  // Shared with the Discover pager's cart badge (hooks/useCartBadgeBump.ts).
  const { scale: cartPulse, bump: bumpCart } = useCartBadgeBump(reduceMotion);
  const cartTargetRef = useRef<View>(null);
  const feedListRef = useRef<FlatList<FeedItem>>(null);
  // Re-tapping the Home tab jumps back to the first post (iOS / Instagram).
  // Only the re-tap — returning to the tab or closing comments keeps your
  // place (see the SCROLL-RESET EXCEPTION note on the list below).
  useScrollToTop(feedListRef);

  useEffect(() => {
    let active = true;
    void AccessibilityInfo.isReduceMotionEnabled().then(enabled => {
      if (active) setReduceMotion(enabled);
    });
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', setReduceMotion);
    return () => {
      active = false;
      subscription.remove();
    };
  }, []);

  // Fade only on a real Threads/Following switch — never on mount, so the
  // Home tab doesn't dim-and-fade-in its first post every time it mounts.
  const fadedFeedTabRef = useRef(feedTab);
  useEffect(() => {
    if (fadedFeedTabRef.current === feedTab) return;
    fadedFeedTabRef.current = feedTab;
    if (reduceMotion) return;
    feedContentOpacity.setValue(0.3);
    Animated.timing(feedContentOpacity, { toValue: 1, duration: 150, useNativeDriver: true }).start();
    // Only the tab switch itself should trigger this fade, not every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [feedTab]);

  // First-time gesture coach — buyer home only, shown once per account (and
  // once more per FEED_GESTURES_TIP_VERSION bump). Server is the source of
  // truth so it stays seen across reinstalls/devices; `api` falls back to
  // the local cache when there's no real backend user (e.g. preview/dev).
  //
  // It waits for auth to settle (so a null → real userId switch can't show
  // it twice), shows at most once per app session, and is marked seen the
  // moment it appears: swiping it away, switching tabs or killing the app
  // all count as having seen it.
  const gestureGuideShownRef = useRef(false);
  useEffect(() => {
    // The buyer web preview renders without waiting for Clerk; it has no real
    // account, so its device-local record (localStorage) is the one that counts.
    const authSettled = authLoaded || isBuyerDevPreview();
    if (!isBuyerSurface || !authSettled || gestureGuideShownRef.current) return;
    let active = true;
    void hasSeenFeedGestureGuide(userId, api).then(seen => {
      if (!active || seen || gestureGuideShownRef.current) return;
      gestureGuideShownRef.current = true;
      setShowGestureGuide(true);
      void markFeedGestureGuideSeen(userId, api);
    });
    return () => { active = false; };
  }, [isBuyerSurface, authLoaded, userId, api]);

  const dismissGestureGuide = useCallback(() => {
    setShowGestureGuide(false);
  }, []);

  // Load published seller posts and subscribe to real-time changes
  const loadFeed = useCallback(async (initial = false) => {
    if (creatorSource && creatorId) {
      // Discover player: only the first open loads — a social refresh must
      // neither reshuffle the buyer's place nor supersede that first load.
      if (creatorSource === 'discover' && !initial) return;
      // Creator/product player: that creator's videos only, opened at the tapped one.
      const generation = feedGenerationRef.current + 1;
      feedGenerationRef.current = generation;
      if (initial) setFeedLoading(true);
      else setFeedRefreshing(true);
      setFeedError(false);
      try {
        if (creatorSource === 'discover') {
          // Tapped post first (queue order), so the start index is always 0.
          const result = await loadDiscoverPlayerPage(creatorId, 0, DISCOVER_PLAYER_PAGE_SIZE);
          if (feedGenerationRef.current !== generation) return;
          const playablePosts = result.posts.map(mapSellerPost).filter((p): p is SpotlightItem => p !== null);
          if (playablePosts.length === 0) throw new Error('Post unavailable');
          setSellerFeedPosts(playablePosts);
          creatorOffsetRef.current = result.nextOffset;
          discoverQueueDoneRef.current = !result.hasMore;
          feedHasMoreRef.current = true;
          setFeedHasMore(true);
          setCreatorStartIndex(0);
          setActiveIndex(0);
          return;
        }
        const result = creatorExactPost && creatorSource === 'creator' && creatorStartPostId
          ? await loadExactCreatorVideoReplay(creatorId, creatorStartPostId)
          : await loadVideoFeedThrough(creatorSource, creatorId, initial ? creatorStartPostId : null);
        if (feedGenerationRef.current !== generation) return;
        const playablePosts = result.posts.map(mapSellerPost).filter((p): p is SpotlightItem => p !== null);
        if (creatorExactPost && playablePosts[0]?.id !== creatorStartPostId) throw new Error('Video unavailable');
        setSellerFeedPosts(playablePosts);
        creatorOffsetRef.current = result.nextOffset;
        feedHasMoreRef.current = result.hasMore;
        setFeedHasMore(result.hasMore);
        if (initial) {
          setCreatorStartIndex(result.startIndex);
          setActiveIndex(result.startIndex);
        }
      } catch {
        if (feedGenerationRef.current !== generation) return;
        if (initial) { setSellerFeedPosts([]); setFeedError(true); }
      } finally {
        if (feedGenerationRef.current === generation) {
          if (initial) setFeedLoading(false);
          else setFeedRefreshing(false);
        }
      }
      return;
    }
    const loadKey = feedTab;
    if (isGuestFollowing(feedTab, userId)) {
      // Not keyed into feedLoadKeyRef, so signing in reloads the real Following.
      feedGenerationRef.current += 1;
      feedLoadKeyRef.current = null;
      feedHasMoreRef.current = false;
      setFeedHasMore(false);
      setSellerFeedPosts([]);
      setFeedError(false);
      setFeedLoading(false);
      setFeedRefreshing(false);
      setFeedLoadingMore(false);
      return;
    }
    // Switching back to a tab already loaded this session: its own list,
    // cursor and position were restored by switchFeedTab — no refetch (#149).
    if (initial && restoringTabRef.current === loadKey) {
      restoringTabRef.current = null;
      return;
    }
    if (feedLoadKeyRef.current === loadKey) return;
    feedLoadKeyRef.current = loadKey;
    const generation = feedGenerationRef.current + 1;
    feedGenerationRef.current = generation;
    const initialCursor = createThreadFeedCursor();
    feedCursorRef.current = initialCursor;
    feedHasMoreRef.current = true;
    setFeedHasMore(true);
    setFeedLoadingMore(false);
    setFeedError(false);
    if (initial) {
      setFeedLoading(true);
      // No skeleton ever covers this — instead, show whatever we last saw
      // for this tab (in memory instantly, or from AsyncStorage a beat
      // later on a cold start) while the real page loads underneath it.
      const cachedNow = getCachedFeedPosts<SpotlightItem>(loadKey);
      if (cachedNow) {
        setSellerFeedPosts(cachedNow);
      } else {
        void hydrateFeedPostsCache<SpotlightItem>(loadKey).then(cached => {
          if (cached && feedLoadKeyRef.current === loadKey) setSellerFeedPosts(cached);
        });
      }
    } else setFeedRefreshing(true);
    try {
      // Threads, buyer: new posts from followed brands lead the first page.
      const page = feedTab === 'for-you' && isBuyerSurface
        ? await getThreadsFirstPage(initialCursor, THREAD_PAGE_SIZE)
        : await getThreadPostsPage(initialCursor, THREAD_PAGE_SIZE, feedTab);
      if (feedGenerationRef.current !== generation) return;
      const rows = page.posts;
      await loadFinishedVideos();
      if (feedGenerationRef.current !== generation) return;
      // Videos already watched to the end go after the unseen ones — never
      // hidden, so a small catalogue never empties out.
      const mapped = unseenFirst(
        (Array.isArray(rows) ? rows : [])
          .map(mapSellerPost)
          .filter((p): p is SpotlightItem => p !== null),
        finishedVideoIds(),
      );
      setSellerFeedPosts(mapped);
      setCachedFeedPosts(loadKey, mapped);
      feedCursorRef.current = page.cursor;
      feedHasMoreRef.current = page.hasMore;
      setFeedHasMore(page.hasMore);
    } catch {
      if (feedGenerationRef.current !== generation) return;
      // Keep the current feed visible when a pull-to-refresh or social
      // notification fails; only the first load needs an empty state, and
      // only when there was no cached page to paint (offline cold start
      // keeps showing the last feed instead of going blank).
      if (initial && !getCachedFeedPosts<SpotlightItem>(loadKey)) setSellerFeedPosts([]);
    } finally {
      if (feedLoadKeyRef.current === loadKey) feedLoadKeyRef.current = null;
      if (feedGenerationRef.current === generation) {
        if (initial) setFeedLoading(false);
        else setFeedRefreshing(false);
      }
    }
  }, [feedTab, creatorSource, creatorId, creatorStartPostId, creatorExactPost, isBuyerSurface, userId]);

  const loadMoreFeed = useCallback(async () => {
    if (feedLoadingMoreRef.current || !feedHasMoreRef.current || feedLoading || feedRefreshing) return;
    if (!(creatorSource && creatorId) && isGuestFollowing(feedTab, userId)) return;
    feedLoadingMoreRef.current = true;
    setFeedLoadingMore(true);
    const generation = feedGenerationRef.current;
    const cursor = feedCursorRef.current;
    try {
      const page = creatorSource === 'discover' && creatorId && !discoverQueueDoneRef.current
        ? await loadDiscoverPlayerPage(creatorId, creatorOffsetRef.current, DISCOVER_PLAYER_PAGE_SIZE).then((result) => {
            creatorOffsetRef.current = result.nextOffset;
            discoverQueueDoneRef.current = !result.hasMore;
            // Past the Discover grid the player keeps going into Threads For You.
            return { posts: result.posts, cursor, hasMore: true };
          })
        : creatorSource === 'discover'
        ? await getThreadPostsPage(cursor, THREAD_PAGE_SIZE, 'for-you')
        : creatorSource && creatorId
        ? await getVideoFeedPage(creatorSource, creatorId, creatorOffsetRef.current).then((result) => {
            creatorOffsetRef.current = result.nextOffset;
            return { posts: result.posts, cursor, hasMore: result.hasMore };
          })
        : await getThreadPostsPage(cursor, THREAD_PAGE_SIZE, feedTab);
      if (feedGenerationRef.current !== generation) return;
      const rows = page.posts;
      const mappedPage = (Array.isArray(rows) ? rows : [])
        .map(mapSellerPost)
        .filter((p): p is SpotlightItem => p !== null);
      // A creator's own player keeps their order; the feeds put videos
      // already watched to the end after the unseen ones (never hidden).
      const mapped = creatorSource && creatorId ? mappedPage : unseenFirst(mappedPage, finishedVideoIds());

      setSellerFeedPosts(prev => {
        const existingIds = new Set(prev.map(item => item.id));
        const additions = mapped.filter(item => {
          if (existingIds.has(item.id)) return false;
          existingIds.add(item.id);
          return true;
        });
        return [...prev, ...additions];
      });
      feedCursorRef.current = page.cursor;
      feedHasMoreRef.current = page.hasMore;
      setFeedHasMore(page.hasMore);
    } catch {
      // Keep the current feed and cursor so a later scroll can retry the page.
    } finally {
      feedLoadingMoreRef.current = false;
      if (feedGenerationRef.current === generation) setFeedLoadingMore(false);
    }
  }, [feedLoading, feedRefreshing, feedTab, creatorSource, creatorId]);

  const switchFeedTab = useCallback((next: 'following' | 'for-you') => {
    if (next === feedTab) return;
    tabSnapshotsRef.current[feedTab] = {
      posts: sellerFeedPosts,
      cursor: feedCursorRef.current,
      hasMore: feedHasMoreRef.current,
      index: activeIndex,
    };
    const snapshot = tabSnapshotsRef.current[next];
    if (snapshot) {
      // Reuse the tab's own list when it had one; otherwise it loads as
      // usual and the position is applied once enough rows are back.
      if (snapshot.posts.length > 0) {
        restoringTabRef.current = next;
        // A fetch for the tab being left must not land on this one.
        feedGenerationRef.current += 1;
        feedLoadKeyRef.current = null;
        setSellerFeedPosts(snapshot.posts);
        feedCursorRef.current = snapshot.cursor;
        feedHasMoreRef.current = snapshot.hasMore;
        setFeedHasMore(snapshot.hasMore);
        setFeedLoading(false);
      } else {
        restoringTabRef.current = null;
      }
      setActiveIndex(snapshot.index);
      pendingRestoreIndexRef.current = snapshot.index;
    } else {
      restoringTabRef.current = null;
      pendingRestoreIndexRef.current = 0;
      setActiveIndex(0);
    }
    setFeedTab(next);
  }, [feedTab, sellerFeedPosts, activeIndex]);

  useEffect(() => {
    void loadFeed(true);
    // A DM changing (new message / read receipt) is no reason to reload the feed.
    const unsub = subscribeSocial((reason) => { if (reason !== 'messaging') void loadFeed(); });
    return unsub;
  }, [loadFeed]);

  // Following someone (from a profile, search, Activity…) puts their posts in
  // Following right away: when the viewer comes back to the Following tab
  // after the follow graph changed, refresh it in place. For You picks the
  // change up on its next load (the server dropped its cached ranking).
  const followGraphSeenRef = useRef(getFollowGraphVersion());
  const feedScreenFocused = useIsFocused();
  useEffect(() => {
    if (!feedScreenFocused) return;
    const version = getFollowGraphVersion();
    if (version === followGraphSeenRef.current) return;
    followGraphSeenRef.current = version;
    if (feedTab === 'following' && !creatorSource) void loadFeed();
  }, [feedScreenFocused, feedTab, creatorSource, loadFeed]);

  // Last cart count this screen knows about — lets a refocus tell "the buyer
  // added something elsewhere" (product page Add to bag, Saved → Add to
  // cart, …) apart from a plain reload.
  const knownCartCountRef = useRef<number | null>(null);
  useEffect(() => {
    let active = true;
    setCartCount(0);
    knownCartCountRef.current = null;
    void getCart()
      .then(cart => {
        if (!active) return;
        const count = cart.items.reduce((total, item) => total + item.quantity, 0);
        knownCartCountRef.current = count;
        setCartCount(count);
      })
      .catch(() => {});
    return () => { active = false; };
  }, [userId]);

  // The feed stays mounted under pushed screens, so without this the badge
  // kept its old count after adding from a product page. On return, pick up
  // the real count and bump only if it went up (an add happened) — never on
  // first load, a plain refocus, or a removal.
  const screenFocused = useIsFocused();
  useEffect(() => {
    if (userId) {
      setGuestMutedPhrases([]);
      return;
    }
    if (!screenFocused) return;
    let active = true;
    // Read again on return from settings. The first read hides the feed
    // until it resolves (never reveal a muted caption); a re-read on refocus
    // keeps the last-known list instead of blanking the whole feed and
    // losing the scroll position every time Home is switched back to.
    void readGuestMutedWords().then(
      (words) => { if (active) setGuestMutedPhrases(words.map((word) => word.phrase)); },
      () => { if (active) setGuestMutedPhrases((prev) => prev); },
    );
    return () => { active = false; };
  }, [userId, screenFocused]);
  const wasScreenFocusedRef = useRef(screenFocused);
  useEffect(() => {
    const refocused = screenFocused && !wasScreenFocusedRef.current;
    wasScreenFocusedRef.current = screenFocused;
    if (!refocused) return undefined;
    let active = true;
    void getCart()
      .then(cart => {
        if (!active) return;
        const count = cart.items.reduce((total, item) => total + item.quantity, 0);
        const known = knownCartCountRef.current;
        knownCartCountRef.current = count;
        setCartCount(count);
        if (known != null && count > known) bumpCart();
      })
      .catch(() => {});
    return () => { active = false; };
  }, [screenFocused, bumpCart]);

  const handleCartUpdated = useCallback((newCount: number) => {
    knownCartCountRef.current = newCount;
    setCartCount(newCount);
    bumpCart();
  }, [bumpCart]);

  const handleRefresh = useCallback(() => {
    if (feedRefreshing) return;
    void loadFeed();
  }, [feedRefreshing, loadFeed]);
  const { refreshControl: threadRefresh, indicator: threadRefreshIndicator } = useThreadRefresh(feedRefreshing, handleRefresh);

  // "New posts" pill (lib/feed/newPostsPill.ts): scrolled into Threads /
  // Following, a quiet check of the feed's top posts; fresh ones float a pill
  // under the header instead of swapping the list under the viewer.
  const currentPostIds = useMemo(() => sellerFeedPosts.map(post => post.id), [sellerFeedPosts]);
  const fetchTopPostIds = useCallback(async () => {
    const page = await getThreadPostsPage(createThreadFeedCursor(), NEW_POSTS_CHECK_LIMIT, feedTab);
    return (Array.isArray(page.posts) ? page.posts : [])
      .map(mapSellerPost)
      .filter((p): p is SpotlightItem => p !== null)
      .map(p => p.id);
  }, [feedTab]);
  const newPosts = useNewPostsCheck({
    focused: screenFocused && !isCreatorFeed,
    activeIndex,
    loading: feedLoading || feedRefreshing,
    currentIds: currentPostIds,
    fetchTopIds: fetchTopPostIds,
  });
  const jumpToTopAndRefresh = useCallback(() => {
    newPosts.dismiss();
    haptic('refresh');
    feedListRef.current?.scrollToOffset({ offset: 0, animated: true });
    handleRefresh();
  }, [newPosts.dismiss, handleRefresh]);
  // Re-tapping the Home tab (already on it): useScrollToTop above takes the
  // list back to the first post; this also refreshes it (Instagram / X).
  const navigation = useNavigation();
  useEffect(() => {
    if (isCreatorFeed) return undefined;
    const nav = navigation as unknown as { addListener?: (type: string, cb: () => void) => () => void; isFocused?: () => boolean };
    if (!nav.addListener) return undefined;
    return nav.addListener('tabPress', () => {
      if (!nav.isFocused?.()) return;
      newPosts.dismiss();
      handleRefresh();
    });
  }, [navigation, isCreatorFeed, newPosts.dismiss, handleRefresh]);


  // "Just dropped from brands you follow" — real drops only: fetch the
  // buyer's follow graph and the platform's currently-live drops, then
  // intersect them client-side (no server change needed). Never shown if
  // empty — this is a rail, not a placeholder.
  const [justDroppedDrops, setJustDroppedDrops] = useState<FollowedDrop[]>([]);
  useEffect(() => {
    if (!isBuyerSurface) return;
    let active = true;
    Promise.all([
      api.social.following().catch(() => []),
      api.publicDrops.list('live').catch(() => []),
    ]).then(([followingRows, liveDrops]) => {
      if (!active) return;
      setJustDroppedDrops(computeJustDroppedDrops(
        Array.isArray(followingRows) ? followingRows : [],
        Array.isArray(liveDrops) ? liveDrops : [],
      ));
    }).catch(() => { if (active) setJustDroppedDrops([]); });
    return () => { active = false; };
  }, [api, isBuyerSurface]);

  // End-of-feed brands to follow (V12) — the buyer's real recommendations;
  // an empty or failed response leaves the end page out entirely.
  const [feedEndBrands, setFeedEndBrands] = useState<RecommendedBrand[]>([]);
  useEffect(() => {
    if (!isBuyerSurface || isCreatorFeed || !userId) { setFeedEndBrands([]); return; }
    let active = true;
    api.buyer.recommendedBrands(12)
      .then((res) => { if (active) setFeedEndBrands(Array.isArray(res?.brands) ? res.brands : []); })
      .catch(() => { if (active) setFeedEndBrands([]); });
    return () => { active = false; };
  }, [api, isBuyerSurface, isCreatorFeed, userId]);

  // Add engagement entries for newly loaded seller posts
  useEffect(() => {
    if (sellerFeedPosts.length === 0) return;
    setEngagements(prev => {
      const next = { ...prev };
      sellerFeedPosts.forEach(item => {
        if (!next[item.id]) {
          next[item.id] = initialEngagement(item);
        } else if (!(['like', 'save', 'repost'] as const).some(kind => postActionPending(userId ?? '', feedPostId(item.id), kind))) {
          next[item.id] = {
            ...next[item.id],
            liked: item.likedByMe === true,
            likes: item.likes,
            saved: item.savedByMe === true,
            saves: item.saves,
            reposted: item.repostedByMe === true,
            reposts: item.reposts,
          };
        }
      });
      return next;
    });
  }, [sellerFeedPosts]);

  // Demo preview (`&demo=1`) prepends ten clearly labeled fashion previews.
  // Production and seller feeds remain real published seller posts only.
  // Live streams are woven in at roughly 1 per 10 regular posts (occasional, not dominant).
  const allItems = useMemo(() => {
    if (!userId && guestMutedPhrases === null) return [];
    if (anchorPending) return [];
    const previewPosts = __DEV__ && isPreviewDemoMode() && !isCreatorFeed && (buyerMode || showFashionPreview) && feedTab === 'for-you'
      ? withPreviewOfficialPosts(FASHION_PREVIEW_POSTS)
      : [];
    const anchor = anchorPost && feedTab === 'for-you' ? [anchorPost] : [];
    const rest = anchor.length ? [...previewPosts, ...sellerFeedPosts].filter((post) => post.id !== anchor[0].id) : [...previewPosts, ...sellerFeedPosts];
    const regular: (SpotlightItem | LiveStreamFeedItem | JustDroppedRailItem)[] = [...anchor, ...rest]
      .filter((post) => userId || !matchesGuestMutedWords(
        [post.caption, ...(post.hashtags ?? [])].join(' '), guestMutedPhrases ?? [],
      ));
    // A creator/product-scoped player shows only those videos — no live
    // streams or rails woven in.
    if (isCreatorFeed || feedTab === 'following') return regular;
    // Weave the "Just dropped" rail in once, early (index 2) — a real,
    // non-video page in the same vertical pager the live-stream cards use.
    if (isBuyerSurface && justDroppedDrops.length > 0) {
      regular.splice(Math.min(2, regular.length), 0, { _isJustDropped: true, id: 'just-dropped-rail', drops: justDroppedDrops });
    }
    // Live streams no longer weave into the feed itself — the header's LIVE
    // glyph opens the dedicated full-screen /live-feed experience instead,
    // so a live card never has to fit inside the feed's own search bar/tabs/
    // tab bar chrome.
    return regular;
  }, [sellerFeedPosts, buyerMode, feedTab, showFashionPreview, isBuyerSurface, justDroppedDrops, isCreatorFeed, userId, guestMutedPhrases, previewFeedEnabled, anchorPost, anchorPending]);

  // Every on-screen post's real engagement snapshot (server-backed likes/
  // saves/reposts/liked-by-me/saved-by-me), keyed by id. `engagements` state
  // is only populated lazily as posts are interacted with; before that, any
  // fallback MUST read from here (not a zeroed DEFAULT_ENGAGEMENT) or a first
  // tap on like/save/repost would optimistically count up from 0 and wipe
  // out the real count that was already showing.
  const itemsById = useMemo(() => {
    const map = new Map<string, SpotlightItem>();
    for (const item of allItems) {
      if (!isLiveStreamItem(item) && !isJustDroppedItem(item)) map.set(item.id, item);
    }
    return map;
  }, [allItems]);

  const engagementFor = useCallback((id: string): EngagementState => {
    const item = itemsById.get(id);
    return item ? initialEngagement(item) : DEFAULT_ENGAGEMENT;
  }, [itemsById]);

  // Offline-safe retry: the optimistic engagement state above already
  // updates instantly on every tap; this replays the actual persistence
  // call once connectivity returns, for whichever like/save/repost/follow
  // couldn't reach the server the first time. Re-registered whenever `api`
  // changes identity so the executor always calls through the live client.
  useEffect(() => {
    setEngagementRetryExecutor(async (action) => {
      switch (action.kind) {
        case 'like':
          await api.posts.interact(action.targetId, { type: 'like', value: action.payload?.value as string | undefined });
          break;
        case 'repost':
          await api.posts.interact(action.targetId, { type: 'repost', value: action.payload?.value as string | undefined });
          break;
        case 'save':
          if (action.payload?.value === 'remove') {
            await api.buyer.saved.remove(action.targetId);
          } else {
            const item = itemsById.get(action.targetId);
            const title = item?.caption?.trim() || `${item?.creator ?? 'Post'}'s post`;
            await api.buyer.saved.save({ type: 'post', targetId: action.targetId, title, subtitle: item?.creator, accentColor: item?.accentColor });
          }
          break;
        case 'follow':
          await setSellerFollowing(action.targetId, action.payload?.value !== 'unfollow');
          break;
        case 'not_interested':
          await api.posts.interact(action.targetId, {
            type: 'not_interested',
            value: typeof action.payload?.value === 'string' ? action.payload.value : undefined,
          });
          break;
      }
    });
    return () => setEngagementRetryExecutor(null);
  }, [api, itemsById]);
  useEffect(() => startEngagementRetryQueuePump(), []);

  // filteredContentItems: regular spotlight/live items after search filter
  const filteredContentItems = searchQuery.trim()
    ? allItems.filter(item => {
        if (isJustDroppedItem(item)) return false;
        const q = searchQuery.toLowerCase();
        if (isLiveStreamItem(item)) {
          return (item.brandName ?? item.sellerName).toLowerCase().includes(q) ||
            item.title.toLowerCase().includes(q);
        }
        return item.creator.toLowerCase().includes(q) ||
          item.handle.toLowerCase().includes(q) ||
          item.productName.toLowerCase().includes(q);
      })
    : allItems;

  // Sponsored ads (buyer Following / Threads only): 1 per 6 organic items, never first.
  const feedAds = useFeedAds({
    surface: feedTab === 'following' ? 'following' : 'for_you',
    organic: filteredContentItems,
    enabled: isBuyerSurface && !isCreatorFeed && !searchQuery.trim(),
    resetKey: feedTab,
  });

  // displayItems: sentinel at index 0 only when buyerMode=true.
  // Seller mode: if (!buyerMode) — sentinel never enters the array.
  // getItemLayout stays uniform using the measured tab-scene height for all items.
  //
  // Once there's no more real content to paginate in (the fixed preview set,
  // or a real account that's genuinely reached the end of their feed), the
  // same items are appended again under unique keys instead of ending —
  // there is no "You're all caught up" card any more; scrolling past the
  // last video should feel seamless and never-ending, the way the real app
  // does, not stop dead or show an end card. Not applied while a search
  // filter is active (a filtered result set has a real, meaningful end) or
  // to the single-creator/product player (a deliberate end there is fine).
  const canLoopFeed = !searchQuery.trim() && !feedHasMore && filteredContentItems.length > 1 && !isCreatorFeed;
  // End of the real For You content (V12): the brands-to-follow page goes
  // right after the last real post, once — the loop (above) then carries on
  // after it as before.
  const showFeedEnd = feedTab === 'for-you' && !searchQuery.trim() && !feedHasMore && !isCreatorFeed
    && filteredContentItems.length > 0 && feedEndBrands.length > 0;
  const displayItems: FeedItem[] = useMemo(() => {
    const base = feedAds.items as FeedItem[];
    // Keep every real post in repeat pages, unseen first. Sponsored slots
    // remain first-pass only rather than being duplicated on every loop.
    const repeatBase = canLoopFeed ? unseenFirst(base.filter(item => !isSponsoredFeedItem(item)), finishedVideoIds()) as FeedItem[] : base;
    const endPage: FeedItem[] = showFeedEnd ? [{_isFeedEnd: true, id: "feed-end-recommendations", brands: feedEndBrands}] : [];
    const content = canLoopFeed
      ? Array.from({ length: FEED_LOOP_REPEAT }, (_, cycle) => (
          cycle === 0 ? [...base, ...endPage] : repeatBase.map(item => ({ ...item, id: `${item.id}__loop${cycle}` }))
        )).flat()
      : [...base, ...endPage];
    if (!buyerMode) return content;
    return [DEMAND_PAGE_SENTINEL, ...content];
  }, [buyerMode, feedAds.items, canLoopFeed, showFeedEnd, feedEndBrands]);
  useScreenInteractive('feed', !feedLoading || displayItems.length > 0);

  // buyerOffset: used to compute correct isActive for video playback when the
  // demand sentinel sits at index 0.
  const buyerOffset = buyerMode ? 1 : 0;
  activePostIdRef.current = (displayItems[activeIndex] as { id?: string } | undefined)?.id ?? null;
  // Land the list on the restored tab's own video once its rows are back.
  useEffect(() => {
    const index = pendingRestoreIndexRef.current;
    if (index == null || displayItems.length <= index || pageHeight <= 0) return;
    pendingRestoreIndexRef.current = null;
    feedListRef.current?.scrollToOffset({ offset: index * pageHeight, animated: false });
  }, [feedTab, displayItems.length, pageHeight]);

  // First-poster overlay: see the plain <Image> rendered directly in this
  // component's return below, outside the FlatList entirely. It needs
  // whatever poster the real first *content* item (i.e. `displayItems`
  // skipping the buyer demand-page sentinel, which has no poster of its
  // own) resolves to — not always the bundled fashion preview: a real
  // signed-in feed with actual seller posts has that seller's own post at
  // this index once `sellerFeedPosts` has loaded. Falls back to the bundled
  // preview poster (today's only real first-paint case in dev) when the
  // resolved item has no poster of its own to show yet.
  const firstContentItem = displayItems[buyerOffset] as SpotlightItem | LiveStreamFeedItem | JustDroppedRailItem | undefined;
  const overlayPosterSource: ImageSourcePropType | null = useMemo(() => {
    if (firstContentItem && !isLiveStreamItem(firstContentItem) && !isJustDroppedItem(firstContentItem)) {
      const spotlight = firstContentItem as SpotlightItem;
      const fromItem = spotlight.videoPosterSource
        ?? (spotlight.videoPosterUri ? { uri: spotlight.videoPosterUri } : undefined)
        ?? (spotlight.contentType !== 'video' && spotlight.mediaUris?.[0] ? { uri: spotlight.mediaUris[0] } : undefined);
      if (fromItem) return fromItem;
    }
    // Nothing resolved yet (a real account's first load, no cache, data
    // still in flight) — only fall back to the bundled fashion-preview
    // poster under the exact same condition `allItems` above includes those
    // preview posts. Outside of that (a real production feed with no
    // preview content), showing that bundled poster would be actively
    // wrong, so render nothing and let the full-bleed `ThreadPageSkeleton` cover
    // this brief window instead.
    const previewEligible = __DEV__ && isPreviewDemoMode() && !isCreatorFeed && (buyerMode || showFashionPreview) && feedTab === 'for-you';
    if (!previewEligible) return null;
    return FASHION_PREVIEW_POSTER_SOURCES[0] ?? (FASHION_PREVIEW_POSTER_URIS[0] ? { uri: FASHION_PREVIEW_POSTER_URIS[0] } : null);
  }, [firstContentItem, isCreatorFeed, buyerMode, showFashionPreview, feedTab, previewFeedEnabled]);

  // First-paint overlay lifecycle: visible the instant this screen mounts
  // (no dependency on the FlatList mounting, cell measurement, or the video
  // player — see the plain <Image> in the return below), removed once the
  // real first cell reports it has actually painted a frame
  // (`onFirstFramePainted`, threaded through SpotlightPage/VideoVisual/
  // PhotoCarousel above). `overlayFading` drives a short crossfade rather than
  // an instant pop so the handoff to the real content is never a visible
  // flash either way.
  const [overlayDismissed, setOverlayDismissed] = useState(false);
  const overlayOpacity = useRef(new Animated.Value(1)).current;
  const handleOverlayPosterLoaded = useCallback(() => {
    // The measurable target the owner traces against — see PERF_NOTES.md /
    // the PR description for how this is read back (performance.getEntries
    // ByType('mark') / devtools) and compared against the .jpg's own
    // request-finish timing.
    perfMark('bt-first-poster-painted');
  }, []);
  const handleFirstCellPainted = useCallback(() => {
    Animated.timing(overlayOpacity, {
      toValue: 0,
      duration: 120,
      useNativeDriver: true,
    }).start(() => setOverlayDismissed(true));
  }, [overlayOpacity]);

  // Avatar / name tap: open the creator's profile — or, inside that creator's
  // own video player, go back to the profile it was opened from.
  const handleOpenCreator = useCallback((item: SpotlightItem) => {
    if (!item.sellerId) return;
    if (creatorSource === 'creator' && creatorId && item.sellerId === creatorId && router.canGoBack()) {
      goBackOr(router);
      return;
    }
    // A creator wearing the LIVE ring opens straight into their stream.
    const liveStreamId = getLiveDirectory().streamFor(item.sellerId);
    if (liveStreamId) {
      openLive({ streamId: liveStreamId, hostId: item.sellerId });
      return;
    }
    router.push(profileHref({
      userId: item.sellerId,
      accountType: item.authorAccountType ?? 'seller',
      name: item.creator,
      handle: item.handle,
      initials: item.initials,
    }) as never);
  }, [creatorSource, creatorId, router, openLive]);

  // New-user seeding: tell the server which Threads were actually on screen
  // (no-op unless the server put this viewer in the seeding window).
  useEffect(() => {
    if (!userId || feedTab !== 'for-you' || isCreatorFeed) return;
    const item = displayItems[activeIndex];
    if (!item || isDemandPageItem(item) || !('contentType' in item)) return;
    noteThreadOnScreen(item.id, (item as SpotlightItem).official === true);
  }, [activeIndex, displayItems, feedTab, isCreatorFeed, userId]);

  // Record one view per post per session when it becomes the active page —
  // the view counts profile video tiles show.
  useEffect(() => {
    if (!userId) return;
    const item = displayItems[activeIndex];
    if (!item || isDemandPageItem(item) || (item as LiveStreamFeedItem)._isLive) return;
    const id = feedPostId(item.id);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return;
    if (viewedPostIdsRef.current.has(id)) return;
    viewedPostIdsRef.current.add(id);
    api.posts.interact(id, { type: 'view' }).catch(() => {});
  }, [activeIndex, api, displayItems, userId]);

  // Sponsored posts bill on the server once they are actually on screen.
  const confirmedSponsoredRef = useRef(new Set<string>());
  useEffect(() => {
    if (!userId) return;
    const item = displayItems[activeIndex];
    const boostId = item && 'sponsored' in item && item.sponsored ? item.sponsoredBoostId : undefined;
    if (!boostId || confirmedSponsoredRef.current.has(boostId)) return;
    confirmedSponsoredRef.current.add(boostId);
    void confirmSponsoredImpression(boostId);
  }, [activeIndex, displayItems, userId]);

  const handleVideoWatched = useCallback((id: string) => {
    if (!userId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return;
    void api.posts.recordWatchedVideo(id).catch(() => {});
  }, [api, userId]);

  function update(id: string, patch: Partial<EngagementState> | ((e: EngagementState) => Partial<EngagementState>)) {
    setEngagements(prev => {
      const cur = prev[id] ?? engagementFor(id);
      const delta = typeof patch === 'function' ? patch(cur) : patch;
      return { ...prev, [id]: { ...cur, ...delta } };
    });
  }

  const handleLike = useCallback(async (id: string): Promise<void> => {
    if (!requireSignIn() || !userId || postActionPending(userId, feedPostId(id), 'like')) return;
    if (!isUUIDId(feedPostId(id))) { showToast('Preview posts cannot be updated.', 'info'); return; }
    const snapshot = engagementsRef.current[id] ?? engagementFor(id);
    const willLike = !snapshot.liked;
    if (willLike) haptic('like');
    // Optimistic update
    update(id, e => ({ liked: willLike, likes: willLike ? e.likes + 1 : Math.max(0, e.likes - 1) }));
    // Real post interaction — rollback on failure
    const postId = feedPostId(id);
    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(postId);
    if (isUUID) {
      try {
        const patch = await persistPostAction({ api, account: userId, postId, kind: 'like', enabled: willLike, count: snapshot.likes });
        if (actionAccountRef.current === userId) update(id, patch);
      } catch {
        if (actionAccountRef.current === userId) {
          update(id, () => ({ liked: snapshot.liked, likes: snapshot.likes }));
          showToast('Could not update like. Try again.', 'error');
        }
      }
    }
  }, [api, userId, engagementFor, showToast, requireSignIn]);

  const handleDoubleTapLike = useCallback((id: string) => {
    if (!(engagementsRef.current[id] ?? engagementFor(id)).liked) void handleLike(id);
  }, [engagementFor, handleLike]);

  const handleSave = useCallback(async (id: string): Promise<void> => {
    if (!requireSignIn() || !userId || postActionPending(userId, feedPostId(id), 'save')) return;
    if (!isUUIDId(feedPostId(id))) { showToast('Preview posts cannot be updated.', 'info'); return; }
    const cur = engagementsRef.current[id] ?? engagementFor(id);
    const willSave = !cur.saved;
    if (willSave) haptic('save');
    const snapshot = { saved: cur.saved, saves: cur.saves };
    // Optimistic update
    update(id, e => ({ saved: willSave, saves: willSave ? e.saves + 1 : Math.max(0, e.saves - 1) }));
    const postId = feedPostId(id);
    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(postId);
    if (isUUID) {
      try {
        const item = itemsById.get(id);
        const patch = await persistPostAction({ api, account: userId, postId, kind: 'save', enabled: willSave, count: cur.saves,
          title: item?.caption || 'Post', subtitle: item?.creator, accentColor: item?.accentColor });
        if (actionAccountRef.current !== userId) return;
        update(id, patch);
        if (willSave) {
          // saved.save requires targetId + title (400 without one) — a post
          // has no "title" field of its own, so fall back through caption
          // then creator name the same way the saved-items list would want
          // to display it.
          emitSaveHeartEvent({ type: 'toast', toast: savedPostToast({ ...item, id: postId }) });
        } else {
          showToast('Removed from Saved', 'info');
        }
      } catch {
        if (actionAccountRef.current === userId) {
          update(id, () => ({ saved: snapshot.saved, saves: snapshot.saves }));
          showToast('Could not update save. Try again.', 'error');
        }
      }
    }
  }, [api, userId, engagementFor, itemsById, showToast, requireSignIn]);

  const handleRepost = useCallback(async (id: string): Promise<void> => {
    if (!requireSignIn() || !userId || postActionPending(userId, feedPostId(id), 'repost')) return;
    if (!isUUIDId(feedPostId(id))) { showToast('Preview posts cannot be updated.', 'info'); return; }
    if (repostPendingRef.current.has(id)) return;
    repostPendingRef.current.add(id);
    const snapshot = engagementsRef.current[id] ?? engagementFor(id);
    const willRepost = !snapshot.reposted;
    if (willRepost) hapticLight();
    update(id, e => ({ reposted: willRepost, reposts: willRepost ? e.reposts + 1 : Math.max(0, e.reposts - 1) }));
    const postId = feedPostId(id);
    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(postId);
    if (isUUID) {
      try {
        const patch = await persistPostAction({ api, account: userId, postId, kind: 'repost', enabled: willRepost, count: snapshot.reposts });
        if (actionAccountRef.current === userId) {
          update(id, patch);
          showToast(willRepost ? 'Reposted' : 'Repost removed', 'info');
        }
      } catch {
        if (actionAccountRef.current === userId) {
          update(id, () => ({ reposted: snapshot.reposted, reposts: snapshot.reposts }));
          showToast('Could not repost. Try again.', 'error');
        }
      }
    }
    repostPendingRef.current.delete(id);
  }, [api, userId, engagementFor, showToast, requireSignIn]);

  const handleFollow = useCallback(async (id: string): Promise<void> => {
    if (!requireSignIn() || !userId) return;
    const item = sellerFeedPosts.find(post => post.id === id);
    if (!item?.sellerId) return;
    const sellerId = item.sellerId;
    if (sellerId === userId || followPendingRef.current.has(sellerId)) return;
    followPendingRef.current.add(sellerId);
    const wasFollowing = engagementsRef.current[id]?.following ?? false;
    hapticFollow(!wasFollowing);
    // Optimistic — flip all posts by this seller
    setEngagements(prev => Object.fromEntries(Object.entries(prev).map(([postId, state]) => [
      postId,
      sellerFeedPosts.find(post => post.id === postId)?.sellerId === sellerId
        ? { ...state, following: !wasFollowing }
        : state,
    ])));
    try {
      const state = await setSellerFollowing(sellerId, !wasFollowing);
      if (actionAccountRef.current !== userId) return;
      setEngagements(prev => Object.fromEntries(Object.entries(prev).map(([postId, engagement]) => [
        postId,
        sellerFeedPosts.find(post => post.id === postId)?.sellerId === sellerId
          ? { ...engagement, following: state.isFollowing }
          : engagement,
      ])));
      if (feedTab === 'following' && !state.isFollowing) void loadFeed();
    } catch {
      if (actionAccountRef.current !== userId) return;
      // Rollback
      setEngagements(prev => Object.fromEntries(Object.entries(prev).map(([postId, engagement]) => [
        postId,
        sellerFeedPosts.find(post => post.id === postId)?.sellerId === sellerId
          ? { ...engagement, following: wasFollowing }
          : engagement,
      ])));
      showToast('Could not update follow. Check your connection.', 'error');
    } finally {
      followPendingRef.current.delete(sellerId);
    }
  }, [userId, feedTab, loadFeed, sellerFeedPosts, showToast, requireSignIn]);

  // "Not interested" removes the post from this session's feed immediately
  // (a real, visible effect — not just a toast) and records the signal so
  // ranking can downweight similar posts going forward. Fire-and-forget:
  // the post is already gone from the feed either way.
  const handleNotInterested = useCallback((id: string, reason: NotInterestedReason = 'video') => {
    if (!requireSignIn() || !userId) return;
    // "Don't recommend videos from <seller>" drops every post of theirs
    // already loaded in this session, not just the one long-pressed.
    setSellerFeedPosts(prev => {
      const sellerId = reason === 'creator' ? prev.find(post => post.id === id)?.sellerId : undefined;
      return prev.filter(post => post.id !== id && (!sellerId || post.sellerId !== sellerId));
    });
    if (/^[0-9a-f-]{36}$/i.test(id)) {
      void api.posts.interact(id, { type: 'not_interested', value: reason }).catch((error) => {
        if (actionAccountRef.current !== userId) return;
        // Restore authoritative server results rather than leave a failed
        // preference looking saved or apply it later after a visible rollback.
        void loadFeed();
        showToast('Could not update your feed. Try again.', 'error');
      });
    }
    showToast('Post hidden', 'info');
  }, [api, userId, loadFeed, showToast, requireSignIn]);

  // Block from a post's menu: once the server saves the block, drop every
  // post by that author from the loaded feed (the server already filters
  // blocked authors from later pages).
  const blockUser = useBlockAction();
  const handleBlockCreator = useCallback(async (item: SpotlightItem) => {
    if (!item.sellerId) return;
    const blockedId = item.sellerId;
    if (!(await blockUser({ userId: blockedId, name: item.creator }))) return;
    setSellerFeedPosts(prev => prev.filter(post => post.sellerId !== blockedId));
    showToast(`${item.creator} is blocked.`, 'info');
  }, [blockUser, showToast]);

  useEffect(() => {
    const sellerIds = [...new Set(sellerFeedPosts.map(post => post.sellerId).filter((id): id is string => !!id))];
    if (sellerIds.length === 0) return;
    let cancelled = false;
    // One batched request for the whole page (was one per seller).
    void getSellerFollowStates(sellerIds)
      .then(bySeller => {
        if (cancelled) return;
        setEngagements(prev => Object.fromEntries(Object.entries(prev).map(([postId, engagement]) => {
          const sellerId = sellerFeedPosts.find(post => post.id === postId)?.sellerId;
          return [postId, sellerId && bySeller.has(sellerId)
            ? { ...engagement, following: bySeller.get(sellerId)!.isFollowing }
            : engagement];
        })));
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [sellerFeedPosts]);

  // The Threads header LIVE button now opens the dedicated full-screen
  // /live-feed viewer (PR #134) unconditionally, rather than jumping within
  // the feed pager to a live card mixed into displayItems — that weaving
  // was removed. Per-host targeting (LiveHostRing taps, the creator-avatar
  // "wearing the LIVE ring" case below, profile/inbox entry points) still
  // opens the specific host's stream via openLive()/the app/live.tsx pager,
  // which PR #134 left untouched.
  const handleOpenComments = useCallback((id: string) => {
    const item = allItems.find(i => i.id === id);
    if (!item || isLiveStreamItem(item) || isJustDroppedItem(item)) return;
    // item.mediaUris[0] is already the fully-resolved, playable URI for both
    // real posts (server URL) and preview posts (FASHION_PREVIEW_VIDEO_URIS,
    // itself built via Asset.fromModule) — re-deriving it here from
    // item.videoSource duplicated that resolution with a narrower set of
    // cases and could disagree with what the feed itself is actually
    // playing, leaving the comments sheet's backdrop with a broken source.
    const videoUri = item.mediaUris[0] ?? '';
    const qs = [
      'postId=' + encodeURIComponent(item.id),
      'postAuthorId=' + encodeURIComponent(item.sellerId ?? ''),
      'postAuthorName=' + encodeURIComponent(item.creator),
      'postAuthorInitials=' + encodeURIComponent(item.initials),
      'postAuthorColor=' + encodeURIComponent(item.avatarColor),
      'postCaption=' + encodeURIComponent(item.caption),
      'postMediaUri=' + encodeURIComponent(videoUri),
      'postPosterUri=' + encodeURIComponent(item.videoPosterUri ?? ''),
      'postMediaColor1=' + encodeURIComponent('#0a0a0a'),
      'postMediaColor2=' + encodeURIComponent('#1a1a1a'),
      'postType=' + encodeURIComponent(item.contentType),
    ].join('&');
    router.push(('/buyer-post-comments?' + qs) as never);
  }, [allItems, router]);

  const handleShopTag = useCallback((item: SpotlightItem, tag: SpotlightProductTag) => {
    haptic('sheet');
    const allTags = (item.productTags ?? []).length > 0
      ? (item.productTags as Array<{ productId: string; productName: string; priceCents: number; imageUri?: string }>)
      : [tag];
    const tagIdx = allTags.findIndex(t => t.productId === tag.productId);
    setShopSelection({
      postId: item.id,
      postSellerId: item.sellerId,
      tags: allTags,
      activeTagIndex: Math.max(0, tagIdx),
      previewProduct: item.id.startsWith('preview-fashion-')
        ? buildPreviewShopProduct(item, tag)
        : undefined,
      postCreatorName: item.creator,
      postCreatorVerified: item.verified,
    });
  }, []);

  const onViewableItemsChanged = useRef(({ viewableItems }: { viewableItems: ViewToken[] }) => {
    if (viewableItems.length > 0 && viewableItems[0].index != null) {
      setActiveIndex(viewableItems[0].index);
    }
  }).current;

  // Prefetch the next FEED_IMAGE_PRELOAD_AHEAD posts' images (memory + disk)
  // so the poster or photo is already decoded by the time a swipe reaches
  // it — the video players buffer via the FlatList's windowSize, but the
  // poster (what covers the screen until playback starts) was only ever
  // requested once its own cell mounted. Photo posts warm every slide.
  useEffect(() => {
    for (let i = activeIndex + 1; i <= activeIndex + FEED_IMAGE_PRELOAD_AHEAD; i++) {
      const next = displayItems[i];
      if (!next || !('contentType' in next)) continue;
      const uris = next.contentType === 'video' ? [next.videoPosterUri] : next.mediaUris;
      for (const uri of uris) prefetchImage(uri);
    }
  }, [activeIndex, displayItems]);

  // Current±1 are the only player owners. Warm the next two videos' initial
  // network bytes and posters without allocating any more native decoders.
  const preloadCandidates = useMemo(
    () => displayItems.map((entry) => {
      const post = entry as { contentType?: string; videoSource?: VideoSource; mediaUris?: string[]; videoPosterUri?: string };
      return post.contentType === 'video'
        ? { kind: 'video' as const, uri: remoteVideoUri(post.videoSource ?? post.mediaUris?.[0]), posterUri: post.videoPosterUri }
        : { kind: 'other' as const, uri: null };
    }),
    [displayItems],
  );
  // "Use less cellular data" (#154): no videos fetched ahead of the one
  // playing — neither the warm preloads nor the neighbouring pages' buffers.
  const userDataSaver = useDataSaverSetting();
  useFeedVideoPreload(preloadCandidates, activeIndex, screenFocused && !showNotifs, userDataSaver);

  const viewabilityConfig = useRef(VERTICAL_PAGER_VIEWABILITY).current;
  // Buyer Home: chrome clearance for the rail/caption/scrub-bar, padded with
  // breathing room above the tab bar (buyerBarInset === occupiedHeight). The
  // sharp video's own bottom edge uses the tighter `buyerBarTopInset`
  // instead (passed to SpotlightPage as `videoFrameInset`) so it stops
  // exactly on the bar's top pixel, not on this padded line above it.
  const bottomClearance = isBuyerSurface
    ? buyerBarInset
    : Math.max(previewBottomInset, 8) + 14;
  // The progress line (its bottom edge, from the page bottom): SCRUB_TAB_GAP
  // above the floating tab bar's visible top on Buyer Home. The scrubber,
  // caption and rail all hang off this one value, so none of them depends on
  // the post.
  const progressLine = isBuyerSurface ? buyerBarVisualTop + SCRUB_TAB_GAP : bottomClearance;
  const activeItem = displayItems[activeIndex];
  const activeSpotlight = activeItem && !isDemandPageItem(activeItem as FeedItem) && !isJustDroppedItem(activeItem)
    && !isLiveStreamItem(activeItem as SpotlightItem | LiveStreamFeedItem | JustDroppedRailItem) && 'contentType' in activeItem
    ? activeItem as SpotlightItem
    : null;

  // Buyer Home: the bag leads the top row (left). Watch Threads: it moves to
  // the right, where Search sits on Home (Dev: Back left, bag right).
  const buyerTopCart = (
    <Animated.View ref={cartTargetRef} testID="feed-cart-button" style={[styles.buyerTopIconBtn, { transform: [{ scale: cartPulse }] }]}>
      <TouchableOpacity
        style={styles.buyerTopIconBtn}
        activeOpacity={0.7}
        onPress={() => {
          router.push(shopperRoutes.bag as never);
        }}
        accessibilityRole="button"
        accessibilityLabel={`Open bag, ${cartCount} ${cartCount === 1 ? 'item' : 'items'}`}
        hitSlop={{ top: 4, bottom: 4, left: 10, right: 10 }}
        testID="buyer-home-cart-icon"
      >
        <Icon name="shopping-cart" size={24} color={ON_DARK} />
        {cartCount > 0 && (
          <View style={[styles.cartCountBadge, styles.buyerCartBadge]}>
            <TickingCount value={cartCount} style={styles.cartCountText} />
          </View>
        )}
      </TouchableOpacity>
    </Animated.View>
  );

  const feedKeyExtractor = useCallback((item: FeedItem) => item.id, []);
  const handleOpenFeedEndBrand = useCallback(
    (brand: { sellerId: string }) => router.push(`/seller-profile?id=${encodeURIComponent(brand.sellerId)}&src=feed` as never),
    [router],
  );
  const handleOpenJustDropped = useCallback(
    (drop: { id: string; name: string }) => {
      router.push(`/buyer-drop-detail?dropId=${encodeURIComponent(drop.id)}&dropName=${encodeURIComponent(drop.name)}` as never);
    },
    [router],
  );
  const handleSeeAllJustDropped = useCallback(() => router.push('/(tabs)/following' as never), [router]);

  const renderFeedItem = useCallback(({ item, index }: { item: FeedItem; index: number }) => {
    // Buyer demand page — full-screen at index 0 in buyer mode
    if (isDemandPageItem(item)) {
      return <BuyerHighDemandPage pageWidth={pageWidth} pageHeight={pageHeight} bottomClearance={bottomClearance} topInset={buyerHeaderHeight} />;
    }
    if (isSponsoredFeedItem(item)) {
      return (
        <SponsoredAdCard
          variant="page"
          ad={item.ad}
          pageWidth={pageWidth}
          pageHeight={pageHeight}
          bottomClearance={bottomClearance}
          onViewable={feedAds.confirmImpression}
          onPress={feedAds.openAd}
        />
      );
    }
    if (isFeedEndItem(item)) {
      return (
        <FeedEndRecommendationsPage
          brands={item.brands}
          pageWidth={pageWidth}
          pageHeight={pageHeight}
          onOpenBrand={handleOpenFeedEndBrand}
        />
      );
    }
    if (isJustDroppedItem(item)) {
      return (
        <JustDroppedRailPage
          drops={item.drops}
          pageWidth={pageWidth}
          pageHeight={pageHeight}
          bottomClearance={bottomClearance}
          onOpenDrop={handleOpenJustDropped}
          onSeeAll={handleSeeAllJustDropped}
        />
      );
    }
    const spotlight = item as SpotlightItem;
    // Offset activeIndex comparison by buyerOffset so video playback is correct
    // when the demand sentinel occupies index 0.
    const contentIndex = index - buyerOffset;
    const activeContentIndex = activeIndex - buyerOffset;
    return (
      <SpotlightPage
        item={spotlight}
        headerClearance={topBarHeight}
        isActive={contentIndex === activeContentIndex && !showNotifs && !liveTabActive}
        preload={screenFocused && !showNotifs && !liveTabActive && !userDataSaver && Math.abs(contentIndex - activeContentIndex) === 1}
        isFirstItem={contentIndex === activeContentIndex}
        pageWidth={pageWidth}
        pageHeight={pageHeight}
        bottomClearance={progressLine}
        videoFrameInset={isBuyerSurface ? buyerBarTopInset : undefined}
        immersive={isBuyerSurface}
        hasTabBar={!isCreatorFeed}
        onOpenCreator={handleOpenCreator}
        engagement={engagements[spotlight.id] ?? initialEngagement(spotlight)}
        onLike={handleLike}
        onSave={handleSave}
        onRepost={handleRepost}
        onFollow={handleFollow}
        onOpenComments={handleOpenComments}
        onDoubleTapLike={handleDoubleTapLike}
        onOpenShare={handleOpenShare}
        onPausedChange={handlePausedChange}
        onChromeHiddenChange={handleChromeHiddenChange}
        onShopTag={handleShopTag}
        onNotInterested={handleNotInterested}
        onBlockCreator={spotlight.sellerId && spotlight.sellerId !== userId && !spotlight.sellerId.startsWith('preview-') ? handleBlockCreator : undefined}
        onVideoWatched={handleVideoWatched}
        // The mini product sheet keeps the video playing, muted (#139).
        soundOn={soundOn}
        onFirstFramePainted={contentIndex === activeContentIndex ? handleFirstCellPainted : undefined}
        reduceMotion={!!reduceMotion}
      />
    );
  }, [
    pageWidth, pageHeight, bottomClearance, buyerHeaderHeight,
    feedAds.confirmImpression, feedAds.openAd,
    handleOpenFeedEndBrand, handleOpenJustDropped, handleSeeAllJustDropped,
    buyerOffset, activeIndex, topBarHeight, showNotifs, liveTabActive,
    screenFocused, userDataSaver, progressLine, isBuyerSurface, buyerBarTopInset,
    isCreatorFeed, handleOpenCreator, engagements, handleLike, handleSave,
    handleRepost, handleFollow, handleOpenComments, handleDoubleTapLike,
    handleOpenShare, handlePausedChange, handleChromeHiddenChange, handleShopTag,
    handleNotInterested, userId, handleBlockCreator, handleVideoWatched,
    soundOn, handleFirstCellPainted, reduceMotion,
  ]);

  return (
    <>
    <View
      style={[styles.container, { backgroundColor: palette.background ?? BG }]}
      onLayout={({ nativeEvent }) => {
        const measuredWidth = Math.round(nativeEvent.layout.width);
        const measuredHeight = Math.round(nativeEvent.layout.height);
        if (
          measuredWidth > 0 &&
          measuredHeight > 0 &&
          (measuredWidth !== viewportSize.width || measuredHeight !== viewportSize.height)
        ) {
          setViewportSize({ width: measuredWidth, height: measuredHeight });
        }
      }}
    >
      {/*
       * First-paint overlay (round 3 of the black-screen fix): a plain,
       * absolutely-positioned, full-screen poster at opacity 1 from this
       * component's very first render — no dependency on the FlatList
       * mounting, a cell measuring its own size, or the video player
       * reaching any particular state. This is deliberately the crudest
       * possible thing that can paint a real pixel: everything downstream
       * of it (`viewportReady` gating the FlatList on its own `onLayout`,
       * VideoVisual's poster/player wiring) can be exactly as slow as it is
       * today and the buyer still sees this within one frame of mount.
       * Removed (120ms crossfade) once the real first cell reports it has
       * actually painted a frame — see `onFirstFramePainted` threaded
       * through SpotlightPage/VideoVisual/PhotoCarousel above — so it never
       * lingers over, or pops against, live content.
       */}
      {overlayPosterSource && !overlayDismissed && firstContentItem && 'contentType' in firstContentItem && firstContentItem.contentType === 'video' && (
        <Animated.View
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, { zIndex: 6, opacity: overlayOpacity }]}
        >
          <CachedImage
            source={overlayPosterSource}
            style={StyleSheet.absoluteFill}
            contentFit="cover"
            transition={0}
            priority="high"
            onLoad={handleOverlayPosterLoaded}
            {...a11yHidden(true, 'no')}
          />
        </Animated.View>
      )}
      {/*
       * Only cover the screen with the skeleton when there is truly nothing
       * to show yet (displayItems empty — e.g. a real account's first load
       * with no cache and no bundled preview content). Buyer Home always
       * has the bundled fashion-preview posts in displayItems from the very
       * first render (see `allItems` above), so this used to paint an
       * opaque, absolutely-positioned overlay (zIndex 5) on top of those
       * already-rendered posts for as long as `feedLoading` stayed true —
       * which, if the initial `loadFeed()` call hung waiting on Clerk's
       * getToken() (see lib/api.ts), meant a solid screen with nothing
       * visible for as long as that hang lasted, even though real content
       * was already mounted underneath it the whole time. */}
      {(feedLoading || anchorPending) && displayItems.length === 0 && (
        <ThreadPageSkeleton bottomClearance={bottomClearance} />
      )}
      {/*
       * SCROLL-RESET EXCEPTION (see hooks/useScrollReset.ts): this vertical
       * video FlatList deliberately does NOT use useScrollReset. Its
       * "comments" UI (`/buyer-post-comments`, see app/_layout.tsx) is a
       * real pushed modal route, not local component state — so the feed
       * screen actually loses and regains focus every time comments opens
       * and closes. Wiring useScrollReset as-is would fire on that refocus
       * and snap the feed back to its first video (via initialScrollIndex/
       * scrollToOffset(0)), which would violate the product requirement
       * that this feed keeps its current video position across a
       * comments open/close cycle. Left out of the universal migration
       * pending a design decision on how to distinguish "returning from a
       * child modal" focus events from "genuine tab-switch-back" focus
       * events for this screen specifically.
       */}
      {/* Wrapped in feedContentOpacity (see the effect on `feedTab` above) so
          switching Following|Threads dissolves into the new content instead
          of popping in — the list itself, not each cell, so the fade is one
          motion regardless of how many rows are mounted. */}
      <Animated.View style={[styles.feedContentFade, { opacity: feedContentOpacity }]}>
      {viewportReady && <ParentScrollGestureScope><FlatList
        ref={feedListRef}
        // The creator player remounts once its videos load so it opens at the tapped one.
        key={`thread-${pageWidth}x${pageHeight}${isCreatorFeed && feedLoading ? '-loading' : ''}`}
        data={displayItems}
        // Creator player opens at the tapped video (uniform page height via getItemLayout).
        initialScrollIndex={isCreatorFeed && creatorStartIndex > 0 && creatorStartIndex < displayItems.length ? creatorStartIndex : undefined}
        keyExtractor={feedKeyExtractor}
        // Snap-per-page + bounded virtualization + no overscroll bounce,
        // shared with the LIVE pager (app/live.tsx) — see lib/feedPager.ts
        // for why web renders every page up front, native keeps only ~the
        // active page ±2 mounted, and native overscroll is disabled (a slow
        // drag-then-release otherwise rubber-banded the whole page).
        {...verticalPagerListProps(pageHeight, displayItems.length)}
        // Frame-drop sampler while scrolling; no props at all outside perf builds.
        {...FEED_FRAME_SAMPLER_PROPS}
        onViewableItemsChanged={onViewableItemsChanged}
        viewabilityConfig={viewabilityConfig}
        onEndReached={loadMoreFeed}
        onEndReachedThreshold={0.5}
        refreshControl={threadRefresh}
        ListEmptyComponent={
          isCreatorFeed && !feedLoading ? (
            <View style={{ width: pageWidth, height: pageHeight, alignItems: 'center', justifyContent: 'center', gap: 14, paddingHorizontal: 40 }}>
              <Icon name={feedError ? 'wifi-off' : 'film'} size={40} color={MUTED} />
              <Text style={{ fontSize: FS.lg, fontFamily: FONT.bold, color: FG, textAlign: 'center' }}>
                {feedError ? "Couldn't load these videos" : 'No videos yet'}
              </Text>
              {feedError ? (
                <TouchableOpacity
                  onPress={() => { void loadFeed(true); }}
                  style={styles.creatorRetry}
                  accessibilityRole="button"
                  accessibilityLabel="Retry"
                >
                  <Text style={styles.creatorRetryText}>Retry</Text>
                </TouchableOpacity>
              ) : null}
            </View>
          ) : searchQuery.trim() ? (
            <View style={{ width: pageWidth, height: pageHeight, alignItems: 'center', justifyContent: 'center', gap: 10 }}>
              <Icon name="search" size={32} color={theme.muted} />
              <Text style={{ fontSize: FS.base, fontFamily: FONT.medium, color: theme.muted }}>
                No results for "{searchQuery}"
              </Text>
            </View>
          ) : !feedLoading && feedTab === 'following' && isBuyerSurface ? (
            // Following empty (Mobbin following-2/3): "Trending creators"
            // tall poster cards from real public posts + recommendations;
            // falls back to the plain empty state when none exist.
            <View style={{ width: pageWidth, height: pageHeight, justifyContent: 'center' }} testID="following-empty">
              <FollowingTrendingCreators
                enabled
                viewerId={userId}
                pageWidth={pageWidth}
                focused={screenFocused && !shopSelection}
                onOpenCreator={(c) => handleOpenCreator(trendingCreatorAsItem(c))}
                onRequireSignIn={requireSignIn}
                onFollowError={(message) => showToast(message, 'error')}
                fallback={
                <View style={{ width: pageWidth, height: pageHeight, alignItems: 'center', justifyContent: 'center', gap: 14, paddingHorizontal: 40 }}>
                  <Icon name="film" size={40} color={MUTED} />
                  <Text style={{ fontSize: FS.lg, fontFamily: FONT.bold, color: FG, textAlign: 'center' }}>
                    {feedTab === 'following' ? 'No posts from followed sellers yet' : 'No posts yet'}
                  </Text>
                  <Text style={{ fontSize: FS.sm, fontFamily: FONT.regular, color: MUTED, textAlign: 'center', lineHeight: 18 }}>
                    {feedTab === 'following' ? 'Follow sellers to build your Following feed' : 'Check back soon for new drops'}
                  </Text>
                  {feedTab === 'following' && (
                    // Friends' entry point moved off the top bar (item: buyer
                    // feed top-bar cleanup) — this is one of its two new homes,
                    // right where a seller-less Following tab already points
                    // the buyer to go find people to follow.
                    <TouchableOpacity
                      onPress={() => {
                        router.navigate('/(buyer)/friends' as never);
                      }}
                      style={styles.findFriendsBtn}
                      activeOpacity={0.8}
                      accessibilityRole="button"
                      accessibilityLabel="Find friends"
                      testID="buyer-following-find-friends"
                    >
                      <BuyerNavIcon name="friends" color={FG} size={18} strokeWidth={1.9} />
                      <Text style={styles.findFriendsBtnText}>Find friends</Text>
                    </TouchableOpacity>
                  )}
                </View>
                }
              />
            </View>
          ) : !feedLoading && !anchorPending ? (
            <View style={{ width: pageWidth, height: pageHeight, alignItems: 'center', justifyContent: 'center', gap: 14, paddingHorizontal: 40 }}>
              <Icon name="film" size={40} color={MUTED} />
              <Text style={{ fontSize: FS.lg, fontFamily: FONT.bold, color: FG, textAlign: 'center' }}>
                {feedTab === 'following' ? 'No posts from followed sellers yet' : 'No posts yet'}
              </Text>
              <Text style={{ fontSize: FS.sm, fontFamily: FONT.regular, color: MUTED, textAlign: 'center', lineHeight: 18 }}>
                {feedTab === 'following' ? 'Follow sellers to build your Following feed' : 'Check back soon for new drops'}
              </Text>
              {feedTab === 'following' && (
                // Friends' entry point moved off the top bar (item: buyer
                // feed top-bar cleanup) — this is one of its two new homes,
                // right where a seller-less Following tab already points
                // the buyer to go find people to follow.
                <TouchableOpacity
                  onPress={() => {
                    router.navigate('/(buyer)/friends' as never);
                  }}
                  style={styles.findFriendsBtn}
                  activeOpacity={0.8}
                  accessibilityRole="button"
                  accessibilityLabel="Find friends"
                  testID="buyer-following-find-friends"
                >
                  <BuyerNavIcon name="friends" color={FG} size={18} strokeWidth={1.9} />
                  <Text style={styles.findFriendsBtnText}>Find friends</Text>
                </TouchableOpacity>
              )}
              {feedTab === 'for-you' && isBuyerSurface && <ForYouEmptyShop width={pageWidth} />}
            </View>
          ) : null
        }
        ListFooterComponent={
          feedLoadingMore ? (
            <View style={styles.feedFooter}>
              <ActivityIndicator size="small" color={MUTED} />
            </View>
          ) : null
        }
        renderItem={renderFeedItem}
      /></ParentScrollGestureScope>}
      </Animated.View>
      {threadRefreshIndicator}
      {!isCreatorFeed && (
        <NewPostsPill visible={newPosts.available} top={Math.max(topBarHeight, insets.top + 44) + 8} onPress={jumpToTopAndRefresh} />
      )}

      {/* LIVE tab body — covers the paused post feed (kept mounted underneath
          so Following/Threads come back exactly where they were). */}
      {isBuyerSurface && !isCreatorFeed && (
        <LiveNowList
          active={screenFocused}
          topInset={buyerHeaderHeight + 8}
          bottomInset={buyerBarInset + 8}
          pageWidth={pageWidth}
        />
      )}

      {/* ─ Legibility scrims: fixed overlay above the list (not per-cell), so
          they stay put while the video underneath swipes past. Standard
          TikTok-style small gradients only — a short one at the very top
          (behind the top bar) and a short one at the very bottom (behind the
          caption). Both are capped low enough that they never reach up into
          the middle of the right action rail.

          The bottom scrim went through two earlier attempts that both still
          read as a visible shape: a hard-cut rectangle (`right: 76`), then a
          diagonal gradient meant to fade before the rail — the diagonal
          direction itself still drew a lighter/darker rectangle with an
          edge next to the creator name and caption. It's the plain
          TikTok/Instagram treatment: one full-width, straight-down (no
          `start`/`end`) vertical gradient, still a soft wash not a shape —
          but a bright, high-key clip (silver/white footage, e.g. the
          Maison Vela demo clip) needs more of it than a dark one to keep
          the caption/sound text and the rail legible, so it now runs over
          the bottom ~40% instead of ~35%, peaks darker (0.55, was 0.45),
          and eases through 4 stops instead of 2 so the extra strength
          still reads as a gradient, not a band with an edge.

          The rail gets its own separate, much smaller fade — transparent
          to rgba(0,0,0,0.25) over just the rightmost ~90pt, full height —
          since the bottom scrim alone doesn't reach high enough up the
          rail to help the top icons (heart, comment) on a bright clip. */}
      {isBuyerSurface && (
        <>
          {/* Header fade, one for every post (video, photo, slideshow): a
              soft TikTok-style wash, taller and eased so it never reads as a
              band, but ~0.3 at the tab row (was ~0.13) so "Following" and
              the icons hold up over white/bright footage. */}
          <LinearGradient
            pointerEvents="none"
            colors={['rgba(0,0,0,0.5)', 'rgba(0,0,0,0.32)', 'rgba(0,0,0,0.12)', 'rgba(0,0,0,0)']}
            locations={[0, 0.4, 0.72, 1]}
            style={[styles.topScrim, { height: 200 }]}
          />
          {!liveTabActive && (
            <>
              {/* Polish pass: bottom scrim's peak
                  nudged 0.55 -> 0.6 and its band pinned to a flat ~260pt
                  (was pageHeight * 0.4, which ran to ~330-370pt on tall
                  screens — more than needed and inconsistent device to
                  device) for the silver-dress (Maison Vela) clip. */}
              <LinearGradient
                pointerEvents="none"
                 colors={['rgba(0,0,0,0)', 'rgba(0,0,0,0.6)']}
                 style={[styles.bottomScrim, { height: bottomClearance + CAPTION_BOTTOM_GAP + CAPTION_SCRIM_HEIGHT }]}
              />
              <LinearGradient
                pointerEvents="none"
                colors={['rgba(0,0,0,0)', 'rgba(0,0,0,0.08)', 'rgba(0,0,0,0.25)']}
                locations={[0, 0.5, 1]}
                start={{ x: 0, y: 0 }}
                end={{ x: 1, y: 0 }}
                style={styles.railEdgeFade}
              />
            </>
          )}
        </>
      )}

      {/* ─ Right action rail: one instance above the pager, bound to the
          active post (see ThreadRailOverlay), at one fixed position — the
          disc's bottom RAIL_DISC_TO_PROGRESS above the progress line. */}
      {viewportReady && activeSpotlight && !liveTabActive && (
        <Animated.View style={[StyleSheet.absoluteFill, { opacity: hiddenRailFor === activeSpotlight.id ? 0 : feedContentOpacity }]} pointerEvents={hiddenRailFor === activeSpotlight.id ? "none" : "box-none"}>
          <ThreadRailOverlay
            item={activeSpotlight}
            onBlockCreator={activeSpotlight.sellerId && activeSpotlight.sellerId !== userId && !activeSpotlight.sellerId.startsWith('preview-') ? handleBlockCreator : undefined}
            engagement={engagements[activeSpotlight.id] ?? initialEngagement(activeSpotlight)}
            bottom={progressLine + PROGRESS_LINE_HEIGHT + RAIL_DISC_TO_PROGRESS}
            shareOpen={sharePostId === activeSpotlight.id}
            onOpenShare={handleOpenShare}
            onCloseShare={() => setSharePostId(null)}
            paused={pausedPostId === activeSpotlight.id}
            reduceMotion={!!reduceMotion}
            onLike={handleLike}
            onSave={handleSave}
            onRepost={handleRepost}
            onFollow={handleFollow}
            onOpenComments={handleOpenComments}
            onOpenCreator={handleOpenCreator}
            onNotInterested={handleNotInterested}
          />
        </Animated.View>
      )}

      {/* ─ Top bar overlay ─ */}
      {isCreatorFeed ? (
        <View style={[styles.topBar, { paddingTop: Math.max(0, previewTopInset - 4) }]} pointerEvents="box-none" onLayout={onTopBarLayout}>
          <View style={styles.buyerTopRow}>
            <TouchableOpacity
              style={styles.buyerTopBtn}
              activeOpacity={0.7}
              onPress={() => {
                if (router.canGoBack()) goBackOr(router);
                else router.replace('/' as never);
              }}
              accessibilityRole="button"
              accessibilityLabel="Back"
              testID="creator-feed-back"
            >
              <Icon name="arrow-left" size={24} color={ON_DARK} />
            </TouchableOpacity>
            <Text style={styles.creatorTitle} numberOfLines={1} maxFontSizeMultiplier={1.2} accessibilityRole="header">
              {creatorFeed?.title || (creatorFeed?.source === 'product' ? 'Featured in' : 'Videos')}
            </Text>
            <Animated.View ref={cartTargetRef} testID="feed-cart-button" style={[styles.buyerTopBtn, { transform: [{ scale: cartPulse }] }]}>
              <TouchableOpacity
                style={styles.buyerTopBtn}
                activeOpacity={0.7}
                onPress={() => {
                  router.push(shopperRoutes.bag as never);
                }}
                accessibilityRole="button"
                accessibilityLabel={`Open bag, ${cartCount} ${cartCount === 1 ? 'item' : 'items'}`}
              >
                <Icon name="shopping-cart" size={22} color={ON_DARK} />
                {cartCount > 0 && (
                  <View style={[styles.cartCountBadge, styles.buyerCartBadge]}>
                    <TickingCount value={cartCount} style={styles.cartCountText} />
                  </View>
                )}
              </TouchableOpacity>
            </Animated.View>
          </View>
        </View>
      ) : isBuyerSurface ? (
        <View
          style={[
            styles.topBar,
            {
              paddingTop: buyerTopRowPaddingTop,
              // Add the real safe-area inset on top of the device-width
              // gutter so no top-row icon ever reaches a notch or edge.
              paddingLeft: topRowSideGutter + insets.left,
              paddingRight: topRowSideGutter + insets.right,
            },
          ]}
          pointerEvents="box-none"
          onLayout={onTopBarLayout}
        >
          {/* Buyer Threads Home: For You feed chrome — one line, TikTok-
              style: cart on the left, a centered "LIVE · Following · Threads"
              underline switcher (real SegmentedControl from the shared
              design system — see components/ui/SegmentedControl.tsx),
              search alone on the right. Friends and Drops used to also live
              on the left (3 icons vs. the right's 2), crowding the row;
              Friends moved to a "Find friends" row in the Following empty
              state and the profile Menu, Drops moved to Discover — see
              those screens for the relocated entry points. Search used to
              be a persistent text bar of its own row; the owner wants it as
              a plain magnifying-glass icon like every other top-row icon,
              opening the dedicated search screen instead of filtering
              in place — freeing up the whole row the bar used to need, so
              this can sit higher, right below the Dynamic Island. Solid
              icon fills only, no BlurView: a live blur here would
              re-sample the playing video behind it every frame, same class
              of glitch as the old shop pill's frosted background — see
              ShopSideTab above. */}
          <View style={styles.buyerTopRow}>
            <View style={[styles.buyerTopCluster, { gap: topRowIconGap }]}>
              {onBack ? (
                <TouchableOpacity
                  style={styles.buyerTopIconBtn}
                  activeOpacity={0.7}
                  onPress={onBack}
                  accessibilityRole="button"
                  accessibilityLabel="Back"
                  hitSlop={{ top: 4, bottom: 4, left: 10, right: 10 }}
                  testID="watch-threads-back"
                >
                  <Icon name="arrow-left" size={24} color={ON_DARK} style={styles.topRowIconShadow} />
                </TouchableOpacity>
              ) : buyerTopCart}
            </View>

            {/* Absolutely centered on the screen (left:0/right:0), not a
                flex sibling of the two icon clusters — a flex-centered tab
                switcher shifts off-center whenever the two clusters aren't
                the same width (they aren't: 2 icons left, 1 right), which
                is exactly what put the tabs' center at ~180 instead of ~195
                on a 390pt screen. pointerEvents box-none so it never steals
                taps meant for the icon clusters underneath its empty
                left/right margins. */}
            <View
              style={[styles.buyerTabSwitcherWrap, { left: topRowSideGuard, right: topRowSideGuard }]}
              pointerEvents="box-none"
            >
              <HomeFeedTabs testID="buyer-home-tabs" onChange={handleHomeTabChange} withLive={!onBack} />
            </View>

            {/* Bell dropped — Activity already has its own bell in the
                floating tab bar, so this was a duplicate entry point and
                the extra icon was part of why the row didn't fit. */}
            <View style={[styles.buyerTopCluster, { gap: topRowIconGap }]}>
              {onBack ? buyerTopCart : (
              <TouchableOpacity
                style={styles.buyerTopIconBtn}
                activeOpacity={0.7}
                onPress={() => {
                  router.push('/buyer-search' as never);
                }}
                accessibilityRole="button"
                accessibilityLabel="Search"
                hitSlop={{ top: 0, bottom: 0, left: topRowIconGap / 2, right: topRowIconGap / 2 }}
                testID="buyer-home-search-icon"
              >
                <Icon name="search" size={24} color={ON_DARK} style={styles.topRowIconShadow} />
              </TouchableOpacity>
              )}
            </View>
          </View>
        </View>
      ) : (
      <View style={[styles.topBar, { paddingTop: previewTopInset + 2 }]} pointerEvents="box-none" onLayout={onTopBarLayout}>
        {showSearch ? (
          <View style={styles.searchRow}>
            <TextInput
              style={[styles.searchInput, WEB_INPUT_RESET]}
              value={searchQuery}
              onChangeText={setSearchQuery}
              placeholder="Search creators, products..."
              placeholderTextColor={SUBTLE}
              autoFocus
              returnKeyType="search"
              onSubmitEditing={() => setShowSearch(false)}
            />
            <TouchableOpacity
              style={styles.topIconBtn}
              activeOpacity={0.7}
              onPress={() => { setShowSearch(false); setSearchQuery(''); }}
              accessibilityLabel="Close search"
            >
              <Icon name="x" size={20} color={ON_DARK} />
            </TouchableOpacity>
          </View>
        ) : (
          <View style={styles.topRow}>
            <TouchableOpacity accessibilityLabel="Notifications" accessibilityRole="button"
              style={styles.topAvatarBtn}
              activeOpacity={0.75}
              hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
              onPress={() => { setHasUnread(false); router.push('/buyer-notifications' as never); }}
            >
              <View style={[styles.topAvatar, { backgroundColor: SURFACE }]}>
                <Icon name="user" size={16} color={ON_DARK} />
              </View>
              {hasUnread && <View style={styles.unreadDot} />}
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.topIconBtn}
              activeOpacity={0.7}
              hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}
              onPress={() => {  setShowSearch(true); }}
              accessibilityLabel="Search"
            >
                <Icon name="search" size={19} color={ON_DARK} />
            </TouchableOpacity>

            <Text style={styles.topTitle}>Home</Text>

            <ActivityBellButton color={ON_DARK} size={20} badgeBorderColor={BG} />

            <Animated.View ref={cartTargetRef} testID="feed-cart-button" style={{ transform: [{ scale: cartPulse }] }}>
            <TouchableOpacity
              style={styles.cartHeaderBtn}
              activeOpacity={0.7}
              hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}
              onPress={() => {
                router.push(shopperRoutes.bag as never);
              }}
              accessibilityRole="button"
              accessibilityLabel={`Open bag, ${cartCount} ${cartCount === 1 ? 'item' : 'items'}`}
            >
              <Icon name="shopping-cart" size={20} color={ON_DARK} />
              {cartCount > 0 && (
                <View style={styles.cartCountBadge}>
                  <TickingCount value={cartCount} style={styles.cartCountText} />
                </View>
              )}
            </TouchableOpacity>
            </Animated.View>

          </View>
        )}
        {!showSearch && (
          <View style={styles.feedTabs}>
            {([
              ['following', 'Following'],
              ['for-you', 'Threads'],
            ] as const).map(([key, label]) => (
              <TouchableOpacity
                key={key}
                style={styles.feedTab}
                onPress={() => switchFeedTab(key)}
                accessibilityRole="tab"
                accessibilityState={{ selected: feedTab === key }}
              >
                <Text style={[styles.feedTabText, feedTab === key && styles.feedTabTextActive]}>{label}</Text>
                {feedTab === key && <View style={[styles.feedTabUnderline, { backgroundColor: theme.accent }]} />}
              </TouchableOpacity>
            ))}
          </View>
        )}
      </View>
      )}

      {/* Notifications now open the real /buyer-notifications screen instead of
          this hardcoded fake sheet — see the bell button's onPress above. */}
      {shopSelection && (
        <ShopProductSheet
          selection={shopSelection}
          onClose={() => setShopSelection(null)}
          onCartUpdated={handleCartUpdated}
          cartTargetRef={cartTargetRef}
          reduceMotion={reduceMotion}
        />
      )}

      {isBuyerSurface && (
        <FeedGestureGuide visible={showGestureGuide} onDismiss={dismissGestureGuide} />
      )}

      {!isCreatorFeed && (
        <UploadProgressPill topInset={buyerHeaderHeight} />
      )}

    </View>
    </>
  );
}

// ─── Styles ──────────────────────────────────────────────────────────────────

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: SCREEN_BG },

  pauseOverlay: { ...StyleSheet.absoluteFill, alignItems: 'center', justifyContent: 'center' },
  // Translucent (V9) — reads as a state cue over the frame, not a button.
  pauseGlyph: { opacity: 0.55, marginLeft: 8 },
  mediaPlaceholder: { alignItems: 'center', justifyContent: 'center', backgroundColor: '#17131D' },
  heartBurst: { position: 'absolute', width: HEART_BURST_SIZE, height: HEART_BURST_SIZE },
  heartBurstHidden: { left: -9999, top: -9999 },
  captionDim: { backgroundColor: 'rgba(0,0,0,0.35)' }, // theme-exempt: scrim over media (#151)
  mediaDots: { position: 'absolute', top: '50%', left: 0, right: 0, flexDirection: 'row', justifyContent: 'center', gap: 5 },
  videoFill: { width: '100%', height: '100%' },
  feedContentFade: { flex: 1 },
  topScrim: { position: 'absolute', top: 0, left: 0, right: 0 },
  bottomScrim: { position: 'absolute', bottom: 0, left: 0, right: 0 },
  // Full-height, rightmost ~90pt only — wide enough to sit behind the
  // 38pt-wide rail column (right inset 10) with room either side, so it
  // reads as a soft edge fade rather than a hard-cut box.
  railEdgeFade: { position: 'absolute', top: 0, bottom: 0, right: 0, width: 90 },
  progressHitArea: {
    position: 'absolute', left: 16, right: 16, height: 28, justifyContent: 'center',
  },
  progressTrack: {
    borderRadius: RADII.pill, backgroundColor: 'rgba(255,255,255,0.25)', overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.25)',
  },
  progressFill: {
    // Solid white fill on the dim (25%) track (V6).
    height: '100%', borderRadius: RADII.pill, overflow: 'hidden', backgroundColor: '#FFFFFF',
    shadowColor: '#fff', shadowOffset: { width: 0, height: 0 }, shadowOpacity: 0.6, shadowRadius: 4,
  },
  // TikTok scrub (Mobbin watch-7): large centered "00:06 / 00:10" above the bar.
  scrubBubble: { position: 'absolute', left: 0, right: 0, alignItems: 'center' },
  scrubBubbleText: {
    color: ON_DARK, fontFamily: FONT.semibold, fontSize: FS.xxl, letterSpacing: 1, ...TABULAR_NUMS,
    textShadowColor: 'rgba(0,0,0,0.45)', textShadowOffset: { width: 0, height: 1 }, textShadowRadius: 4,
  },
  scrubThumb: {
    position: 'absolute', top: '50%', width: 13, height: 13, borderRadius: 7,
    marginTop: -6.5, marginLeft: -6.5,
    backgroundColor: ON_DARK, borderWidth: 2, borderColor: ON_DARK,
    shadowColor: '#000', shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.4, shadowRadius: 3, elevation: 4,
  },
  speedPill: {
    position: 'absolute', top: '42%', alignSelf: 'center',
    flexDirection: 'row', alignItems: 'center', gap: 5,
    paddingHorizontal: 12, paddingVertical: 7, borderRadius: RADIUS.pill,
    backgroundColor: 'rgba(0,0,0,0.62)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.24)',
  },
  speedPillText: { color: ON_DARK, fontFamily: FONT.bold, fontSize: 13 },
  // The bottom-left stack's vertical rhythm is one consistent system, set
  // as explicit per-step margins (not a single uniform `gap`, since each
  // step needs its own value): creator name row -> 6pt -> caption -> 8pt ->
  // sound line -> (CAPTION_BOTTOM_GAP, on the container's own `bottom`
  // above) -> progress bar. The shop tag no longer starts this stack (it's
  // the screen-edge ShopSideTab now) — minHeight shrunk by its old
  // 44pt-tall pill + 12pt gap (56pt) accordingly, so there's no leftover
  // reserved space where it used to sit.
  // Left inset tightened to match TikTok; right inset + maxWidth both cap
  // the block so it stops well before the action rail and stays narrow
  // enough (~72%) that the video shows through around it. `bottom` matches
  // CAPTION_BOTTOM_GAP's 10pt clearance above the tab bar/progress line
  // (see the module-level comment on CAPTION_BOTTOM_GAP).
  bottomInfo: {
    position: 'absolute', left: 12, right: 62, maxWidth: '72%', bottom: 12, minHeight: 50,
    justifyContent: 'flex-end',
  },
  bottomInfoWithRepost: { minHeight: 92 },
  repostIdentity: {
    alignSelf: 'flex-start', maxWidth: '100%', minHeight: 32, marginBottom: 12,
    flexDirection: 'row', alignItems: 'center', gap: 8,
    backgroundColor: 'rgba(8,8,10,0.78)', borderRadius: 8,
    paddingHorizontal: 7, paddingVertical: 5,
    borderWidth: 1, borderColor: 'rgba(255,255,255,0.14)',
  },
  repostAvatarStack: { minWidth: 22, height: 22, flexDirection: 'row', alignItems: 'center' },
  repostAvatar: {
    width: 22, height: 22, borderRadius: RADII.pill, overflow: 'hidden',
    borderWidth: crispPx(1.5), borderColor: ON_DARK,
  },
  repostAvatarFallback: { alignItems: 'center', justifyContent: 'center', backgroundColor: '#35353A' },
  repostAvatarInitials: { color: ON_DARK, fontFamily: FONT.bold, fontSize: FS.xs },
  repostIdentityText: { color: ON_DARK, fontFamily: FONT.semibold, fontSize: 12, flexShrink: 1 },
  caption: {
    fontSize: 13, fontFamily: FONT.medium, color: ON_DARK, marginBottom: 7,
    lineHeight: 17, letterSpacing: 0.1,
    textShadowColor: 'rgba(0,0,0,0.55)', textShadowOffset: { width: 0, height: 1 }, textShadowRadius: 4,
  },
  moreText: { fontFamily: FONT.bold, color: ON_DARK },
  creatorRow: { minHeight: 22, marginBottom: 5, flexDirection: 'row', alignItems: 'center', gap: 6 },
  creatorName: {
    fontSize: 15, fontFamily: FONT.semibold, color: ON_DARK, flexShrink: 1, letterSpacing: 0.1,
    textShadowColor: 'rgba(0,0,0,0.55)', textShadowOffset: { width: 0, height: 1 }, textShadowRadius: 4,
  },
  soundRow: {
    height: 20, flexDirection: 'row', alignItems: 'center', gap: 5,
    alignSelf: 'flex-start', paddingHorizontal: 7, borderRadius: RADII.pill,
    backgroundColor: 'rgba(0,0,0,0.3)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.14)',
  },
  soundText: { fontSize: 12, fontFamily: FONT.medium, color: `${ON_DARK}D9`, flexShrink: 1 },

  topBar: { position: 'absolute', top: 0, left: 0, right: 0, paddingHorizontal: 10, paddingBottom: 4 },
  topRow: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  // `position: 'relative'` (RN's default) is what makes buyerTabSwitcherWrap
  // below — an absolutely positioned overlay — center on *this* row instead
  // of some other ancestor.
  buyerTopRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: TOP_TABS_ROW_HEIGHT, gap: 2 },
  // 24pt icon, tight box (touch target comes from the 5pt hitSlop on every
  // button above, same pattern as the rest of this row) — sized to match
  // the icons exactly so the per-cluster width math in the PR description
  // (icons + topRowIconGap) is exact, not padded by an oversized button box.
  // 44pt tall (V8) — the full row height — so every icon's vertical touch
  // target is 44 without hitSlop.
  buyerTopIconBtn: { width: 24, height: TOP_TABS_ROW_HEIGHT, alignItems: 'center', justifyContent: 'center' },
  // Full 44x44 touch target — used by the creator-profile-videos player's
  // simpler back/cart top bar (isCreatorFeed), distinct from the compact
  // buyer Threads Home top row above which needs to fit more controls.
  buyerTopBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  // flexShrink: 0 — the LIVE+cart cluster (left) and search cluster
  // (right) must never shrink or get squeezed out of the row by the
  // center tabs; only the tabs (buyerTabSwitcherWrap/SegmentedControl)
  // are allowed to shrink under Dynamic Type or a narrow screen.
  buyerTopCluster: { flexDirection: 'row', alignItems: 'center', flexShrink: 0 },
  // Absolutely centered on the row (left:0/right:0), not a flex sibling of
  // the icon clusters: those two clusters are different widths (2 icons
  // left, 1 right), so centering the tabs in the flex space *between* them
  // would put the tabs' true center off the screen's actual center by half
  // that width difference — which is what caused the ~180-vs-195 mismatch
  // this fixes. box-none so its empty left/right margin never intercepts
  // taps meant for the clusters underneath.
  buyerTabSwitcherWrap: {
    position: 'absolute', left: 0, right: 0, top: 0, bottom: 0,
    alignItems: 'center', justifyContent: 'center',
    // Hard backstop: even with SegmentedControl's own flexShrink/
    // maxFontSizeMultiplier caps, this keeps an inflated "Following |
    // Threads" label from ever rendering past its own left/right bounds
    // (topRowSideGuard) and overlapping the LIVE or search/cart icons,
    // which sit outside this wrap entirely and are unaffected by it.
    overflow: 'hidden',
  },
  // The badge stays inside the cart's own box, now beside LIVE instead of
  // against the right safe-area edge.
  buyerCartBadge: { top: -4, right: 0 },
  // Same shadow as the rail's icons (RightActionRail's iconShadow) — the
  // top-row search icon sits directly on video with nothing behind it, so
  // it needs the same legibility treatment.
  topRowIconShadow: {
    textShadowColor: 'rgba(0,0,0,0.5)', textShadowOffset: { width: 0, height: 1 }, textShadowRadius: 2,
  },
  topAvatarBtn: { width: 34, height: 34, alignItems: 'center', justifyContent: 'center' },
  topAvatar: { width: 26, height: 26, borderRadius: 13, alignItems: 'center', justifyContent: 'center' },
  unreadDot: { position: 'absolute', top: 4, right: 4, width: 9, height: 9, borderRadius: 4.5, backgroundColor: RED, borderWidth: crispPx(1.5), borderColor: BG },
  topIconBtn: { width: 34, height: 34, alignItems: 'center', justifyContent: 'center' },
  cartHeaderBtn: { width: 34, height: 34, alignItems: 'center', justifyContent: 'center' },
  // Fixed white/black regardless of the active theme's accent color — this
  // is the one small monochrome badge every buyer surface shares, not a
  // themed accent chip.
  cartCountBadge: {
    position: 'absolute', top: 1, right: -1, minWidth: 16, height: 16,
    borderRadius: RADII.pill, paddingHorizontal: 4, alignItems: 'center', justifyContent: 'center',
    borderWidth: crispPx(1.5), borderColor: BG, backgroundColor: '#FFFFFF',
  },
  cartCountText: { fontSize: 11, lineHeight: 12, fontFamily: FONT.bold, color: '#000000', ...TABULAR_NUMS },
  findFriendsBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 4,
    paddingHorizontal: 18, paddingVertical: 10, borderRadius: radius.md,
    borderWidth: 1, borderColor: 'rgba(255,255,255,0.24)',
  },
  findFriendsBtnText: { fontSize: FS.sm, fontFamily: FONT.semibold, color: FG },
  topTitle: { flex: 1, textAlign: 'center', fontSize: FS.base, fontFamily: FONT.bold, color: '#FFFFFF' },
  creatorTitle: {
    flex: 1, textAlign: 'center', fontSize: FS.base, fontFamily: FONT.semibold, color: ON_DARK,
    textShadowColor: 'rgba(0,0,0,0.55)', textShadowOffset: { width: 0, height: 1 }, textShadowRadius: 2,
  },
  creatorRetry: {
    minHeight: 44, minWidth: 140, paddingHorizontal: SP.lg, borderRadius: radius.md,
    borderWidth: 1, borderColor: BORDER, alignItems: 'center', justifyContent: 'center',
  },
  creatorRetryText: { fontFamily: FONT.semibold, fontSize: FS.sm, color: FG },
  feedTabs: { alignSelf: 'center', flexDirection: 'row', gap: 22, marginTop: 0, paddingBottom: 1 },
  feedTab: { paddingHorizontal: 4, paddingVertical: 3, alignItems: 'center' },
  // A solid, pre-blended color (ON_DARK_MUTED) instead of `color: ON_DARK,
  // opacity: 0.6` — an unfocused tab's own opacity was making its text
  // subpixel-antialias against whatever's behind it rather than rendering as
  // one solid, crisp color.
  feedTabText: { color: ON_DARK_MUTED, fontFamily: FONT.semibold, fontSize: FS.xs },
  feedTabTextActive: { color: ON_DARK },
  feedTabUnderline: { height: 2, width: 22, borderRadius: 2, marginTop: 3 },

  searchRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  searchInput: {
    flex: 1, height: 40, borderRadius: 20, borderWidth: 1, borderColor: BORDER,
    backgroundColor: SURFACE, paddingHorizontal: 14, fontSize: FS.sm, fontFamily: FONT.regular, color: FG,
  },

  modalBackdrop: { flex: 1, backgroundColor: OVERLAY, justifyContent: 'flex-end' },
  repostEducationPreview: { alignItems: 'center', marginBottom: 20 },
  repostEducationPreviewMedia: {
    width: 220, height: 150, borderRadius: 16, backgroundColor: '#313136',
    overflow: 'hidden', padding: 14, justifyContent: 'flex-end',
  },
  repostEducationPreviewBadge: {
    position: 'absolute', left: 14, top: 54, flexDirection: 'row', alignItems: 'center',
    gap: 5, backgroundColor: '#FFFFFF', borderRadius: 4, paddingHorizontal: 6, paddingVertical: 4,
  },
  repostEducationPreviewAvatar: {
    width: 18, height: 18, borderRadius: 9, alignItems: 'center', justifyContent: 'center',
    backgroundColor: '#8B8B91',
  },
  repostEducationPreviewBadgeText: { color: '#151517', fontFamily: FONT.semibold, fontSize: 11 },
  repostEducationPreviewMore: { position: 'absolute', right: 15, top: 52 },
  repostEducationPreviewLines: { gap: 7, marginRight: 52 },
  repostEducationPreviewLineShort: { height: 8, width: 68, borderRadius: 4, backgroundColor: '#FFFFFF24' },
  repostEducationPreviewLineLong: { height: 8, width: 130, borderRadius: 4, backgroundColor: '#FFFFFF24' },
  repostEducationPreviewShare: { position: 'absolute', right: 16, bottom: 19 },
  repostEducationTitle: {
    color: FG, fontFamily: FONT.bold, fontSize: 28, lineHeight: 34,
    textAlign: 'center', paddingHorizontal: 12, marginBottom: 22,
  },
  repostEducationPoint: {
    flexDirection: 'row', alignItems: 'center', gap: 14,
    paddingHorizontal: 6, marginBottom: 16,
  },
  repostEducationPointText: { flex: 1, color: FG, fontFamily: FONT.regular, fontSize: 15, lineHeight: 20 },
  repostEducationPrivacy: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    gap: 7, marginTop: 1, marginBottom: 18,
  },
  repostEducationPrivacyText: { color: MUTED, fontFamily: FONT.regular, fontSize: 12 },
  commentsSheet: {
    backgroundColor: SURFACE, borderTopLeftRadius: 16, borderTopRightRadius: 16,
    paddingTop: 10, paddingHorizontal: 18,
  },
  commentsHandle: { width: 36, height: 4, borderRadius: 2, backgroundColor: BORDER, alignSelf: 'center', marginBottom: 14 },
  commentsTitle: { fontSize: FS.base, fontFamily: FONT.bold, color: FG, marginBottom: 6 },
  commentsEmpty: { fontSize: FS.sm, fontFamily: FONT.regular, color: MUTED, paddingVertical: 20, textAlign: 'center' },
  commentRow: { paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: BORDER },
  commentUser: { fontSize: FS.sm, fontFamily: FONT.bold, color: FG, marginBottom: 3 },
  commentText: { fontSize: 15, fontFamily: FONT.regular, color: FG },
  commentInputRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingTop: 14, paddingBottom: 4 },
  commentInput: {
    flex: 1, height: 44, borderRadius: 22, backgroundColor: SURFACE,
    paddingHorizontal: 16, fontSize: FS.sm, fontFamily: FONT.regular, color: FG,
  },
  commentSendBtn: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },

  notifRow: { fontSize: FS.sm, fontFamily: FONT.regular, color: FG, paddingBottom: 14 },
  feedEndTitle: { fontSize: FS.lg, fontFamily: FONT.bold, paddingHorizontal: SP.md, marginBottom: SP.md },
  // flexGrow 0 + flex-start: the row keeps its cards' own height and stays
  // vertically centered on the page instead of stretching to fill it.
  feedEndScroller: { flexGrow: 0 },
  feedEndTrack: { flexDirection: 'row', alignItems: 'flex-start', gap: 12, paddingHorizontal: SP.md },
  feedEndCard: { width: 150 },
  feedFooter: {
    width: '100%', height: 72, alignItems: 'center', justifyContent: 'center', gap: 10,
    backgroundColor: '#000000',
  },
  feedFooterText: { fontSize: FS.xs, fontFamily: FONT.medium, color: MUTED },
});

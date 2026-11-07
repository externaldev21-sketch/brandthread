import * as Haptics from 'expo-haptics';
import React, { useCallback, useState } from 'react';
import { ScrollView, View, Text, TouchableOpacity, StyleSheet, Platform } from 'react-native';

import { useColors } from '@/hooks/useColors';

import { SectionHeader } from '@/components/SectionHeader';

import { Badge } from '@/components/Badge';

import { EmptyState, IconButton } from '@/components/BrandthreadUI';

import { ScreenHeader } from '@/components/ScreenHeader';

import { Icon } from '@/components/ui/Icon';

import { useRouter, useFocusEffect } from 'expo-router';

import * as Clipboard from 'expo-clipboard';
import { FS, FONT, SP, COMP } from '@/lib/theme';

import { useApi } from '@/hooks/useApi';

import type { AdCampaign } from '@/lib/api';
import { useScrollReset } from '@/hooks/useScrollReset';

import { RetryRow } from '@/components/ui/RetryRow';

import { isPreviewDemoMode, isSellerDevPreview } from '@/lib/devPreview';
import { demoAdCampaign } from '@/lib/demoAdCampaign';

import { ListRow } from '@/components/ui/ListRow';

import { SellerReferralRow } from '@/components/marketing/SellerReferralRow';

import { useTabBarClearance } from '@/components/buyer-nav/buyerTabBarMetrics';

import { formatCompactCount } from '@/lib/compactFormat';

import { formatMoney } from '@/lib/format';
import { plural } from '@/lib/plural';

type KlaviyoStatus = {
  connected: boolean;
  companyName?: string | null;
  emailSubscriberCount?: number;
  smsSubscriberCount?: number;
};

// Shape of GET /api/discount-codes rows: `value` is a numeric column (a
// string of dollars for 'fixed', a percent for 'percentage'), and usage is
// usesCount / maxUses — same as app/discounts.tsx's normalizeDiscount.
type DiscountCode = {
  id: string;
  code: string;
  type: 'percentage' | 'fixed' | 'free_shipping' | 'free_item';
  value: number;
  usesCount: number;
  maxUses?: number | null;
  expiresAt?: string | null;
};

function normalizeDiscount(raw: any): DiscountCode {
  return {
    id: String(raw.id),
    code: raw.code,
    type: raw.type,
    value: Number(raw.value) || 0,
    usesCount: raw.usesCount ?? 0,
    maxUses: raw.maxUses ?? null,
    expiresAt: raw.expiresAt ?? null,
  };
}

type ReferralStats = {
  total: number;
  pointsEarned: number;
  earnedCents: number;
};

const formatCount = formatCompactCount;

function campaignStatusVariant(s: AdCampaign['status']) {
  if (s === 'active') return 'success';
  if (s === 'pending_payment' || s === 'paused') return 'info';
  if (s === 'failed' || s === 'cancelled') return 'warning';
  return 'default';
}

function campaignStatusLabel(s: AdCampaign['status']) {
  if (s === 'pending_payment') return 'pending payment';
  return s;
}

/** Paid campaigns (running or finished) open their results; drafts reopen the editor. */
function campaignHasResults(s: AdCampaign['status']) {
  return s === 'active' || s === 'paused' || s === 'completed';
}

function discountValueLabel(d: DiscountCode) {
  if (d.type === 'percentage') return `${d.value}% off`;
  if (d.type === 'fixed') return `${formatMoney(Math.round(d.value * 100))} off`;
  if (d.type === 'free_shipping') return 'Free shipping';
  return 'Free item';
}

function discountExpiryLabel(d: DiscountCode) {
  if (!d.expiresAt) return 'No expiry';
  const date = new Date(d.expiresAt);
  return `${date < new Date() ? 'Expired' : 'Expires'} ${date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`;
}

export default function MarketingScreen() {
  const scrollResetRef = useScrollReset<ScrollView>();
  const colors = useColors();
  const router = useRouter();
  const api = useApi();
  const [klaviyo, setKlaviyo] = useState<KlaviyoStatus | null>(null);
  const [campaigns, setCampaigns] = useState<AdCampaign[]>([]);
  const [campaignsError, setCampaignsError] = useState(false);
  const [discounts, setDiscounts] = useState<DiscountCode[]>([]);
  const [discountsError, setDiscountsError] = useState(false);
  const [referrals, setReferrals] = useState<ReferralStats | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const retryAll = useCallback(() => setReloadToken((n) => n + 1), []);

  // Content ends above the floating tab bar (shared app-wide rule).
  const tabBarClearance = useTabBarClearance(2);

  useFocusEffect(
    useCallback(() => {
      let cancelled = false;
      api.integrations.klaviyoStatus()
        .then((res) => { if (!cancelled) setKlaviyo(res); })
        .catch(() => { if (!cancelled) setKlaviyo({ connected: false }); });
      api.adCampaigns.list()
        .then((res) => { if (!cancelled) { setCampaigns(Array.isArray(res?.campaigns) ? res.campaigns : []); setCampaignsError(false); } })
        // A failed fetch on a real, authenticated account must never
        // collapse into "No campaigns yet" — that reads as a real,
        // permanent empty state instead of a retryable outage. But a dev
        // web preview has no real signed-in account behind it at all, so a
        // 401/404 there is expected and benign, not a genuine failure —
        // show the normal empty state instead of an error banner.
        .catch(() => {
          if (cancelled) return;
          // Demo preview: one paid campaign caught mid-delivery (lib/demoAdCampaign).
          setCampaigns(isPreviewDemoMode() ? [demoAdCampaign()] : []);
          setCampaignsError(!isSellerDevPreview());
        });
      api.discountCodes.list()
        .then((res) => { if (!cancelled) { setDiscounts(Array.isArray(res) ? res.map(normalizeDiscount) : []); setDiscountsError(false); } })
        .catch(() => { if (!cancelled) { setDiscounts([]); setDiscountsError(!isSellerDevPreview()); } });
      api.referrals.stats()
        .then((res) => { if (!cancelled) setReferrals({ total: res.total ?? 0, pointsEarned: res.pointsEarned ?? 0, earnedCents: res.earnedCents ?? 0 }); })
        .catch(() => { if (!cancelled) setReferrals(null); });
      return () => { cancelled = true; };
    }, [api, reloadToken]),
  );

  // Brief "copied" check on the tapped row so the copy isn't silent.
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  const copyDiscountCode = useCallback(async (code: string) => {
    await Clipboard.setStringAsync(code);
    setCopiedCode(code);
    setTimeout(() => setCopiedCode((cur) => (cur === code ? null : cur)), 1500);
  }, []);

  return (
    <View style={{ flex: 1 }}>
    <ScreenHeader
      title="Marketing"
      onBack={() => router.push('/(tabs)/more' as never)}
      actions={[{
        icon: 'bar-chart-2',
        accessibilityLabel: 'View analytics',
        onPress: () => { router.push('/(tabs)/analytics' as never); },
      }]}
    />
    <ScrollView
      ref={scrollResetRef}
      style={[styles.container, { backgroundColor: 'transparent' }]}
      contentContainerStyle={{ paddingTop: 16, paddingBottom: tabBarClearance, paddingHorizontal: 16 }}
      showsVerticalScrollIndicator={false}
    >
      {/* Stats Row — flat, no card/border boxes; a single hairline divider
          under the row and a hairline between the two chips is the only
          separation (Dev's standing "no grey boxes" rule). */}
      <View style={[styles.statsRow, { borderBottomColor: colors.border }]}>
        {[
          { label: 'Email subscribers', value: klaviyo == null ? '—' : klaviyo.connected ? formatCount(klaviyo.emailSubscriberCount ?? 0) : '—', icon: 'mail' as const },
          { label: 'SMS subscribers', value: klaviyo == null ? '—' : klaviyo.connected ? formatCount(klaviyo.smsSubscriberCount ?? 0) : '—', icon: 'message-square' as const },
        ].map((s, i) => (
          <View key={s.label} style={[styles.statChip, i > 0 && { borderLeftWidth: StyleSheet.hairlineWidth, borderLeftColor: colors.border }]}>
            <Icon name={s.icon} size={14} color={colors.primary} />
            <Text style={[styles.statVal, { color: colors.foreground }]}>{s.value}</Text>
            <Text style={[styles.statLabel, { color: colors.mutedForeground }]}>{s.label}</Text>
          </View>
        ))}
      </View>

      {/* Connect Klaviyo */}
      <TouchableOpacity
        style={[styles.klaviyoBtn, { backgroundColor: klaviyo?.connected ? colors.card : colors.primary, borderColor: colors.border, borderWidth: klaviyo?.connected ? 1 : 0 }]}
        activeOpacity={0.85}
        accessibilityRole="button"
        onPress={() => {
          router.push('/integrations/klaviyo' as never);
        }}
      >
        <Icon name={klaviyo?.connected ? 'check-circle' : 'zap'} size={16} color={klaviyo?.connected ? colors.success : colors.primaryForeground} />
        <Text style={[styles.klaviyoText, { color: klaviyo?.connected ? colors.foreground : colors.primaryForeground }]}>
          {klaviyo?.connected ? `Klaviyo connected${klaviyo.companyName ? ` · ${klaviyo.companyName}` : ''}` : 'Connect Klaviyo for email and SMS'}
        </Text>
      </TouchableOpacity>

      {/* Campaigns */}
      <SectionHeader
        title="Campaigns"
        action={campaigns.length > 0 ? 'New' : undefined}
        actionAccessibilityLabel="New campaign"
        onAction={() => { router.push('/design-campaign' as never); }}
      />
      {campaignsError ? (
        <View style={styles.emptyFlat}>
          <RetryRow label="Couldn't load campaigns" onRetry={retryAll} />
        </View>
      ) : campaigns.length === 0 ? (
        <EmptyState
          compact
          icon="tv"
          title="No campaigns yet"
          description="Create an ad to put your products in front of new buyers."
          style={styles.emptyFlat}
          action={{ label: 'Create a campaign', icon: 'plus', onPress: () => {
            router.push('/design-campaign' as never);
          } }}
        />
      ) : (
        <View style={[styles.section, { backgroundColor: colors.card, borderColor: colors.border }]}>
          {campaigns.map((c, i) => (
            <TouchableOpacity
              key={c.id}
              activeOpacity={0.8}
              onPress={() => router.push((campaignHasResults(c.status)
                ? `/ad-campaign-results?campaignId=${encodeURIComponent(c.id)}`
                : `/design-campaign?campaignId=${encodeURIComponent(c.id)}`) as never)}
              accessibilityRole="button"
              accessibilityLabel={`${c.headline?.trim() || 'Untitled campaign'}, ${campaignStatusLabel(c.status)}`}
              style={[styles.campaignRow, i > 0 && { borderTopWidth: 1, borderTopColor: colors.border }]}
            >
              <View style={[styles.campaignIcon, { backgroundColor: colors.accent }]}>
                <Icon name="tv" size={16} color={colors.primary} />
              </View>
              <View style={styles.campaignInfo}>
                <Text style={[styles.campaignName, { color: colors.foreground }]} numberOfLines={1}>
                  {c.headline?.trim() || 'Untitled campaign'}
                </Text>
                <View style={styles.campaignMeta}>
                  <Badge label={campaignStatusLabel(c.status)} variant={campaignStatusVariant(c.status) as any} />
                </View>
              </View>
              {campaignHasResults(c.status) ? (
                <Text style={[styles.campaignStat, { color: colors.mutedForeground }]}>
                  <Text style={[styles.campaignRevenue, { color: colors.primary }]}>{formatMoney(c.results?.spentCents ?? c.spentCents ?? 0)}</Text>
                  {` of ${formatMoney(c.budgetCents)}`}
                </Text>
              ) : (
                <Text style={[styles.campaignRevenue, { color: colors.primary }]}>{formatMoney(c.budgetCents)}</Text>
              )}
            </TouchableOpacity>
          ))}
        </View>
      )}

      {/* Discount Codes */}
      <SectionHeader
        title="Discount codes"
        action={discounts.length > 0 ? 'New' : undefined}
        actionAccessibilityLabel="New discount code"
        onAction={() => { router.push('/discounts' as never); }}
      />
      {discountsError ? (
        <View style={styles.emptyFlat}>
          <RetryRow label="Couldn't load discount codes" onRetry={retryAll} />
        </View>
      ) : discounts.length === 0 ? (
        <EmptyState
          compact
          icon="percent"
          title="No discount codes yet"
          description="Codes give buyers a reason to check out now instead of later."
          style={styles.emptyFlat}
          action={{ label: 'Create a discount', icon: 'plus', onPress: () => {
            router.push('/discounts' as never);
          } }}
        />
      ) : (
        <View style={[styles.section, { backgroundColor: colors.card, borderColor: colors.border }]}>
          {discounts.slice(0, 5).map((d, i) => (
            <View key={d.id} style={[styles.discountRow, i > 0 && { borderTopWidth: 1, borderTopColor: colors.border }]}>
              <View style={[styles.codeWrap, { backgroundColor: colors.accent }]}>
                <Text style={[styles.code, { color: colors.primary }]}>{d.code}</Text>
              </View>
              <View style={styles.discountInfo}>
                <Text style={[styles.discountType, { color: colors.foreground }]}>{discountValueLabel(d)}</Text>
                <Text style={[styles.discountMeta, { color: colors.mutedForeground }]}>
                  {plural(d.usesCount, 'use')}{d.maxUses != null ? ` / ${d.maxUses}` : ''} · {discountExpiryLabel(d)}
                </Text>
              </View>
              <TouchableOpacity
                onPress={() => copyDiscountCode(d.code)}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel={copiedCode === d.code ? `Code ${d.code} copied` : `Copy code ${d.code}`}
              >
                <Icon name="copy" size={15} color={colors.mutedForeground} />
              </TouchableOpacity>
            </View>
          ))}
        </View>
      )}

      {/* Referral */}
      <SectionHeader title="Referral program" />
      <TouchableOpacity
        activeOpacity={0.85}
        onPress={() => { router.push('/buyer-invite' as never); }}
        style={[styles.referralCard, { backgroundColor: colors.card, borderColor: colors.primary }]}
      >
        <Icon name="share-2" size={24} color={colors.primary} />
        <View style={{ flex: 1 }}>
          <Text style={[styles.referralTitle, { color: colors.foreground }]}>Invite and earn</Text>
          <Text style={[styles.referralSub, { color: colors.mutedForeground }]}>
            {referrals == null
              ? 'Invite friends to Brandthread'
              : referrals.total > 0
                ? `${referrals.total} ${referrals.total === 1 ? 'referral' : 'referrals'} · ${referrals.pointsEarned} pts${referrals.earnedCents > 0 ? ` · ${formatMoney(referrals.earnedCents)} Thread Cash` : ''} earned`
                : 'No referrals yet'}
          </Text>
        </View>
        <Icon name="chevron-right" size={16} color={colors.primary} />
      </TouchableOpacity>

      {/* Growth: tracked links, link in bio, store pixels */}
      <SectionHeader title="Growth" />
      {/* ListRow has no side padding of its own; the card supplies it so the
          icon tiles clear the rounded, clipped edge. */}
      <View style={{ borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.card, overflow: 'hidden', paddingHorizontal: SP.md }}>
        <ListRow icon="link" title="Links" subtitle="Trackable links with clicks and sales" chevron onPress={() => router.push('/growth-links' as never)} />
        <ListRow icon="user" title="Link in bio" subtitle="Your shareable page" chevron onPress={() => router.push('/link-in-bio' as never)} />
        <ListRow icon="activity" title="Pixels" subtitle="Meta and TikTok" chevron onPress={() => router.push('/store-pixels' as never)} />
        <SellerReferralRow />
        <ListRow icon="rss" title="Product feed" subtitle="Instagram, Facebook and TikTok catalogs" chevron onPress={() => router.push('/product-feed' as never)} />
        <ListRow icon="grid" title="QR sticker" subtitle="Print for pop-ups" chevron onPress={() => router.push('/store-qr-sticker' as never)} />
      </View>

      {/* Email campaigns — list capture from the store site + campaign composer */}
      <SectionHeader title="Email" />
      <TouchableOpacity
        activeOpacity={0.85}
        onPress={() => { router.push('/email-campaigns' as never); }}
        accessibilityRole="button"
        accessibilityLabel="Email campaigns and audience"
        style={[styles.referralCard, { backgroundColor: colors.card, borderColor: colors.border }]}
      >
        <Icon name="mail" size={24} color={colors.foreground} />
        <View style={{ flex: 1 }}>
          <Text style={[styles.referralTitle, { color: colors.foreground }]}>Email campaigns</Text>
          <Text style={[styles.referralSub, { color: colors.mutedForeground }]}>Grow your list and send to subscribers</Text>
        </View>
        <Icon name="chevron-right" size={16} color={colors.mutedForeground} />
      </TouchableOpacity>

      {/* Follower push + giveaways */}
      <SectionHeader title="Reach your followers" />
      <TouchableOpacity
        activeOpacity={0.85}
        onPress={() => { router.push('/seller-push-broadcast' as never); }}
        style={[styles.referralCard, { backgroundColor: colors.card, borderColor: colors.border }]}
        accessibilityRole="button"
        accessibilityLabel="Follower push"
      >
        <Icon name="bell" size={24} color={colors.foreground} />
        <View style={{ flex: 1 }}>
          <Text style={[styles.referralTitle, { color: colors.foreground }]}>Follower push</Text>
          <Text style={[styles.referralSub, { color: colors.mutedForeground }]}>One push to your followers per day</Text>
        </View>
        <Icon name="chevron-right" size={16} color={colors.mutedForeground} />
      </TouchableOpacity>
      <TouchableOpacity
        activeOpacity={0.85}
        onPress={() => { router.push('/seller-giveaways' as never); }}
        style={[styles.referralCard, { backgroundColor: colors.card, borderColor: colors.border }]}
        accessibilityRole="button"
        accessibilityLabel="Giveaways"
      >
        <Icon name="gift" size={24} color={colors.foreground} />
        <View style={{ flex: 1 }}>
          <Text style={[styles.referralTitle, { color: colors.foreground }]}>Giveaways</Text>
          <Text style={[styles.referralSub, { color: colors.mutedForeground }]}>Follow and comment to enter</Text>
        </View>
        <Icon name="chevron-right" size={16} color={colors.mutedForeground} />
      </TouchableOpacity>
    </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  headerIconBtn: { width: COMP.iconBtn, height: COMP.iconBtn, alignItems: 'center', justifyContent: 'center' },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: SP.sm, marginBottom: SP.xs, minHeight: COMP.headerH },
  pageTitle: { fontSize: FS.xl, fontFamily: FONT.bold, letterSpacing: -0.3, marginBottom: 2 },
  pageSubtitle: { fontSize: FS.xs, fontFamily: FONT.medium, marginBottom: 20 },
  statsRow: { flexDirection: 'row', paddingBottom: SP.md, marginBottom: 24, borderBottomWidth: StyleSheet.hairlineWidth },
  statChip: { flex: 1, paddingVertical: 12, alignItems: 'center', gap: 4, minHeight: COMP.minTouchTarget },
  statVal: { fontSize: FS.base, fontFamily: FONT.bold },
  statLabel: { fontSize: FS.xs, fontFamily: FONT.regular },
  klaviyoBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, borderRadius: 12, paddingVertical: 14, marginBottom: 24, minHeight: COMP.buttonH },
  klaviyoText: { fontSize: FS.sm, fontFamily: FONT.semibold, textAlign: 'center' },
  section: { borderRadius: 12, borderWidth: 1, marginBottom: 24 },
  emptyFlat: { marginBottom: 24 },
  emptyText: { fontSize: FS.sm, fontFamily: FONT.regular },
  campaignRow: { flexDirection: 'row', alignItems: 'center', padding: 14, gap: 12, minHeight: COMP.minTouchTarget },
  campaignIcon: { width: 36, height: 36, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  campaignInfo: { flex: 1, gap: 4 },
  campaignName: { fontSize: FS.sm, fontFamily: FONT.semibold },
  campaignMeta: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  campaignStat: { fontSize: FS.xs, fontFamily: FONT.regular },
  campaignRevenue: { fontSize: FS.sm, fontFamily: FONT.bold, fontVariant: ['tabular-nums'] },
  discountRow: { flexDirection: 'row', alignItems: 'center', padding: 14, gap: 12 },
  codeWrap: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 8 },
  code: { fontSize: FS.meta, fontFamily: FONT.bold },
  discountInfo: { flex: 1 },
  discountType: { fontSize: FS.sm, fontFamily: FONT.semibold },
  discountMeta: { fontSize: FS.xs, fontFamily: FONT.regular, marginTop: 2 },
  postRow: { flexDirection: 'row', alignItems: 'center', padding: 14, gap: 10 },
  dayBadge: { width: 36, height: 36, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  dayText: { fontSize: FS.xs, fontFamily: FONT.bold },
  postInfo: { flex: 1 },
  postText: { fontSize: FS.sm, fontFamily: FONT.medium },
  postPlatform: { fontSize: FS.xs, fontFamily: FONT.regular, marginTop: 2 },
  autoRow: { flexDirection: 'row', alignItems: 'center', padding: 14, gap: 12 },
  autoInfo: { flex: 1 },
  autoName: { fontSize: FS.sm, fontFamily: FONT.semibold },
  autoTrigger: { fontSize: FS.xs, fontFamily: FONT.regular, marginTop: 2 },
  referralCard: { flexDirection: 'row', alignItems: 'center', borderRadius: 12, padding: 16, borderWidth: 1, gap: 14, marginBottom: 24 },
  referralTitle: { fontSize: FS.sm, fontFamily: FONT.semibold },
  referralSub: { fontSize: FS.meta, fontFamily: FONT.regular, marginTop: 2 },
});

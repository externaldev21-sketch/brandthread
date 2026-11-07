import { friendlyError } from '@/lib/friendlyError';
/**
 * Giveaway entry page (buyer / shared link). Mobbin reference: Sweatcoin prize
 * screen, "How does it work?" numbered steps with a bottom CTA.
 * Entries are derived server-side from real follows + comments; this screen
 * only shows status and sends people to the follow / comment actions.
 */
import React, { useCallback, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { Icon } from '@/components/ui/Icon';
import { RetryRow } from '@/components/ui/RetryRow';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useApi } from '@/lib/api';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/ui/Button';
import { FONT, FS, SP } from '@/lib/theme';
import { formatDay, timeLeft } from '@/lib/sellerEngagement';
import { useSignInGate } from '@/hooks/useSignInGate';

import { PLATFORM_SPONSOR_DISCLAIMER } from '@/lib/giveawayDisclaimer';

export default function GiveawayScreen() {
  const { code } = useLocalSearchParams<{ code: string }>();
  const api = useApi();
  const router = useRouter();
  const c = useColors();
  const insets = useSafeAreaInsets();
  const [g, setG] = useState<any>(null);
  const [failed, setFailed] = useState<null | 'missing' | 'error'>(null);
  const [reload, setReload] = useState(0);
  const [rules, setRules] = useState(false);
  const [shippingAddress, setShippingAddress] = useState<Record<string, string>>({
    name: '', line1: '', line2: '', city: '', region: '', postalCode: '', country: '',
  });
  const [claimBusy, setClaimBusy] = useState(false);
  const [claimError, setClaimError] = useState<string | null>(null);
  const addressRefs = React.useRef<Record<string, TextInput | null>>({});
  const requiredAddressFields = ['name', 'line1', 'city', 'region', 'postalCode', 'country'];
  const claimPrize = async () => {
    if (!code || claimBusy) return;
    const missing = requiredAddressFields.find(field => !shippingAddress[field]?.trim());
    if (missing) { addressRefs.current[missing]?.focus(); return; }
    setClaimBusy(true); setClaimError(null);
    try {
      const result = await api.giveaways.claim(code, shippingAddress);
      setG((previous: any) => previous ? { ...previous, yourPrize: { ...previous.yourPrize, claimedAt: result.claimedAt } } : previous);
      setShippingAddress({ name: '', line1: '', line2: '', city: '', region: '', postalCode: '', country: '' });
    } catch (error: any) {
      setClaimError(friendlyError(error, "Couldn't claim your prize. Please try again."));
    } finally { setClaimBusy(false); }
  };
  const { isSignedIn, goToSignIn } = useSignInGate();

  useFocusEffect(useCallback(() => {
    let cancelled = false;
    api.giveaways.get(String(code)).then((r) => { if (!cancelled) { setG(r); setFailed(null); } })
      .catch((e: any) => { if (!cancelled) setFailed(e?.status === 404 ? 'missing' : 'error'); });
    return () => { cancelled = true; };
  }, [api, code, reload]));

  if (failed) return (
    <View style={{ flex: 1, backgroundColor: c.background }}>
      <ScreenHeader title="Giveaway" />
      {failed === 'missing'
        ? <Text style={[styles.note, { color: c.mutedForeground, padding: SP.md }]}>This giveaway isn't available.</Text>
        : <View style={{ padding: SP.md }}><RetryRow label="Couldn't load this giveaway" onRetry={() => { setFailed(null); setReload((n) => n + 1); }} /></View>}
    </View>
  );
  if (!g) return <View style={{ flex: 1, backgroundColor: c.background }}><ScreenHeader title="Giveaway" /><ActivityIndicator color={c.foreground} style={{ marginTop: 40 }} /></View>;

  const me = g.me;
  const live = g.phase === 'live';
  const steps = [
    { label: `Follow ${g.seller.name}`, done: !!me?.followed },
    ...(g.requiresComment ? [{ label: 'Comment on the featured post', done: !!me?.commented }] : []),
    { label: g.winnerCount === 1 ? '1 winner is drawn at random' : `${g.winnerCount} winners are drawn at random`, done: g.phase === 'drawn' },
  ];
  const openSeller = () => router.push(`/buyer-other-profile?userId=${encodeURIComponent(g.seller.id)}` as never);
  const openPost = () => router.push(`/buyer-post-comments?postId=${encodeURIComponent(g.postId)}` as never);
  // Signed out (a shared /g/ link): the page is readable; entering needs an
  // account, so the CTA is the sign-in gate, which returns here afterwards
  // (useSignInGate passes this path as `returnTo`) (BT-319). The seller
  // preview counts as signed in, so it never shows this button.
  const cta = !live ? null : !me ? (isSignedIn ? null : { label: 'Sign in to enter', onPress: goToSignIn })
    : !me.followed ? { label: `Follow ${g.seller.name}`, onPress: openSeller }
    : g.requiresComment && !me.commented ? { label: 'Comment to enter', onPress: openPost }
    : null;

  return (
    <View style={{ flex: 1, backgroundColor: c.background }}>
      <ScreenHeader title="Giveaway" />
      <ScrollView keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets contentContainerStyle={{ padding: SP.md, paddingBottom: insets.bottom + 140 }}>
        <Text style={[styles.meta, { color: c.mutedForeground }]}>
          {g.phase === 'live' ? timeLeft(g.endsAt) : g.phase === 'drawn' ? 'Winners drawn' : g.phase === 'upcoming' ? `Starts ${formatDay(g.startsAt)}` : 'Ended'} · {g.winnerCount === 1 ? '1 winner' : `${g.winnerCount} winners`}
        </Text>
        <Text style={[styles.title, { color: c.foreground }]}>{g.title}</Text>
        <Text style={[styles.prize, { color: c.foreground }]}>{g.prizeText}</Text>
        <Text style={[styles.note, { color: c.mutedForeground }]}>Hosted by {g.seller.name}. No purchase necessary.</Text>
        {/* App Store 5.3.3 / Google Play contest policy (QA-0100). */}
        <Text style={[styles.note, { color: c.mutedForeground }]}>{PLATFORM_SPONSOR_DISCLAIMER}</Text>

        {g.youWon ? (
          <View style={[styles.banner, { borderColor: c.border }]}>
            <Icon name="award" size={18} color={c.foreground} />
            <Text style={[styles.note, { color: c.foreground, flex: 1 }]}>
              {g.yourPrize?.claimedAt ? `You won. ${g.seller.name} has your shipping address.`
                : Date.now() >= Date.parse(g.yourPrize?.claimDeadlineAt) ? 'You won, but the claim deadline has passed.'
                : `You won. Add your shipping address below by ${new Date(g.yourPrize?.claimDeadlineAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true })} to claim your prize.`}
            </Text>
          </View>
        ) : null}

        <Text style={[styles.section, { color: c.foreground }]}>How does it work?</Text>
        {steps.map((s, i) => (
          <View key={i} style={styles.step}>
            <View style={[styles.stepDot, { borderColor: c.border, backgroundColor: s.done ? c.foreground : 'transparent' }]}>
              {s.done ? <Icon name="check" size={13} color={c.background} /> : <Text style={[styles.stepNum, { color: c.foreground }]}>{i + 1}</Text>}
            </View>
            <Text style={[styles.stepText, { color: c.foreground }]}>{s.label}</Text>
          </View>
        ))}

        {me && live ? (
          <Text style={[styles.note, { color: c.mutedForeground, marginTop: SP.sm }]}>
            {me.eligible ? "You're entered." : me.excludedReason === 'blocked' || me.excludedReason === 'seller' ? "You can't enter this giveaway." : 'Finish the steps above to be entered.'}
          </Text>
        ) : !me && live ? (
          <Text style={[styles.note, { color: c.mutedForeground, marginTop: SP.sm }]}>
            {g.isOwner ? "This is your giveaway, so you can't enter it." : 'Sign in to enter this giveaway.'}
          </Text>
        ) : null}

        {g.youWon && g.yourPrize ? (
          <View testID="giveaway-prize-claim">
            <Text style={[styles.section, { color: c.foreground }]}>Claim prize</Text>
            {g.yourPrize.claimedAt ? <Text style={[styles.note, { color: c.foreground }]}>Prize claimed. The seller has your shipping address.</Text>
              : Date.now() >= new Date(g.yourPrize.claimDeadlineAt).getTime()
                ? <Text style={[styles.note, { color: c.mutedForeground }]}>The claim deadline has passed.</Text>
                : <>
                  <Text style={[styles.note, { color: c.mutedForeground }]}>Add your shipping address by {new Date(g.yourPrize.claimDeadlineAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true })}.</Text>
                  {([
                    ['name', 'Full name'], ['line1', 'Street address'], ['line2', 'Apartment or unit (optional)'],
                    ['city', 'City'], ['region', 'State or region'], ['postalCode', 'Postal code'], ['country', 'Country code (e.g. US)'],
                  ] as const).map(([field, label]) => <TextInput
                    key={field} accessibilityLabel={label} placeholder={label} placeholderTextColor={c.mutedForeground}
                    ref={input => { addressRefs.current[field] = input; }}
                    testID={`prize-address-${field}`} value={shippingAddress[field]}
                    onChangeText={value => setShippingAddress(previous => ({ ...previous, [field]: value }))}
                    autoCapitalize={field === 'country' ? 'characters' : 'words'}
                    maxLength={field === 'country' ? 2 : field === 'postalCode' ? 20 : 200}
                    returnKeyType={field === 'country' ? 'done' : 'next'}
                    onSubmitEditing={() => {
                      if (field === 'country') { void claimPrize(); return; }
                      const fields = ['name', 'line1', 'line2', 'city', 'region', 'postalCode', 'country'];
                      addressRefs.current[fields[fields.indexOf(field) + 1]]?.focus();
                    }}
                    style={{ color: c.foreground, borderBottomColor: c.border, borderBottomWidth: StyleSheet.hairlineWidth, paddingVertical: SP.sm, fontFamily: FONT.regular, fontSize: FS.base }}
                  />)}
                  {claimError ? <Text accessibilityRole="alert" style={[styles.note, { color: c.foreground }]}>{claimError}</Text> : null}
                  <Button label="Claim prize" loading={claimBusy} disabled={claimBusy || requiredAddressFields.some(field => !shippingAddress[field]?.trim())}
                    onPress={claimPrize} />
                </>}
          </View>
        ) : null}
        {g.winners.length > 0 ? (
          <>
            <Text style={[styles.section, { color: c.foreground }]}>Winners</Text>
            {g.winners.map((w: any, i: number) => <Text key={i} style={[styles.note, { color: c.foreground }]}>{w.name}{w.handle ? ` · @${w.handle}` : ''}</Text>)}
          </>
        ) : null}

        {cta ? <View style={{ marginTop: SP.lg }}><Button label={cta.label} fullWidth onPress={cta.onPress} /></View> : null}
        <Button label={rules ? 'Hide official rules' : 'Official rules'} variant="tertiary" onPress={() => setRules((v) => !v)} />
        {rules ? <Text style={[styles.note, { color: c.mutedForeground }]}>{g.rulesText}</Text> : null}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  meta: { fontSize: FS.meta, fontFamily: FONT.medium, marginBottom: 8 },
  title: { fontSize: FS.xxl, fontFamily: FONT.bold, lineHeight: 34 },
  prize: { fontSize: FS.base, fontFamily: FONT.semibold, marginTop: 8, marginBottom: 4 },
  note: { fontSize: FS.sm, fontFamily: FONT.regular, lineHeight: 18 },
  section: { fontSize: FS.base, fontFamily: FONT.bold, marginTop: SP.lg, marginBottom: SP.sm },
  step: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10 },
  stepDot: { width: 28, height: 28, borderRadius: 14, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  stepNum: { fontSize: FS.xs, fontFamily: FONT.bold },
  stepText: { flex: 1, fontSize: FS.sm, fontFamily: FONT.medium },
  banner: { flexDirection: 'row', gap: 10, alignItems: 'center', borderWidth: 1, borderRadius: 12, padding: 14, marginTop: SP.md },
});

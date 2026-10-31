/**
 * Custom bid — Whatnot's "Custom" sheet: the piece and current price at the
 * top, the red countdown, a − / amount / + stepper on the bid ladder, and one
 * submit button. (Whatnot's auto "Max bid" is not included.)
 *
 * Every real bid (quick or custom) goes through this sheet: eligibility is
 * checked server-side and the buyer must tick the charge disclosure for the
 * exact amount — viewing the sheet is never consent.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { Button } from '@/components/ui/Button';
import { useAppTheme } from '@/contexts/AppThemeContext';
import { FONT, FS, SP } from '@/lib/theme';
import { TABULAR_NUMS } from '@/constants/typography';
import { useAuctionClock } from '@/lib/live/useAuctionClock';
import {
  auctionRemainingMs, bidConsentText, canPlaceBid, eligibilityFix, eligibilityMessage, formatAuctionClock, formatBid,
  nextBidAbove, prevBid, type EligibilityState, type LiveAuction,
} from '@/lib/live/liveAuction';
import { LIVE_RED } from './LiveAvatarRing';

export function LiveAuctionBidSheet({ auction, receivedAt, visible, onClose, onSubmit, eligibility, onRefreshEligibility }: {
  auction: LiveAuction; receivedAt: number; visible: boolean; onClose: () => void;
  onSubmit: (amountCents: number, consentedAmountCents: number | null) => Promise<string | null>;
  eligibility: EligibilityState;
  onRefreshEligibility: () => void;
}) {
  const router = useRouter();
  const [consented, setConsented] = useState<number | null>(null);
  const { theme } = useAppTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const min = auction.nextMinBidCents;
  const [amount, setAmount] = useState(min);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const now = useAuctionClock(visible && auction.status === 'open', 250);
  const left = auction.status === 'open' ? auctionRemainingMs(auction, receivedAt, now) : 0;

  // Someone outbid: the floor moved up under the stepper.
  useEffect(() => { setAmount(a => (a < min ? min : a)); }, [min]);
  useEffect(() => { if (visible) { setAmount(min); setError(''); setConsented(null); onRefreshEligibility(); } }, [visible]); // eslint-disable-line react-hooks/exhaustive-deps

  const fix = eligibility.kind === 'ready' ? eligibilityFix(eligibility.value.code) : null;

  async function submit() {
    setBusy(true);
    setError('');
    const message = await onSubmit(amount, consented);
    setBusy(false);
    if (message) setError(message);
    else onClose();
  }

  return (
    <BottomSheet visible={visible} onClose={onClose} testID="live-auction-bid-sheet">
      <View style={{ paddingHorizontal: SP.md, paddingTop: SP.xs }}>
      <View style={styles.head}>
        <Text style={styles.title} numberOfLines={2}>{auction.productName}</Text>
        <Text style={[styles.current, TABULAR_NUMS]}>{formatBid(auction.currentBidCents ?? auction.startingBidCents)}</Text>
      </View>
      <Text style={[styles.clock, TABULAR_NUMS]}>{formatAuctionClock(left)}</Text>
      <View style={styles.stepper}>
        <Pressable
          onPress={() => setAmount(a => prevBid(a, min))}
          disabled={amount <= min}
          style={[styles.step, amount <= min && styles.stepDisabled]}
          accessibilityRole="button"
          accessibilityLabel="Lower bid"
          testID="live-auction-bid-minus"
        >
          <Feather name="minus" size={22} color={theme.text} />
        </Pressable>
        <Text style={[styles.amount, TABULAR_NUMS]} accessibilityLiveRegion="polite">{formatBid(amount)}</Text>
        <Pressable
          onPress={() => setAmount(a => nextBidAbove(a))}
          style={[styles.step, styles.stepPlus]}
          accessibilityRole="button"
          accessibilityLabel="Raise bid"
          testID="live-auction-bid-plus"
        >
          <Feather name="plus" size={22} color={theme.onAccent} />
        </Pressable>
      </View>
      {eligibility.kind === 'checking' || eligibility.kind === 'idle' ? (
        <Text style={styles.note} testID="live-auction-elig-checking">Checking your card and shipping address…</Text>
      ) : eligibility.kind === 'error' ? (
        <View style={styles.block} testID="live-auction-elig-error">
          <Text style={styles.note}>{eligibility.message}</Text>
          <Button label="Try again" variant="secondary" size="small" onPress={onRefreshEligibility} fullWidth testID="live-auction-elig-retry" />
        </View>
      ) : !eligibility.value.eligible ? (
        <View style={styles.block} testID="live-auction-elig-blocked">
          <Text style={styles.note}>{eligibilityMessage(eligibility.value)}</Text>
          {fix ? (
            <Button label={fix.label} variant="secondary" size="small" fullWidth testID="live-auction-elig-fix"
              onPress={() => { onClose(); router.push(fix.href as never); }} />
          ) : null}
        </View>
      ) : (
        <Pressable
          onPress={() => setConsented(c => (c === amount ? null : amount))}
          style={styles.consent}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: consented === amount }}
          testID="live-auction-bid-consent"
        >
          <Feather name={consented === amount ? 'check-square' : 'square'} size={20} color={theme.text} />
          <Text style={styles.consentText}>{bidConsentText(amount)}</Text>
        </Pressable>
      )}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <Button label={`Bid ${formatBid(amount)}`} onPress={() => void submit()} loading={busy}
        disabled={auction.status !== 'open' || !canPlaceBid(eligibility, consented, amount)} fullWidth testID="live-auction-bid-submit" />
      </View>
    </BottomSheet>
  );
}

function makeStyles(theme: ReturnType<typeof useAppTheme>['theme']) {
  return StyleSheet.create({
    head: { flexDirection: 'row', alignItems: 'flex-start', gap: SP.sm },
    title: { flex: 1, fontFamily: FONT.bold, fontSize: FS.base, color: theme.text },
    current: { fontFamily: FONT.bold, fontSize: FS.base, color: theme.text },
    clock: { alignSelf: 'center', marginTop: SP.md, fontFamily: FONT.bold, fontSize: FS.sm, color: LIVE_RED },
    stepper: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginVertical: SP.lg },
    step: { width: 48, height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center', backgroundColor: theme.cardElevated },
    stepPlus: { backgroundColor: theme.accent },
    stepDisabled: { opacity: 0.4 },
    amount: { fontFamily: FONT.bold, fontSize: 40, color: theme.text }, // type-exempt: hero money figure, display size
    note: { fontFamily: FONT.regular, fontSize: FS.sm, color: theme.muted, textAlign: 'center', marginBottom: SP.sm },
    block: { gap: SP.sm, marginBottom: SP.md },
    consent: { flexDirection: 'row', alignItems: 'flex-start', gap: SP.sm, marginBottom: SP.md },
    consentText: { flex: 1, fontFamily: FONT.regular, fontSize: FS.sm, color: theme.text },
    error: { fontFamily: FONT.regular, fontSize: FS.sm, color: theme.text, textAlign: 'center', marginBottom: SP.sm },
  });
}

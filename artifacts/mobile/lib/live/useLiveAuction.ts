/**
 * The auction shown in a live (Whatnot-style bottom card).
 *
 *  - buyer-live.tsx feeds socket events in (`handleEvent`) and polls only as
 *    a backfill; app/live.tsx has no socket, so it polls while the page is
 *    visible (`poll: true`).
 *  - `demo` (web preview `&demo=1` only) runs a local auction with a few
 *    scripted bidders so the card, the custom-bid sheet and the win state are
 *    reviewable without a backend. Never used for a real account.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { apiErrorMessage } from '@/lib/safety';
import { fetchActiveAuction, fetchAuctionEligibility, placeLiveBid } from '@/services/liveAuctionsService';
import { canPlaceBid, newerAuction, nextBidAbove, withViewer, type EligibilityState, type LiveAuction } from './liveAuction';

const POLL_MS = 1500;

export interface LiveAuctionState {
  auction: LiveAuction | null;
  /** Device time the current snapshot arrived (pairs with auction.serverNow). */
  receivedAt: number;
  /** `consentedAmountCents` must equal the amount the buyer explicitly confirmed. */
  bid: (amountCents: number, consentedAmountCents: number | null) => Promise<string | null>;
  /** Server bidding eligibility for the current account (never cached across accounts). */
  eligibility: EligibilityState;
  refreshEligibility: () => void;
  handleEvent: (event: { type: string; auction?: LiveAuction }) => void;
  refresh: () => void;
}

export function useLiveAuction(streamId: string | null | undefined, opts: {
  enabled: boolean; viewerId?: string | null; poll?: boolean; demo?: { productName: string; imageUri?: string | null; priceCents: number } | null;
}): LiveAuctionState {
  const { enabled, viewerId, poll = false } = opts;
  // Callers build `demo` inline; key it by content so a re-render doesn't restart the demo.
  const demoKey = opts.demo ? `${opts.demo.productName}|${opts.demo.priceCents}|${opts.demo.imageUri ?? ''}` : null;
  const demoInputRef = useRef(opts.demo ?? null);
  demoInputRef.current = opts.demo ?? null;
  const demo = demoKey ? demoInputRef.current : null;
  const [auction, setAuction] = useState<LiveAuction | null>(null);
  const [receivedAt, setReceivedAt] = useState(() => Date.now());
  const viewerRef = useRef(viewerId);
  viewerRef.current = viewerId;
  const streamRef = useRef(streamId);
  streamRef.current = streamId;

  // ─── Eligibility (card + address + no missed-payment block) ───────────────
  const [eligibility, setEligibility] = useState<EligibilityState>({ kind: 'idle' });
  const eligSeq = useRef(0);
  const refreshEligibility = useCallback(() => {
    const seq = ++eligSeq.current;
    if (!enabled || !streamId) { setEligibility({ kind: 'idle' }); return; }
    if (demo) { setEligibility({ kind: 'ready', value: { eligible: true, code: null, message: null, blockedUntil: null } }); return; }
    if (!viewerId) { setEligibility({ kind: 'error', message: 'Sign in to bid.' }); return; }
    setEligibility({ kind: 'checking' });
    const forViewer = viewerId;
    fetchAuctionEligibility(streamId)
      .then(value => {
        if (seq !== eligSeq.current || viewerRef.current !== forViewer || streamRef.current !== streamId) return;
        setEligibility({ kind: 'ready', value });
      })
      .catch(e => {
        if (seq !== eligSeq.current) return;
        setEligibility({ kind: 'error', message: apiErrorMessage(e, 'Couldn’t check if you can bid. Try again.') });
      });
  }, [demoKey, enabled, streamId, viewerId]); // eslint-disable-line react-hooks/exhaustive-deps
  // Account / stream change: drop the old identity's answer immediately.
  useEffect(() => { refreshEligibility(); }, [refreshEligibility]);
  // Coming back from the card / address screens, or the app foreground.
  const refreshEligRef = useRef(refreshEligibility);
  refreshEligRef.current = refreshEligibility;
  useFocusEffect(useCallback(() => { refreshEligRef.current(); }, []));
  useEffect(() => {
    const sub = AppState.addEventListener('change', st => { if (st === 'active') refreshEligRef.current(); });
    return () => sub.remove();
  }, []);

  const accept = useCallback((next: LiveAuction | null) => {
    setAuction(prev => {
      const merged = newerAuction(prev, next ? withViewer(next, viewerRef.current) : null);
      if (merged !== prev) setReceivedAt(Date.now());
      return merged;
    });
  }, []);

  const refresh = useCallback(() => {
    if (!enabled || !streamId || demo) return;
    fetchActiveAuction(streamId)
      .then(r => {
        // The pager moved on to another stream while this was in flight.
        if (streamRef.current !== streamId) return;
        accept(r.enabled ? r.auction : null);
      })
      .catch(() => {});
  }, [accept, demoKey, enabled, streamId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setAuction(null);
    void viewerId; // re-derive viewer fields from a fresh snapshot on account change
    if (!enabled || !streamId || demo) return undefined;
    refresh();
    if (!poll) return undefined;
    const t = setInterval(refresh, POLL_MS);
    return () => clearInterval(t);
  }, [demoKey, enabled, poll, refresh, streamId, viewerId]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleEvent = useCallback((event: { type: string; auction?: LiveAuction }) => {
    if (event.type === 'auction_payment_updated') { refresh(); return; }
    if (!enabled || !event.auction) return;
    if (event.type === 'auction_started' || event.type === 'auction_bid' || event.type === 'auction_ended') accept(event.auction);
  }, [accept, enabled, refresh]);

  // ─── Demo (preview only) ───────────────────────────────────────────────────
  const demoRef = useRef<LiveAuction | null>(null);
  useEffect(() => {
    const demo = demoInputRef.current;
    if (!enabled || !demoKey || !demo) return undefined;
    const startedAt = Date.now();
    const a: LiveAuction = {
      id: 'preview-auction', streamId: String(streamId ?? 'preview'), sellerId: 'preview-host', productId: 'preview-product',
      variantId: null, productName: demo.productName, imageUri: demo.imageUri ?? null,
      startingBidCents: 2_000, currentBidCents: 4_200, nextMinBidCents: nextBidAbove(4_200), incrementCents: 200, bidCount: 7,
      leaderUserId: 'preview-bidder', leaderName: 'noor.k', suddenDeath: false,
      endsAt: new Date(startedAt + 24_000).toISOString(), serverNow: new Date(startedAt).toISOString(),
      status: 'open', winnerName: null,
    };
    demoRef.current = a;
    setReceivedAt(startedAt);
    setAuction(withViewer(a, viewerRef.current ?? 'preview-you'));
    const settle = setInterval(() => {
      const cur = demoRef.current;
      if (!cur || cur.status !== 'open' || Date.parse(cur.endsAt) > Date.now()) return;
      const done: LiveAuction = { ...cur, status: 'sold', winnerName: cur.leaderName, serverNow: new Date().toISOString() };
      demoRef.current = done;
      setReceivedAt(Date.now());
      setAuction(withViewer(done, viewerRef.current ?? 'preview-you'));
    }, 250);
    return () => clearInterval(settle);
  }, [demoKey, enabled, streamId]);

  const eligRef = useRef(eligibility);
  eligRef.current = eligibility;
  const bid = useCallback(async (amountCents: number, consentedAmountCents: number | null): Promise<string | null> => {
    if (!auction || !streamId) return null;
    // No implicit consent and no bid on a stale / failed eligibility check.
    if (!canPlaceBid(eligRef.current, consentedAmountCents, amountCents)) {
      return consentedAmountCents === amountCents ? 'Checking if you can bid. Try again in a moment.' : 'Confirm your bid first.';
    }
    const forViewer = viewerRef.current;
    if (demo) {
      const cur = demoRef.current;
      if (!cur || cur.status !== 'open') return 'This auction has ended.';
      if (amountCents < cur.nextMinBidCents) return 'Someone bid first. Bid again.';
      const now = Date.now();
      const endsAt = Math.max(Date.parse(cur.endsAt), now + 10_000);
      const next: LiveAuction = {
        ...cur, currentBidCents: amountCents, nextMinBidCents: nextBidAbove(amountCents), bidCount: cur.bidCount + 1,
        leaderUserId: viewerRef.current ?? 'preview-you', leaderName: 'you', endsAt: new Date(endsAt).toISOString(), serverNow: new Date(now).toISOString(),
      };
      demoRef.current = next;
      setReceivedAt(now);
      setAuction(withViewer(next, viewerRef.current ?? 'preview-you'));
      return null;
    }
    try {
      const next = await placeLiveBid(streamId, auction.id, amountCents);
      if (viewerRef.current === forViewer) accept(next);
      return null;
    } catch (e) {
      refresh();
      // placeBid enforces eligibility too; re-check so the sheet shows the fix.
      refreshEligibility();
      return apiErrorMessage(e, 'Your bid didn’t go through. Try again.');
    }
  }, [accept, auction, demoKey, refresh, refreshEligibility, streamId]); // eslint-disable-line react-hooks/exhaustive-deps

  return { auction, receivedAt, bid, handleEvent, refresh, eligibility, refreshEligibility };
}

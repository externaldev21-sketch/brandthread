/**
 * Live auctions — client types + pure helpers (unit-tested in
 * tests/live-auction.test.ts). Mirrors the server's increment ladder
 * (api-server lib/liveAuctionRules.ts) so the "Bid: $X" button shows the next
 * valid bid; the server stays the only authority.
 */

export interface LiveAuction {
  id: string;
  streamId: string;
  sellerId: string;
  productId: string;
  variantId: string | null;
  productName: string;
  imageUri: string | null;
  startingBidCents: number;
  currentBidCents: number | null;
  nextMinBidCents: number;
  incrementCents: number;
  bidCount: number;
  leaderUserId: string | null;
  leaderName: string | null;
  suddenDeath: boolean;
  /** ISO. */
  endsAt: string;
  /** ISO server clock when this snapshot was made (corrects device clock skew). */
  serverNow: string;
  status: 'open' | 'sold' | 'unsold' | 'cancelled';
  winnerName: string | null;
  youAreLeading?: boolean;
  youWon?: boolean;
  payable?: boolean;
  paid?: boolean;
  isHost?: boolean;
  /** Current winner (changes when a missed payment promotes the runner-up). */
  winnerUserId?: string | null;
  /** ISO deadline for the current winner's payment. */
  payBy?: string | null;
  paymentStatus?: AuctionPaymentStatus;
  /** 0 = original winner, >0 = runner-up offer at their own bid. */
  offerNumber?: number;
}

export type AuctionPaymentStatus = 'pending' | 'charging' | 'paid' | 'checkout_required';

export type AuctionEligibilityCode = 'AUCTION_CARD_REQUIRED' | 'AUCTION_ADDRESS_REQUIRED' | 'AUCTION_UNPAID_WIN';

export interface AuctionEligibility {
  eligible: boolean;
  code: AuctionEligibilityCode | null;
  message: string | null;
  blockedUntil: string | null;
}

/** Client-side view of the eligibility check (server stays authoritative). */
export type EligibilityState =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; value: AuctionEligibility };

/** Where a blocked bidder fixes things; null when nothing in-app fixes it. */
export function eligibilityFix(code: AuctionEligibilityCode | null): { label: string; href: string } | null {
  if (code === 'AUCTION_CARD_REQUIRED') return { label: 'Add a card', href: '/buyer-payment-methods' };
  if (code === 'AUCTION_ADDRESS_REQUIRED') return { label: 'Add shipping address', href: '/buyer-addresses' };
  return null;
}

export function eligibilityMessage(e: AuctionEligibility): string | null {
  if (e.eligible) return null;
  if (e.message) return e.message;
  if (e.code === 'AUCTION_CARD_REQUIRED') return 'Save a card to bid. Winning bids are charged to it automatically.';
  if (e.code === 'AUCTION_ADDRESS_REQUIRED') return 'Save a valid shipping address to bid.';
  if (e.code === 'AUCTION_UNPAID_WIN') {
    const until = e.blockedUntil ? Date.parse(e.blockedUntil) : NaN;
    return Number.isFinite(until)
      ? `Bidding is paused until ${new Date(until).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} after a missed auction payment.`
      : 'Bidding is paused after a missed auction payment.';
  }
  return 'You can’t bid right now.';
}

/** A bid may be sent only with an eligible check AND explicit consent for this amount. */
export function canPlaceBid(state: EligibilityState, consentedAmountCents: number | null, amountCents: number): boolean {
  return state.kind === 'ready' && state.value.eligible && consentedAmountCents === amountCents;
}

/** The disclosure shown (and agreed to) before every bid. */
export function bidConsentText(amountCents: number): string {
  return `If you win, ${formatBid(amountCents)} plus shipping and tax is charged automatically to your saved card. `
    + 'If that charge fails you’ll get a checkout link with a payment deadline; missing it pauses bidding for 30 days. '
    + 'Bids are binding.';
}

export type WinnerState =
  | { kind: 'none' }
  | { kind: 'processing'; offer: boolean }
  | { kind: 'paid'; offer: boolean }
  | { kind: 'checkout'; offer: boolean; payBy: string | null }
  | { kind: 'expired'; offer: boolean };

/** Payment state for the viewer's win, judged on the server clock (`serverNowMs`). */
export function winnerState(a: LiveAuction, serverNowMs: number): WinnerState {
  if (a.status !== 'sold' || !a.youWon) return { kind: 'none' };
  const offer = (a.offerNumber ?? 0) > 0;
  if (a.paid || a.paymentStatus === 'paid') return { kind: 'paid', offer };
  const due = a.payBy ? Date.parse(a.payBy) : NaN;
  if (Number.isFinite(due) && serverNowMs >= due) return { kind: 'expired', offer };
  if (a.paymentStatus === 'pending' || a.paymentStatus === 'charging') return { kind: 'processing', offer };
  if (a.paymentStatus === 'checkout_required' || a.payable) return { kind: 'checkout', offer, payBy: a.payBy ?? null };
  return { kind: 'processing', offer };
}

/** "Pay by 3:40 PM" style deadline. */
export function formatPayBy(iso: string | null): string | null {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return null;
  return new Date(t).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export const AUCTION_DURATIONS = [10, 15, 30, 60] as const;

export function minIncrementCents(currentCents: number): number {
  if (currentCents < 2_000) return 100;
  if (currentCents < 10_000) return 200;
  if (currentCents < 50_000) return 500;
  if (currentCents < 100_000) return 1_000;
  return 2_500;
}

/** Next valid bid for a given current price (custom-bid stepper "+"). */
export function nextBidAbove(currentCents: number): number {
  return currentCents + minIncrementCents(currentCents);
}

/** Previous stepper value, never below the minimum valid bid. */
export function prevBid(valueCents: number, minCents: number): number {
  if (valueCents <= minCents) return minCents;
  let v = minCents;
  while (nextBidAbove(v) < valueCents) v = nextBidAbove(v);
  return v;
}

/**
 * Milliseconds left on the auction, using the server's clock at snapshot time
 * plus how long ago (device time) the snapshot arrived.
 */
export function auctionRemainingMs(a: Pick<LiveAuction, 'endsAt' | 'serverNow'>, receivedAtMs: number, nowMs: number): number {
  const end = Date.parse(a.endsAt);
  const serverNow = Date.parse(a.serverNow);
  if (!Number.isFinite(end) || !Number.isFinite(serverNow)) return 0;
  return Math.max(0, end - (serverNow + (nowMs - receivedAtMs)));
}

/** Whatnot shows the clock as 00:07. */
export function formatAuctionClock(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/** "$12" for whole dollars, "$12.50" otherwise (bid buttons). */
export function formatBid(cents: number): string {
  const digits = cents % 100 === 0 ? 0 : 2;
  return `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

/** The line above the product row identifies the leading bidder or winner. */
export function auctionStatusLine(a: LiveAuction): string | null {
  if (a.status === 'open') {
    if (a.youAreLeading) return 'Your bid is leading';
    return a.leaderName ? `${a.leaderName} is leading` : null;
  }
  if (a.status === 'sold') {
    if (a.youWon) return (a.offerNumber ?? 0) > 0 ? 'Second-chance offer for you' : 'Auction won';
    return `${a.winnerName ?? 'Someone'} won`;
  }
  if (a.status === 'unsold') return 'No bids';
  return null;
}

/**
 * Keeps the newest snapshot of an auction (socket events and polls can arrive
 * out of order). `serverNow` orders snapshots, so an older one can never
 * restore a former winner / payable / paid state after a runner-up promotion.
 */
export function newerAuction(prev: LiveAuction | null, next: LiveAuction | null): LiveAuction | null {
  if (!next) return null;
  if (!prev || prev.id !== next.id) return next;
  const pt = Date.parse(prev.serverNow);
  const nt = Date.parse(next.serverNow);
  if (Number.isFinite(pt) && Number.isFinite(nt) && nt !== pt) {
    if (nt < pt) return prev;
  } else {
    const rank = (a: LiveAuction) => (a.status === 'open' ? 0 : 1);
    if (rank(next) < rank(prev)) return prev;
    if (rank(next) === rank(prev) && next.bidCount < prev.bidCount) return prev;
  }
  // `payable` / `paid` only come from GET; carry them only for the same winner + offer.
  const sameWinner = (next.winnerUserId ?? null) === (prev.winnerUserId ?? null) && (next.offerNumber ?? 0) === (prev.offerNumber ?? 0);
  if (!sameWinner) return next;
  return { ...next, payable: next.payable ?? prev.payable, paid: next.paid ?? prev.paid };
}

/**
 * Socket events carry no viewer-specific fields; derive them from the
 * viewer's id. Winner is `winnerUserId` when the server sends it (promotion
 * moves it), else the final leader. Payable only while checkout is the
 * fallback and the deadline hasn't passed on the server clock.
 */
export function withViewer(a: LiveAuction, viewerId: string | null | undefined): LiveAuction {
  const me = !!viewerId && a.leaderUserId === viewerId;
  const winner = a.winnerUserId !== undefined ? a.winnerUserId : a.leaderUserId;
  const youWon = a.status === 'sold' && !!viewerId && winner === viewerId;
  let payable = false;
  if (youWon && !a.paid && a.paymentStatus !== 'paid') {
    const due = a.payBy ? Date.parse(a.payBy) : NaN;
    const expired = Number.isFinite(due) && Date.parse(a.serverNow) >= due;
    if (!expired) {
      payable = a.paymentStatus === undefined ? (a.payable ?? true)
        : a.paymentStatus === 'checkout_required' && a.payable !== false;
    }
  }
  return {
    ...a,
    youAreLeading: a.status === 'open' && me,
    youWon,
    payable,
    isHost: !!viewerId && a.sellerId === viewerId,
  };
}

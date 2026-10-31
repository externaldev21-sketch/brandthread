import { describe, expect, it } from 'vitest';
import {
  canPlaceBid, eligibilityFix, eligibilityMessage, newerAuction, winnerState, withViewer, type LiveAuction,
} from '@/lib/live/liveAuction';

const sold: LiveAuction = {
  id: 'a1', streamId: 's1', sellerId: 'host', productId: 'p1', variantId: null, productName: 'Coat', imageUri: null,
  startingBidCents: 500, currentBidCents: 1_200, nextMinBidCents: 1_300, incrementCents: 100, bidCount: 3,
  leaderUserId: 'ana', leaderName: 'ana', suddenDeath: false, endsAt: '2026-10-13T12:00:10.000Z',
  serverNow: '2026-10-13T12:00:20.000Z', status: 'sold', winnerName: 'ana',
  winnerUserId: 'ana', payBy: '2026-10-13T13:00:00.000Z', paymentStatus: 'checkout_required', offerNumber: 0, payable: true,
};
const ok = { kind: 'ready' as const, value: { eligible: true, code: null, message: null, blockedUntil: null } };

describe('bid consent + eligibility', () => {
  it('needs eligible check and consent for the exact amount', () => {
    expect(canPlaceBid(ok, 1_300, 1_300)).toBe(true);
    expect(canPlaceBid(ok, null, 1_300)).toBe(false);
    expect(canPlaceBid(ok, 1_300, 1_400)).toBe(false);
    expect(canPlaceBid({ kind: 'checking' }, 1_300, 1_300)).toBe(false);
    expect(canPlaceBid({ kind: 'error', message: 'x' }, 1_300, 1_300)).toBe(false);
    expect(canPlaceBid({ kind: 'ready', value: { eligible: false, code: 'AUCTION_CARD_REQUIRED', message: null, blockedUntil: null } }, 1_300, 1_300)).toBe(false);
  });
  it('links card/address fixes and explains blocks', () => {
    expect(eligibilityFix('AUCTION_CARD_REQUIRED')?.href).toBe('/buyer-payment-methods');
    expect(eligibilityFix('AUCTION_ADDRESS_REQUIRED')?.href).toBe('/buyer-addresses');
    expect(eligibilityFix('AUCTION_UNPAID_WIN')).toBeNull();
    expect(eligibilityMessage({ eligible: false, code: 'AUCTION_UNPAID_WIN', message: null, blockedUntil: null })).toMatch(/paused/);
  });
});

describe('winner payment state', () => {
  const t = (iso: string) => Date.parse(iso);
  it('checkout fallback before deadline, expired after', () => {
    const a = withViewer(sold, 'ana');
    expect(a.payable).toBe(true);
    expect(winnerState(a, t('2026-10-13T12:30:00Z')).kind).toBe('checkout');
    expect(winnerState(a, t('2026-10-13T13:00:01Z')).kind).toBe('expired');
  });
  it('auto charge processing and paid are not payable', () => {
    expect(withViewer({ ...sold, paymentStatus: 'charging' }, 'ana').payable).toBe(false);
    expect(winnerState(withViewer({ ...sold, paymentStatus: 'pending' }, 'ana'), 0).kind).toBe('processing');
    expect(winnerState(withViewer({ ...sold, paymentStatus: 'paid' }, 'ana'), 0).kind).toBe('paid');
  });
  it('expired snapshot is not payable', () => {
    expect(withViewer({ ...sold, serverNow: '2026-10-13T13:00:00.000Z' }, 'ana').payable).toBe(false);
  });
  it('runner-up offer is labelled as an offer for the promoted viewer only', () => {
    const promoted = { ...sold, winnerUserId: 'noor', offerNumber: 1, serverNow: '2026-10-13T13:00:05.000Z' };
    expect(winnerState(withViewer(promoted, 'noor'), 0)).toMatchObject({ kind: 'checkout', offer: true });
    expect(withViewer(promoted, 'ana').youWon).toBe(false);
  });
  it('older snapshots cannot restore the former winner after promotion', () => {
    const promoted = withViewer({ ...sold, winnerUserId: 'noor', offerNumber: 1, payable: false, serverNow: '2026-10-13T13:00:05.000Z' }, 'ana');
    const stale = withViewer(sold, 'ana');
    const merged = newerAuction(promoted, stale)!;
    expect(merged.winnerUserId).toBe('noor');
    expect(merged.youWon).toBe(false);
    expect(merged.payable).toBe(false);
  });
  it('does not carry payable/paid across a winner change', () => {
    const prev = { ...withViewer(sold, 'ana'), paid: true };
    const next = { ...sold, winnerUserId: 'noor', offerNumber: 1, serverNow: '2026-10-13T13:00:05.000Z', payable: undefined, paid: undefined };
    expect(newerAuction(prev, next)!.paid).toBeUndefined();
  });
});

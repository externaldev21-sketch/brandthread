import { describe, expect, it } from 'vitest';
import { BUYER_PROTECTION_TITLE, buyerProtectionLines } from '../content/buyerProtection';

describe('checkout information', () => {
  it('describes checkout without promising a Brandthread guarantee', () => {
    expect(BUYER_PROTECTION_TITLE).toBe('Secure checkout');
  });
  it('always supplies the exact approved regular-order copy', () => {
    const lines = buyerProtectionLines();
    expect(lines).toEqual([
      'You pay through Brandthread, and your card details go to Stripe, never the seller.',
      "Returns and cancellations follow the seller's policy, shown on their store.",
      "If you and the seller can't sort out a problem, Brandthread support will review it.",
    ]);
    expect(lines.every(line => line.trim().length > 0 && !line.includes('['))).toBe(true);
  });
  it('adds the held-funds/refund disclosure only for preorders and drops', () => {
    const regular = buyerProtectionLines();
    const preorder = buyerProtectionLines({ preorder: true });
    expect(preorder).toEqual([...regular, "Your payment is held until the seller ships. If the drop is cancelled or doesn't ship by its deadline, you're refunded automatically."]);
    expect(regular.join(' ')).not.toContain('refunded automatically');
    expect(buyerProtectionLines({ preorder: false })).toEqual(regular);
  });
});

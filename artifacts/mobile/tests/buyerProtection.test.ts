import { describe, expect, it } from 'vitest';
import { BUYER_PROTECTION_TITLE, buyerProtectionLines } from '../content/buyerProtection';

describe('checkout information', () => {
  it('describes checkout without promising a Brandthread guarantee', () => {
    expect(BUYER_PROTECTION_TITLE).toBe('Secure checkout');
  });
  it('preserves checkout information before the delivery exception', () => {
    const lines = buyerProtectionLines();
    expect(lines.slice(0, 3)).toEqual([
      'You pay through Brandthread, and your card details go to Stripe, never the seller.',
      "Returns and cancellations follow the seller's policy, shown on their store.",
      "If you and the seller can't sort out a problem, Brandthread support will review it.",
    ]);
    expect(lines.every(line => line.trim().length > 0 && !line.includes('['))).toBe(true);
  });
  it('adds the held-funds/refund disclosure only for preorders and drops', () => {
    const regular = buyerProtectionLines();
    const preorder = buyerProtectionLines({ preorder: true });
    expect(preorder).toEqual([...regular, "Your payment is held until 3 days after carrier-confirmed or buyer-confirmed delivery, as long as there is no open return or chargeback. Adding tracking alone does not release payment. If the drop is cancelled or doesn't ship by its deadline, you're refunded automatically."]);
    expect(regular.join(' ')).not.toContain('Your payment is held');
    expect(buyerProtectionLines({ preorder: false })).toEqual(regular);
  });
  it.each([false, true])('never promises payout on shipment (preorder=%s)', preorder => {
    expect(buyerProtectionLines({ preorder }).join(' ')).not.toMatch(/held until (?:the seller ships|ship(?:ping|ment))|released (?:on|upon) (?:shipping|tracking)/i);
  });
  it.each([false, true])('explains the moving-parcel exception before purchase (preorder=%s)', preorder => {
    const copy = buyerProtectionLines({ preorder }).join(' ');
    expect(copy).toContain('"Order not received"');
    expect(copy).toContain('A missing delivery scan alone does not automatically refund');
    expect(copy).toContain('still in transit or out for delivery');
    expect(copy).toContain('original item deadline gets one five-day extension, not five days from your claim');
    expect(copy).toContain('You and the seller are notified');
    expect(copy).toContain('delivery failure or return to sender during the extension');
    expect(copy).toContain('without waiting for the extension to end');
    expect(copy).toContain('refunded automatically if still undelivered after the extended deadline, even if the claim has closed');
  });
});

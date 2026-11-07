import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { remainingReturnQuantity, returnSteps, returnSubmitError } from '../lib/returns';

describe('Batch I buyer returns', () => {
  it.each([400, 403, 404, 422, 500])('shows server text for HTTP %i in both envelopes', status => {
    for (const error of ['A clear server message', { message: 'A clear server message' }]) {
      expect(returnSubmitError({ status, body: JSON.stringify({ error }) })).toEqual({
        message: 'A clear server message', alreadyExists: false,
      });
    }
  });
  it('only blames the connection when no HTTP response exists', () => {
    expect(returnSubmitError(new Error('fetch failed')).message).toContain('connection');
    expect(returnSubmitError({ status: 500 }).message).not.toContain('connection');
  });
  it('shows the prepaid return instructions before the refund step', () => {
    const steps = returnSteps({ status: 'approved', createdAt: '2026-03-04', updatedAt: '2026-03-05', refundOnScan: true });
    expect(steps.find(step => step.state === 'current')?.label).toBe('Send it back with the prepaid label');
    expect(steps.at(-1)).toMatchObject({ label: 'Refund when it reaches the seller', state: 'upcoming' });
  });
  it('does not offer fully returned units', () => {
    expect(remainingReturnQuantity({ lineItemId: 'line', quantity: 2 }, [{
      orderId: 'order', status: 'refunded', requestedItems: [{ lineItemId: 'line', quantity: 2 }],
    }], 'order')).toBe(0);
    const screen = readFileSync(new URL('../app/buyer-return-request.tsx', import.meta.url), 'utf8');
    expect(screen).toContain(".filter(item => (availableQuantities[item.lineItemId ?? ''] ?? 0) > 0)");
    expect(screen).toContain('Everything in this order has already been returned.');
    expect(screen).toContain('order?.returnWindow');
    expect(screen).not.toContain('30-day return window');
    const orderScreen = readFileSync(new URL('../app/buyer-order-detail.tsx', import.meta.url), 'utf8');
    expect(orderScreen).toContain('returnWindow:      row.returnWindow');
    expect(orderScreen).toContain('order.returnWindow?.eligible');
  });
});

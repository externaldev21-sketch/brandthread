import { describe, expect, it } from 'vitest';
import { receivedPaymentsTotal } from './utils';

describe('payout received total', () => {
  it('counts a payment once across confirmation, webhook and transfer records', () => {
    expect(receivedPaymentsTotal([
      { id: 'confirmation', sampleOrderId: 'order-1', type: 'payment_received', amountCents: 8000 },
      { id: 'webhook', sampleOrderId: 'order-1', type: 'payment_received', amountCents: 8000 },
      { id: 'transfer', sampleOrderId: 'order-1', type: 'transfer_paid', amountCents: 8000 },
      { id: 'other', sampleOrderId: 'order-2', type: 'payment_received', amountCents: 2000 },
      { id: 'reversal', sampleOrderId: 'order-1', type: 'payment_reversed', amountCents: 1000 },
      { id: 'pending', sampleOrderId: 'order-3', type: 'payment_processing', amountCents: 5000 },
      { id: 'failed', sampleOrderId: 'order-4', type: 'payment_failed', amountCents: 5000 },
    ])).toBe(9000);
  });
  it('does not collapse separate payments without an order ID', () => {
    expect(receivedPaymentsTotal([
      { id: 'one', type: 'payment_received', amountCents: 100 },
      { id: 'two', type: 'payment_received', amountCents: 200 },
    ])).toBe(300);
  });
});

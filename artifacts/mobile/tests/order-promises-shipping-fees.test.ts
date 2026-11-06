import { describe, expect, it } from 'vitest';
import { isOrderLate, LATE_AFTER_MS } from '../lib/orderLate';
import { buildOrderFeeBreakdown, orderFeeColumnsFromApi } from '../lib/orderFeeBreakdown';
import { readFileSync } from 'node:fs';

const order = { status: 'new' as const, paymentStatus: 'paid' as const, createdAt: '2026-01-01T12:00:00Z' };
describe('promised preorder shipping', () => {
  it('does not apply the 48-hour rule to a preorder', () => {
    expect(isOrderLate({ ...order, isPreOrder: true, preOrderEstShipDate: '2026-02-01' }, new Date('2026-01-20'))).toBe(false);
    expect(isOrderLate({ ...order, isPreOrder: true }, new Date('2026-01-20'))).toBe(false);
  });
  it('uses the end of a date-only shipping day in local time', () => {
    const preorder = { ...order, isPreOrder: true, preOrderEstShipDate: '2026-02-01' };
    expect(isOrderLate(preorder, new Date(2026, 1, 1, 23, 59, 59, 999))).toBe(false);
    expect(isOrderLate(preorder, new Date(2026, 1, 2))).toBe(true);
  });
  it('recognizes legacy nested promises and respects shipment/payment state', () => {
    const preorder = { ...order, preOrder: { estimatedShipDate: '2026-02-01' } };
    expect(isOrderLate(preorder, new Date('2026-01-20'))).toBe(false);
    expect(isOrderLate({ ...preorder, shipments: [{ trackingNumber: 'TRACK' }] }, new Date('2026-03-01'))).toBe(false);
    expect(isOrderLate({ ...preorder, paymentStatus: 'pending' }, new Date('2026-03-01'))).toBe(false);
  });
  it('preserves the regular order threshold', () => {
    expect(isOrderLate(order, Date.parse(order.createdAt) + LATE_AFTER_MS)).toBe(false);
    expect(isOrderLate(order, Date.parse(order.createdAt) + LATE_AFTER_MS + 1)).toBe(true);
  });
});
describe('shipping-inclusive fee labels', () => {
  it('uses discounted merchandise plus shipping before trying historical bases', () => {
    const c = orderFeeColumnsFromApi({
      totalCents: 10000, subtotalCents: 10000, discountAmountCents: 1000, shippingCents: 1000,
      platformFeeCents: 500, fundsState: 'held',
    });
    expect(buildOrderFeeBreakdown(c, null)?.lines.find(l => l.key === 'platform_fee')?.label).toBe('Platform fee (5%)');
  });
  it('includes shipping without subtracting the Thread Cash portion of discounts', () => {
    const c = orderFeeColumnsFromApi({
      totalCents: 11000, subtotalCents: 10000, discountAmountCents: 1000, threadCashAppliedCents: 1000,
      shippingCents: 1000, platformFeeCents: 550, fundsState: 'held',
    });
    expect(buildOrderFeeBreakdown(c, null)?.lines.find(l => l.key === 'platform_fee')?.label).toBe('Platform fee (5%)');
  });
  it('the seller order list passes the full mapped preorder metadata', () => {
    const service = readFileSync(new URL('../services/orderService.ts', import.meta.url), 'utf8');
    const screen = readFileSync(new URL('../app/(tabs)/orders.tsx', import.meta.url), 'utf8');
    expect(service).toContain('isPreOrder:        delivery?.isPreorder');
    expect(service).toContain('preOrderEstShipDate: delivery?.promisedShipDate');
    expect(screen).toContain('late={isOrderLate(order)}');
  });
});

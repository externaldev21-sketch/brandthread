import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { groupByLocalDate } from '../lib/groupByLocalDate';
import { isOrderLate, type LateCheckOrder } from '../lib/orderLate';
import { variantStockLine } from '../lib/stockLine';

describe('resilient local date groups', () => {
  it('places invalid and missing timestamps in Earlier without dropping any items', () => {
    const items = [{ id: 1, createdAt: 'bad' }, { id: 2 }, { id: 3, createdAt: null },
      { id: 4, createdAt: '2026-10-12T12:00:00Z' }, { id: 5, createdAt: '2025-06-15T12:00:00Z' }];
    const groups = groupByLocalDate(items, new Date('2026-10-12T18:00:00Z'));
    expect(groups.at(-1)?.title).toBe('Earlier');
    expect(groups.at(-1)?.data.map(item => item.id)).toEqual([1, 2, 3]);
    expect(groups.find(group => group.data.some(item => item.id === 5))?.title).toContain('2025');
    expect(groups.flatMap(group => group.data)).toHaveLength(5);
  });
});

const paid = (date: string): LateCheckOrder => ({
  status: 'processing', paymentStatus: 'paid', createdAt: date, paidAt: date, sellerTimezone: 'America/New_York',
});
describe('two seller-local business days', () => {
  it.each([
    ['2026-10-23T14:00:00.000Z', '2026-10-27T14:00:00.000Z'],
    ['2026-10-24T14:00:00.000Z', '2026-10-27T14:00:00.000Z'],
    ['2026-03-06T15:00:00.000Z', '2026-03-10T14:00:00.000Z'],
    ['2026-10-30T14:00:00.000Z', '2026-11-03T15:00:00.000Z'],
    ['2026-10-23T01:00:00.123Z', '2026-10-27T01:00:00.123Z'],
  ])('counts from %s to %s without weekend or DST drift', (from, until) => {
    expect(isOrderLate(paid(from), Date.parse(until))).toBe(false);
    expect(isOrderLate(paid(from), Date.parse(until) + 1)).toBe(true);
  });
  it('does not mark Friday orders late on Sunday, and preserves tracked/unpaid/preorder rules', () => {
    const order = paid('2026-10-23T14:00:00Z');
    const now = Date.parse('2026-10-25T15:00:00Z');
    expect(isOrderLate(order, now)).toBe(false);
    expect(isOrderLate({ ...order, shipments: [{ trackingNumber: 'tracking' }] }, now + 10 * 86400000)).toBe(false);
    expect(isOrderLate({ ...order, paymentStatus: 'pending' }, now + 10 * 86400000)).toBe(false);
    expect(isOrderLate({ ...order, isPreOrder: true, preOrderEstShipDate: '2026-11-30' }, now)).toBe(false);
  });
});

describe('safe stock and moderation controls', () => {
  it('hides preorder and nonpositive available stock counts', () => {
    expect(variantStockLine({ isAvailable: true, inventoryQuantity: 2 }, null, true).kind).toBe('hidden');
    for (const stock of [0, -3]) expect(variantStockLine({ isAvailable: true, inventoryQuantity: stock }, null).kind).toBe('hidden');
    expect(variantStockLine({ isAvailable: false, inventoryQuantity: 0 }, null).kind).toBe('hidden');
  });
  it('offers an explicit review-rating removal action', () => {
    const source = readFileSync(new URL('../app/admin-reports.tsx', import.meta.url), 'utf8');
    expect(source).toContain("type === 'review'");
    expect(source).toContain("onPress={() => run('remove_review_rating')}");
  });
});

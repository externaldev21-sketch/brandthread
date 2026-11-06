import { describe, expect, it, vi } from 'vitest';

vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: vi.fn(), setItem: vi.fn() } }));
vi.mock('@/lib/serviceConfig', () => ({ serviceRequest: vi.fn() }));
vi.mock('@/lib/devPreview', () => ({ isSellerDevPreview: () => false, isBuyerDevPreview: () => false }));

import { mapApiBuyerOrder, mapBuyerOrderStatus } from './orderService';

describe('mapBuyerOrderStatus — buyer progress dots follow the real order state', () => {
  it('preserves the real order-line id and quantity for return requests', () => {
    const order = mapApiBuyerOrder({
      id: 'order-a', items: [{ id: 'line-a', productName: 'Tee', quantity: 3, priceCents: 1_000 }],
    });
    expect(order.lineItems[0]).toMatchObject({ lineItemId: 'line-a', quantity: 3, unitPriceCents: 1_000 });
  });
  it.each([
    ['pending', 'new'],
    ['processing', 'processing'],
    ['fulfilled', 'ready_to_ship'],
    ['label_purchasing', 'ready_to_ship'],
    ['shipped', 'shipped'],
    ['delivered', 'delivered'],
    ['cancelled', 'cancelled'],
    ['refund_pending', 'refunded'],
  ])('maps %s to %s', (db, ui) => {
    expect(mapBuyerOrderStatus(db)).toBe(ui);
  });
});

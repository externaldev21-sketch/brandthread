import { afterEach, describe, expect, it, vi } from 'vitest';
import { orderDisplayNumber } from '@/lib/orderDisplayNumber';
import { carrierTrackingUrl, trackingStatusText } from '@/lib/orderTracking';
import { convertSizeChartUnit } from '@/lib/sizeChartUnits';
import { calcPricing } from '@/lib/productUtils';
import { fmtDate, fmtDateLong, fmtDateTime, fmtRelative, formatRelative, formatDate, getInitials } from '@/lib/format';
import { middleTruncate } from '@/lib/middleTruncate';

afterEach(() => vi.useRealTimers());

describe('order and display regressions', () => {
  it('keeps leading zeros so distinct stored order numbers remain distinct', () => {
    expect(orderDisplayNumber('BT-04821')).toBe('Order #04821');
    expect(orderDisplayNumber('BT-4821')).toBe('Order #4821');
    expect(orderDisplayNumber('00012')).toBe('Order #00012');
  });

  it('describes accepted tracking as label creation, not a carrier scan', () => {
    expect(trackingStatusText('accepted')).toBe('Label created');
    expect(trackingStatusText('in_transit')).toBe('In transit');
  });

  it.each(['27 1/2–29½', '27½—29 1/2', '27 1/2-29 1/2'])('converts fraction ranges: %s', value => {
    const chart = { unit: 'inches' as const, columns: ['Chest'], rows: [{ size: 'M', values: [value] }] };
    expect(convertSizeChartUnit(chart, 'cm').rows[0].values).toEqual(['70-75']);
    expect(chart.rows[0].values).toEqual([value]);
  });

  it('shows at least a 1% discount whenever the product is on sale', () => {
    const tiny = calcPricing({ priceCents: 9999, compareAtPriceCents: 10000, currency: 'USD' });
    expect(tiny.isOnSale).toBe(true);
    expect(tiny.discountPercent).toBe(1);
    const regular = calcPricing({ priceCents: 10000, compareAtPriceCents: 10000, currency: 'USD' });
    expect(regular.isOnSale).toBe(false);
    expect(regular.discountPercent).toBeUndefined();
  });

  it('uses only whole letters or numbers for initials', () => {
    expect(getInitials('@name (brand)')).toBe('NB');
    expect(getInitials('🔥 Fire Brand')).toBe('FB');
    expect(getInitials('(Kai) Lee')).toBe('KL');
    expect(getInitials('🔥🧵')).toBe('?');
  });

  it('returns empty text for missing or invalid dates in all three helpers', () => {
    for (const format of [fmtDate, fmtDateLong, fmtDateTime]) {
      expect(format()).toBe('');
      expect(format(null)).toBe('');
      expect(format('bad date')).toBe('');
      expect(format(new Date(NaN))).toBe('');
    }
  });

  it('uses dates rather than now labels for future times in both relative helpers', () => {
    vi.useFakeTimers();
    const now = new Date('2026-11-05T12:00:00Z').getTime();
    vi.setSystemTime(now);
    for (const offset of [1, 1000, 7 * 86400000]) {
      const future = new Date(now + offset);
      expect(fmtRelative(future)).toBe(fmtDate(future));
      expect(formatRelative(future, now, 'en-US')).toBe(formatDate(future, undefined, 'en-US'));
    }
    expect(fmtRelative(new Date(now - 1000))).toBe('just now');
  });

  it('truncates emoji by whole characters at either end', () => {
    expect(middleTruncate('😀😁😂😃😄😅😆😉😊😋', 5)).toBe('😀😁😂…😋');
    expect(Array.from(middleTruncate('😀😁😂😃😄😅😆😉😊😋', 5))).toHaveLength(5);
  });

  it('routes DHL eCommerce and Express numbers to their respective tracking pages', () => {
    expect(carrierTrackingUrl('DHL eCommerce', 'X 1')).toBe('https://ecommerceportal.dhl.com/track/?ref=X%201');
    expect(carrierTrackingUrl('DHL Express', 'X 1')).toBe('https://www.dhl.com/en/express/tracking.html?AWB=X%201');
  });
});

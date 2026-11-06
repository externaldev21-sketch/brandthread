import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildMoneyTiles, zeroFinanceSummary } from '@/lib/financeSummary';
import { toDisplay } from '@/lib/measurementUnits';
import { orderStatusDot } from '@/lib/orderStatusDot';
import { computeMetricChange } from '@/lib/sellerMetricChange';

const source = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

describe('small caption and helper fixes', () => {
  it('describes delivery-based holds and payouts for regular orders', () => {
    const summary = zeroFinanceSummary();
    summary.releasing.count = 2;
    const tiles = buildMoneyTiles(summary);
    expect(tiles[0].caption).toBe('Waiting for delivery and the payout buffer');
    expect(tiles[1].caption).toBe('2 delivered orders being paid out');
    summary.releasing.count = 1;
    expect(buildMoneyTiles(summary)[1].caption).toBe('1 delivered order being paid out');
  });

  it('calculates negative previous periods and negative new values correctly', () => {
    expect(computeMetricChange(50, -100)).toEqual({ direction: 'up', percent: 150 });
    expect(computeMetricChange(-150, -100)).toEqual({ direction: 'down', percent: -50 });
    expect(computeMetricChange(-50, 0)).toEqual({ direction: 'down', percent: null });
  });

  it.each(['length', 'weight'] as const)('shows cleared %s measurements as empty', (kind) => {
    const units = { length: 'in', weight: 'lb' } as const;
    expect(toDisplay(kind, null, units)).toBe('');
    expect(toDisplay(kind, undefined, units)).toBe('');
    expect(toDisplay(kind, 0, units)).toBe('0');
  });

  it('does not label a voided payment as paid', () => {
    expect(orderStatusDot({ status: 'new', paymentStatus: 'voided' }).label).toBe('Pending');
  });

  it('uses the requested sentence case and American spelling', () => {
    const gift = source('app/checkout-gift-message.tsx');
    expect(gift).toContain('title="Add a gift message"');
    expect(gift.match(/placeholder="Full name"/g)).toHaveLength(2);
    expect(gift).toContain('label="Gift message"');
    expect(source('app/help.tsx')).toContain('>All questions</Text>');
    expect(source('lib/reorderSummary.ts')).not.toContain('colour');
    expect(source('content/help/sellerArticles.ts')).not.toContain('colour');
  });
});

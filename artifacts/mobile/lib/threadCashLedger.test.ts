import { describe, expect, it } from 'vitest';
import { demoLedger, groupLedgerByMonth, ledgerLabel, ledgerIcon, formatExpiryDate, LEDGER_FILTERS } from './threadCashLedger';

describe('threadCashLedger', () => {
  it('labels known sources and falls back to Adjustment', () => {
    expect(ledgerLabel('expiry')).toBe('Expired');
    expect(ledgerLabel('mystery')).toBe('Adjustment');
  });

  it('groups newest-first rows by calendar month', () => {
    const rows = demoLedger(null).rows;
    const groups = groupLedgerByMonth(rows);
    expect(groups.flatMap((g) => g.rows)).toHaveLength(rows.length);
    expect(new Set(groups.map((g) => g.title)).size).toBe(groups.length);
  });

  it.each([
    'daily_checkin', 'streak_bonus', 'redemption', 'checkout_spend', 'refund_credit',
    'expiry', 'send_sent', 'send_received', 'send_cancelled', 'send_expired',
    'redemption_cancelled', 'referral', 'weekly_quests', 'first_week', 'live_gift',
    'live_gift_sent', 'cash_out', 'purchase',
  ])('labels and illustrates the real source %s', (source) => {
    expect(ledgerLabel(source)).not.toBe('Adjustment');
    expect(ledgerIcon(source)).not.toBe('dollar-sign');
  });

  it('formats expiry dates in the device timezone rather than UTC', () => {
    const iso = '2026-11-10T01:00:00Z';
    expect(formatExpiryDate(iso)).toBe(new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }));
    expect(formatExpiryDate('bad')).toBe('');
  });

  it('demo filter narrows by kind and offers all/earned/spent/expired', () => {
    expect(LEDGER_FILTERS.map((f) => f.label)).toEqual(['All', 'Earned', 'Spent', 'Expired']);
    expect(demoLedger('expired').rows.every((r) => r.kind === 'expired')).toBe(true);
  });
});

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
const read = (path: string) => readFileSync(resolve(__dirname, '..', path), 'utf8');

describe('giveaway and Thread Cash presentation safeguards', () => {
  it('gates shipment on claims, explains deadlines and makes addresses copyable', () => {
    const src = read('app/seller-giveaway-detail.tsx');
    expect(src).toContain('right={w.claimedAt ? <Button');
    expect(src).toContain('Claim deadline passed');
    expect(src).toContain('Waiting for address · claim by');
    expect(src).toContain('<Text selectable');
  });
  it('tells winners to claim rather than wait for the seller', () => {
    const src = read('app/giveaway.tsx');
    expect(src).toContain('You won. Add your shipping address below by');
    expect(src).toContain('has your shipping address.');
    expect(src).toContain('You won, but the claim deadline has passed.');
    expect(src).not.toContain('will be in touch about your prize');
    expect(src).not.toContain('.toLocaleString()}');
  });
  it('uses shared labels and icons on all three history surfaces', () => {
    for (const name of ['thread-cash', 'thread-cash-ledger', 'thread-cash-history']) {
      const src = read(`app/${name}.tsx`);
      expect(src).toContain('ledgerLabel(');
      expect(src).toContain('ledgerIcon(');
      expect(src).not.toContain("case 'daily_checkin'");
    }
  });
  it('uses server pause state for reward promises in both buyer surfaces', () => {
    const main = read('app/thread-cash.tsx');
    expect(main).toContain('Boolean(status?.earnPausedReason)');
    expect(main.match(/earnPaused \? DAILY_REWARDS_PAUSED/g)?.length).toBe(3);
    expect(main).toContain("=== 1 ? 'day' : 'days'");
    const ledger = read('app/thread-cash-ledger.tsx');
    expect(ledger).toContain('api.threadCash.get()');
    expect(ledger).toContain('setEarnPaused(Boolean(status?.earnPausedReason))');
    expect(ledger).toContain('earnPaused ? DAILY_REWARDS_PAUSED');
  });
});

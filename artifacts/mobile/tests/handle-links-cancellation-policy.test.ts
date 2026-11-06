import { describe, expect, it } from 'vitest';
import { redirectSystemPath } from '../app/+native-intent';
import { canBuyerCancel } from '../services/orderPolicy';
import { readFileSync } from 'node:fs';

describe('public handle universal links', () => {
  it('claims handles and child paths in both association files', () => {
    const api = readFileSync(new URL('../../api-server/src/routes/wellKnown.ts', import.meta.url), 'utf8');
    const web = readFileSync(new URL('../server/appLinks.js', import.meta.url), 'utf8');
    expect(api).toContain('"/@*"');
    expect(web).toContain("'/@*'");
  });
  it('routes a handle and its product into existing app screens', () => {
    expect(redirectSystemPath({ path: 'https://brandthread.app/@nord', initial: true })).toBe('/u/nord');
    expect(redirectSystemPath({ path: '/@nord/p/12345678-abcd-abcd-abcd-123456789012', initial: false }))
      .toBe('/product-detail?id=12345678-abcd-abcd-abcd-123456789012');
  });
  it('leaves unrelated and unrecognized links untouched', () => {
    for (const path of ['/onboarding', '/@nord/unknown', 'https://evil.example/@nord']) {
      expect(redirectSystemPath({ path, initial: true })).toBe(path);
    }
  });
});
describe('until-shipped cancellation', () => {
  const now = Date.UTC(2026, 10, 4), placed = new Date(now - 180 * 86_400_000).toISOString();
  it('honors an explicit no-deadline response for an old unshipped preorder', () => {
    expect(canBuyerCancel('processing', placed, now, null)).toBe(true);
  });
  it('still rejects shipped orders and expired seller-selected windows', () => {
    expect(canBuyerCancel('shipped', placed, now, null)).toBe(false);
    expect(canBuyerCancel('processing', placed, now, new Date(now - 1).toISOString())).toBe(false);
  });
  it('retains the conservative legacy fallback only when the server omitted the field', () => {
    expect(canBuyerCancel('processing', placed, now, undefined)).toBe(false);
  });
});

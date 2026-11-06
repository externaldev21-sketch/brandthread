import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { computeMetricChange } from '../lib/sellerMetricChange';
import { formatDate } from '../lib/chatGrouping';
import { fmtDate, fmtDateLong, fmtDateTime, getInitials } from '../lib/format';
import { middleTruncate } from '../lib/middleTruncate';
import { editionNumberLabel } from '../lib/editions';

describe('small display regressions', () => {
  it.each([
    [-50, -100, 'up', 50],
    [-150, -100, 'down', -50],
    [25, -100, 'up', 125],
  ] as const)('compares %s against negative previous %s', (current, previous, direction, percent) => {
    expect(computeMetricChange(current, previous)).toEqual({ direction, percent });
  });

  it('includes the year for older chat dates, but not current-year dates', () => {
    const year = new Date().getFullYear();
    expect(formatDate(new Date(year - 1, 5, 15, 12).getTime())).toContain(String(year - 1));
    expect(formatDate(new Date(year, 5, 15, 12).getTime())).not.toContain(String(year));
  });

  it.each([fmtDate, fmtDateLong, fmtDateTime])('%s returns empty text for invalid dates', (format) => {
    expect(format('not-a-date')).toBe('');
    expect(format('')).toBe('');
    expect(format(new Date(NaN))).toBe('');
    expect(format(new Date(2026, 7, 18, 12))).not.toBe('');
  });

  it('uses letters and numbers for initials, without splitting Unicode characters', () => {
    expect(getInitials('@Alice --Bob')).toBe('AB');
    expect(getInitials('😀 Alice 🔥 Bob')).toBe('AB');
    expect(getInitials('😀𐐷 🥳2')).toBe(`${'𐐷'.toUpperCase()}2`);
    expect(getInitials('🧵🔥')).toBe('?');
    expect(getInitials(null, 'B')).toBe('B');
  });

  it('truncates by code points and preserves whole emoji at both ends', () => {
    expect(middleTruncate('😀😃', 2)).toBe('😀😃');
    const result = middleTruncate('😀😁😂😃😄😅😆😉😊😋', 6);
    expect(result).toBe('😀😁😂…😊😋');
    expect(Array.from(result)).toHaveLength(6);
    expect(middleTruncate('😀😁😂', 1)).toBe('…');
  });

  it('never labels excess units beyond the edition size', () => {
    expect(editionNumberLabel({ number: 199, quantity: 5, size: 200 })).toBe('No. 199–200');
    expect(editionNumberLabel({ number: 200, quantity: 5, size: 200 })).toBe('No. 200');
  });
});

describe('screen error presentation', () => {
  const screen = (name: string) => readFileSync(new URL(`../app/${name}.tsx`, import.meta.url), 'utf8');

  it('strips API status prefixes in both gift-card handlers and vacation save', () => {
    const giftCards = screen('buyer-gift-cards');
    expect(giftCards.match(/err\.message\.replace/g)).toHaveLength(2);
    expect(giftCards).toContain("replace(/^API \\d+: /, '')");
    expect(screen('vacation-mode')).toContain("replace(/^API \\d+: /, '')");
  });

  it('keeps data-export errors inline without a duplicate alert', () => {
    const source = screen('buyer-download-data');
    expect(source).toContain('setError(EXPORT_FAILED)');
    expect(source).not.toContain('Alert.alert');
  });
});

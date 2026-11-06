import { describe, expect, it } from 'vitest';
import { giveawayPrizeValueError, giveawayPrizeValueWarning } from './giveawayFormValidation';
import { buildGiveawayPatch, formFromGiveaway, type ServerGiveaway } from './giveawayEditForm';

const address = '123 Example Street, New York, NY 10001, USA';
describe('giveaway disclosure form', () => {
  it('validates required USD value and public address without floating point rounding', () => {
    expect(giveawayPrizeValueError('', address)).toBeTruthy();
    expect(giveawayPrizeValueError('10.001', address)).toBeTruthy();
    expect(giveawayPrizeValueError('0', address)).toBeTruthy();
    expect(giveawayPrizeValueError('10.01', '')).toBeTruthy();
    expect(giveawayPrizeValueError('10.01', address)).toBeNull();
  });
  it('warns only when total value exceeds $5,000, across all winners', () => {
    expect(giveawayPrizeValueWarning('100.00', '50')).toBe(false);
    expect(giveawayPrizeValueWarning('100.01', '50')).toBe(true);
    expect(giveawayPrizeValueWarning('5000.01', '1')).toBe(true);
    expect(giveawayPrizeValueWarning('', '1')).toBe(false);
  });
  it('prefills and persists value/address on edits', () => {
    const g = {
      id: 'g', title: 'Title', prizeText: 'Jacket', prizeRetailValueCents: 12345, sponsorBusinessAddress: address,
      winnerCount: 1, rulesText: 'Rules', startsAt: '2030-01-01T00:00:00Z', endsAt: '2030-01-08T00:00:00Z',
      eligibility: '18+', region: 'US', postId: null, productId: null, status: 'open', phase: 'upcoming',
    } satisfies ServerGiveaway;
    const form = formFromGiveaway(g);
    expect(form.prizeValue).toBe('123.45');
    const patch = buildGiveawayPatch(g, form, Date.parse('2029-12-01T00:00:00Z'));
    expect(patch.prizeRetailValueCents).toBe(12345);
    expect(patch.sponsorBusinessAddress).toBe(address);
  });
});

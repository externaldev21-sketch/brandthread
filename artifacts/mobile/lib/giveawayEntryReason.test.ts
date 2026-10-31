import { describe, expect, it } from 'vitest';
import { giveawayEntryReason } from './giveawayEntryReason';
describe('seller entry exclusions', () => {
  it.each(['age', 'under_age'])('explains the %s exclusion without disclosing a birthday', (reason) => {
    expect(giveawayEntryReason(reason)).toBe('Age requirement not met: confirmed 18+ required.');
  });
  it.each(['blocked', 'seller', 'inactive_account', 'not_following', 'no_comment', 'spam_comment', null, 'future_reason'])('explains %s', (reason) => {
    expect(giveawayEntryReason(reason)).toBeTruthy();
  });
});

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { WHATS_NEW, whatsNewForAudience } from '../content/whatsNew';

const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

describe('requested audience and copy fixes', () => {
  it('keeps Sale sound out of buyer release notes', () => {
    expect(whatsNewForAudience(WHATS_NEW, 'buyer').items.some(i => i.title === 'Sale sound')).toBe(false);
    expect(whatsNewForAudience(WHATS_NEW, 'seller').items.some(i => i.title === 'Sale sound')).toBe(true);
  });
  it('includes all/default notes and excludes the other audience', () => {
    const notes = { id: 'test', items: [
      { icon: 'hash' as const, title: 'Everyone', body: '' },
      { icon: 'hash' as const, title: 'All', body: '', audience: 'all' as const },
      { icon: 'hash' as const, title: 'Buyer', body: '', audience: 'buyer' as const },
    ] };
    expect(whatsNewForAudience(notes, 'seller').items.map(i => i.title)).toEqual(['Everyone', 'All']);
    expect(whatsNewForAudience(notes, 'buyer').items).toHaveLength(3);
  });
  it('gives exhausted reset attempts their own message and keeps the valid older-code notice', () => {
    const text = source('app/forgot-password.tsx');
    expect(text).toContain("case 'TOO_MANY_ATTEMPTS':\n        return 'Too many tries. Tap Resend to get a new code.'");
    expect(text).toContain('Any code from the last 15 minutes will work.');
    expect(text).not.toContain('theme.success');
  });
  it('makes the remaining invited friends reachable and leaves the earned tile monochrome', () => {
    const text = source('app/buyer-invite.tsx');
    expect(text).toContain('onPress={() => setShowAllFriends(true)}');
    expect(text).toContain('showAllFriends ? stats?.referrals ?? []');
    expect(text).toContain('<Text style={styles.tileValue}>{formatCents(earnedCents)}</Text>');
  });
  it('describes upload and non-retention accurately in both contact surfaces', () => {
    const config = JSON.parse(source('app.json'));
    const permission = config.expo.plugins.find((p: unknown) => Array.isArray(p) && p[0] === 'expo-contacts')[1].contactsPermission;
    expect(permission).toContain('sent to us');
    expect(permission).not.toContain('never uploaded');
    expect(source('app/find-friends-contacts.tsx')).toContain("We don't keep the codes you send for matching.");
  });
  it('keeps vacation headers consistent and explains the return date', () => {
    const text = source('app/vacation-mode.tsx');
    expect(text).not.toContain('title="Vacation Mode"');
    expect(text).toContain('Your store reopens on this date.');
  });
  it('does not round exact basis-point odds away again in the buyer display', () => {
    expect(source('components/products/MysteryBoxLabel.tsx')).toContain('toFixed(o.chanceBps % 100 ? 2 : 0)');
  });
});

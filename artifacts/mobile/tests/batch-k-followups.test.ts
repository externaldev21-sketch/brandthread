import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { sanitizePriceInput } from '../lib/priceInput';
import { safeReturnTo } from '../lib/guestRoutes';

const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

describe('Batch K screen guards', () => {
  it('caps vacation text and shows the remaining-size counter', () => {
    const screen = source('app/vacation-mode.tsx');
    expect(screen).toContain('maxLength={300}');
    expect(screen).toContain('{message.length}/300');
  });
  it('caps refund details, limits picker slots, and catches picker failures', () => {
    const screen = source('app/buyer-refund-request.tsx');
    expect(screen).toContain('maxLength={1000}');
    expect(screen).toContain('{description.length}/1,000');
    expect(screen).toContain('if (slotsLeft <= 0) return;');
    expect(screen).toContain('selectionLimit: slotsLeft');
    expect(screen).toMatch(/try \{[\s\S]*requestMediaLibraryPermissionsAsync[\s\S]*launchImageLibraryAsync[\s\S]*catch/);
    expect(screen).toContain("Couldn't open your photos. Try again.");
    expect(screen).toContain('setCreatedReturnId(result.returnId)');
    expect(screen).toContain('label="View request status"');
    expect(screen).toContain('/return-detail?returnId=${encodeURIComponent(createdReturnId)}');
  });
  it('hides pending cash and loyalty cash promises unless rewards are known to be active', () => {
    expect(source('app/buyer-invite.tsx')).toContain("stats?.rewardsPaused === false && <View");
    const loyalty = source('app/loyalty.tsx');
    expect(loyalty).toContain('useState(true)');
    expect(loyalty).toContain('api.referrals.stats()');
    expect(loyalty).toContain('referralStatus?.rewardsPaused !== false');
    expect(loyalty).toContain("sub: rewardsPaused ? 'When a friend joins with your invite.'");
  });
  it('uses sentence-case rewards labels without changing rewards', () => {
    const screen = source('app/loyalty.tsx');
    for (const label of ['Your balance', 'How to earn', 'Redeem points', 'Points history', 'Use points in cart']) {
      expect(screen).toContain(label);
    }
    expect(screen).not.toMatch(/>YOUR BALANCE<|>HOW TO EARN<|>REDEEM POINTS<|>POINTS HISTORY<|textTransform:\s*['"]uppercase/);
  });
  it('formats broadcast audience grammar and result counts', () => {
    const compose = source('app/seller-push-broadcast.tsx');
    expect(compose).toContain('title="Push notification"');
    expect(compose).toContain("people(review.audience.followers, 'followers')");
    expect(compose).toContain("people(review.audience.buyers, 'past_buyers')");
    expect(compose).toContain('review.audience.recipients.toLocaleString()');
    const results = source('app/seller-push-broadcast-results.tsx');
    expect(results).toContain('s.value.toLocaleString()');
    expect(results).toContain("data.audience === 'past_buyers' ? 'Past buyers' : 'Followers'");
  });
  it.each([
    'app/gift-card-buy.tsx', 'app/buyer-addresses.tsx', 'app/product-store.tsx',
    'app/product-questions.tsx', 'app/hashtag/[tag].tsx',
  ])('preserves the current route at the sign-in gate: %s', path => {
    const screen = source(path);
    expect(screen).toContain('useSignInGate');
    expect(screen).toContain('goToSignIn');
    expect(screen).not.toContain("router.push('/sign-in'");
  });
  it('allows the gift-card return path and query after authentication', () => {
    expect(safeReturnTo('/gift-card-buy?storeId=seller-1')).toBe('/gift-card-buy?storeId=seller-1');
  });
  it('uses the shared sanitized money input with a decimal keypad for prize value', () => {
    const screen = source('app/seller-giveaway-create.tsx');
    expect(screen).toContain("v => setPrizeValue(sanitizePriceInput(v))");
    expect(screen).toContain("keyboardType: 'decimal-pad'");
    expect(screen).toContain('keyboardType={opts.keyboardType}');
    expect(sanitizePriceInput('$1,234.567')).toBe('1234.56');
    expect(sanitizePriceInput('abc')).toBe('');
  });
  it('guards every claim submission and focuses missing fields before starting a request', () => {
    const screen = source('app/giveaway.tsx');
    expect(screen).toMatch(/const missing = requiredAddressFields.find[\s\S]*if \(missing\) \{ addressRefs.current\[missing\]\?\.focus\(\); return; \}[\s\S]*await api.giveaways.claim/);
    expect(screen).toContain("if (field === 'country') { void claimPrize(); return; }");
    expect(screen).toContain("disabled={claimBusy || requiredAddressFields.some");
    expect(screen).toContain('addressRefs.current[fields[fields.indexOf(field) + 1]]?.focus()');
  });
});

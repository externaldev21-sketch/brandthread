import { describe, expect, it } from 'vitest';
import { WHATS_NEW, whatsNewForAudience } from '../content/whatsNew';
describe('launch notes', () => {
  it('welcomes first-release users without implying a prior version', () => {
    expect(WHATS_NEW.id).toBe('1.0.0');
    expect(WHATS_NEW.items[0].title).toBe('Welcome to Brandthread');
    expect(WHATS_NEW.items.some(item => /shorter|new orders/i.test(item.title))).toBe(false);
  });
  it('keeps seller-only notes out of the buyer sheet', () => {
    const buyers = whatsNewForAudience(WHATS_NEW, 'buyer').items;
    const sellers = whatsNewForAudience(WHATS_NEW, 'seller').items;
    expect(buyers.some(item => item.title === 'Sale sound')).toBe(false);
    expect(sellers.some(item => item.title === 'Sale sound')).toBe(true);
    expect(sellers.some(item => item.title === 'Shop your favorites')).toBe(false);
  });
});

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

describe('buyer payout disclosure layout boundaries', () => {
  it('keeps complete notes inside the product and order scrolling content', () => {
    for (const file of ['buyer-product-detail', 'buyer-order-detail']) {
      const screen = read(`app/${file}.tsx`);
      const note = screen.indexOf('<BuyerProtectionNote');
      expect(note).toBeGreaterThan(screen.indexOf('<ScrollView'));
      expect(note).toBeLessThan(screen.indexOf('</ScrollView>', note));
      expect(screen.slice(note, screen.indexOf('/>', note))).not.toMatch(/\bcompact\b|\bflat\b/);
      expect(screen.slice(note, screen.indexOf('/>', note))).toContain('preorder={');
    }
  });

  it('allows disclosure text and legal links to grow without a font cap', () => {
    const note = read('components/BuyerProtectionNote.tsx');
    const review = read('components/checkout/OrderReview.tsx');
    for (const source of [note, review.slice(review.indexOf('export function ReviewLegal'))]) {
      expect(source).not.toMatch(/numberOfLines|allowFontScaling|maxFontSizeMultiplier|adjustsFontSizeToFit/);
    }
    for (const style of ['body', 'linkText']) {
      const declaration = note.match(new RegExp(`  ${style}: \\{([^}]+)\\}`))?.[1];
      expect(declaration).toBeTruthy();
      expect(declaration).not.toMatch(/lineHeight|height:|maxHeight|overflow/);
    }
    for (const style of ['legal', 'sheetText']) {
      expect(review.match(new RegExp(`  ${style}: \\{([^}]+)\\}`))?.[1]).not.toMatch(/lineHeight|height:|maxHeight|overflow/);
    }
  });

  it('keeps checkout disclosures in a bounded, scrolling sheet and payment controls outside it', () => {
    const sheet = read('components/ui/BottomSheet.tsx');
    expect(sheet).toContain('scrollable = true');
    expect(sheet).toContain('<Animated.ScrollView');
    expect(sheet).toContain('maxHeightRatio={0.88}');
    expect(sheet).toContain('bodyScroll: { flexGrow: 0, flexShrink: 1 }');
    const checkout = read('app/buyer-checkout.tsx');
    expect(checkout).toContain('<ReviewLegal preorder={current.deliveryGroups.some(group => group.items.some(item => item.isPreOrder))} />');
    const footer = checkout.slice(checkout.indexOf('<StickyFooter'), checkout.indexOf('</StickyFooter>'));
    expect(footer).toContain('testID="checkout-place-order"');
    expect(footer).toContain('<ReviewLegal');
  });
});

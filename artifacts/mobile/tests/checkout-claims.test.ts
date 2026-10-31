import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(resolve(import.meta.dirname, '..', path), 'utf8');

describe('launch checkout claims', () => {
  it.each([
    'components/BuyerProtectionNote.tsx',
    'components/checkout/OrderReview.tsx',
    'components/live/LiveBuyerAgreementSheet.tsx',
    'app/verified-brands.tsx',
    'app/help.tsx',
    'content/buyerProtection.ts',
    'store.config.json',
  ])('does not advertise blanket protection in %s', path => {
    const source = read(path);
    expect(source).not.toMatch(/Brandthread protected|Protected by|Purchase protection covers|every order is still covered|Buyer Protection Policy|escrow protection/i);
  });
  it('shares the approved disclosures with checkout rather than adding a delivery guarantee', () => {
    const checkout = read('components/checkout/OrderReview.tsx');
    expect(checkout).toContain('buyerProtectionLines({ preorder })');
    expect(checkout).toContain('>Secure checkout</Text>');
    expect(checkout).not.toContain('GUARANTEE_DAYS');
    expect(checkout).not.toContain('refunded automatically');
  });
  it('removes the status label without changing the note styling or legal link', () => {
    const note = read('components/BuyerProtectionNote.tsx');
    expect(note).not.toContain('BUYER_PROTECTION_STATUS');
    expect(note).toContain('<Icon name="shield"');
    expect(note).toContain('styles.card');
    expect(note).toContain('styles.flatRow');
    expect(note).toContain('styles.body');
    expect(note).toContain('router.push(terms.route as never)');
  });
  it('does not advertise unconditional product or tracker money-back guarantees', () => {
    const delivery = read('lib/deliveryGuarantee.ts');
    expect(delivery).not.toMatch(/Guaranteed delivery by|or your money back/);
  });
});

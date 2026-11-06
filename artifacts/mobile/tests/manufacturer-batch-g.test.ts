import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const source = (file: string) => readFileSync(resolve(__dirname, '..', file), 'utf8');

describe('manufacturer seller request and tracker regressions', () => {
  it('keeps reply contact out of sample, quote and RFQ requests', () => {
    for (const file of ['request-sample', 'quote-request', 'rfq-post', 'quote-post']) {
      const code = source(`app/${file}.tsx`);
      expect(code).not.toMatch(/Reply contact|replyContact|Email or WhatsApp/);
    }
    const sample = source('app/request-sample.tsx');
    expect(sample).not.toContain('Request Sample');
    expect(sample).toContain('title="Request sample"');
    expect(sample).not.toContain('validEmailOrPhone');
  });

  it('names the wallet refund destination and explains unavailable wallets', () => {
    const tracker = source('app/production-detail.tsx');
    expect(tracker).toContain("order.walletId ? 'back to the drop wallet'");
    expect(tracker).toContain('Not enough available');
    expect(tracker).toContain('Over this drop’s production limit');
  });

  it('explains payment-time Stripe credit instead of milestone payout releases', () => {
    const manufacturer = source('content/legal/manufacturer-terms.md');
    const terms = source('content/legal/terms.md');
    expect(manufacturer).not.toContain("Payout timing follows the order's production stages");
    expect(manufacturer).toContain('when the seller');
    expect(manufacturer).toContain('Stripe payout schedule');
    expect(terms).not.toContain('Manufacturer and freelancer payments are processed by Stripe and may be held');
    expect(terms).toContain('Freelancer payments are held until the job is completed');
  });
});

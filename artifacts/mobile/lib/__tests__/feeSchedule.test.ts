import { describe, expect, it } from 'vitest';
import { bpsOfCents, bpsToPercentLabel, parseFeeSchedule, processingRateLabel, quoteFromSchedule } from '../feeSchedule';
import { getFeeSchedule, MAX_QUOTE_CENTS, quoteSale } from '../../../api-server/src/lib/money/feeSchedule';
import {
  bpsOfCents as checkoutBpsOfCents,
  destinationApplicationFeeCents,
  splitOrder,
} from '../../../api-server/src/lib/money/fees';

// Test-local fixture only: the app itself has no fee numbers and gets them from the API.
const S = { platformFeeBps: 500, processing: { bps: 290, fixedCents: 30 } };

describe('feeSchedule', () => {
  it('parses only well-formed payloads', () => {
    expect(parseFeeSchedule(S)).toEqual(S);
    expect(parseFeeSchedule(null)).toBeNull();
    expect(parseFeeSchedule({ platformFeeBps: '500', processing: S.processing })).toBeNull();
    expect(parseFeeSchedule({ platformFeeBps: 500 })).toBeNull();
    expect(parseFeeSchedule({ platformFeeBps: 1.5, processing: S.processing })).toBeNull();
  });

  it('rounds half-up in integer cents', () => {
    expect(bpsOfCents(1010, 500)).toBe(51);
    expect(bpsOfCents(9, 500)).toBe(0);
    expect(bpsOfCents(10, 500)).toBe(1);
    expect(bpsOfCents(0, 500)).toBe(0);
    expect(bpsOfCents(100_000_000, 500)).toBe(5_000_000);
  });

  it('quotes like the server', () => {
    expect(quoteFromSchedule(S, 10_000)).toEqual({ grossCents: 10_000, platformFeeCents: 500, processingFeeCents: 320, sellerNetCents: 9180 });
    expect(quoteFromSchedule(S, 1010)).toMatchObject({ platformFeeCents: 51, processingFeeCents: 59, sellerNetCents: 900 });
    expect(quoteFromSchedule(S, 2500, { quantity: 2, shippingCents: 500 })).toMatchObject({ grossCents: 5500, platformFeeCents: 275, processingFeeCents: 190 });
  });

  it('never produces a negative net and always adds up', () => {
    for (const p of [0, 1, 9, 10, 29, 30, 31, 99, 100, 12345]) {
      const q = quoteFromSchedule(S, p);
      expect(q.sellerNetCents).toBeGreaterThanOrEqual(0);
      expect(q.platformFeeCents + q.processingFeeCents + q.sellerNetCents).toBe(q.grossCents);
    }
    expect(quoteFromSchedule(S, 0)).toEqual({ grossCents: 0, platformFeeCents: 0, processingFeeCents: 0, sellerNetCents: 0 });
  });

  it('includes $8 shipping in the fees and net for a $50 item', () => {
    const quote = quoteFromSchedule(S, 5000, { shippingCents: 800 });
    expect(quote).toEqual({
      grossCents: 5800, platformFeeCents: 290, processingFeeCents: 198, sellerNetCents: 5312,
    });
    expect(5000 + 800 - quote.platformFeeCents - quote.processingFeeCents).toBe(quote.sellerNetCents);
  });

  it('labels rates', () => {
    expect(bpsToPercentLabel(500)).toBe('5%');
    expect(bpsToPercentLabel(290)).toBe('2.9%');
    expect(bpsToPercentLabel(125)).toBe('1.25%');
    expect(processingRateLabel(S)).toBe('2.9% + 30¢');
  });
});

describe('seller estimates stay in parity with tax-free checkout', () => {
  // Use the real API payload, not the fixed fixture above: rate changes on the
  // server must flow into the calculator without changing mobile constants.
  const schedule = parseFeeSchedule(getFeeSchedule());
  if (!schedule) throw new Error('The API fee schedule must be accepted by mobile');

  it.each([
    { priceCents: 0 },
    { priceCents: 1 },
    { priceCents: 9 },
    { priceCents: 10 },
    { priceCents: 20 },
    { priceCents: 29 },
    { priceCents: 30 },
    { priceCents: 31 },
    { priceCents: 32 },
    { priceCents: 33 },
    { priceCents: 34 },
    { priceCents: 35 },
    { priceCents: 499 },
    { priceCents: 500 },
    { priceCents: 501 },
    { priceCents: 1009 },
    { priceCents: 1010 },
    { priceCents: 1011 },
    { priceCents: 10_000 },
    { priceCents: 5000, shippingCents: 800 },
    { priceCents: 0, shippingCents: 800 },
    { priceCents: 1, quantity: 10, shippingCents: 10 },
    { priceCents: 10, quantity: 3 },
    { priceCents: 500, quantity: 3 },
    { priceCents: 2500, quantity: 2, shippingCents: 500 },
    { priceCents: 1234, quantity: 7, shippingCents: 567 },
    { priceCents: MAX_QUOTE_CENTS },
    { priceCents: MAX_QUOTE_CENTS / 1000, quantity: 1000, shippingCents: MAX_QUOTE_CENTS },
  ])('matches both checkout paths for %j', ({ priceCents, quantity = 1, shippingCents = 0 }) => {
    const quote = quoteFromSchedule(schedule, priceCents, { quantity, shippingCents });
    const subtotalCents = priceCents * quantity;
    const grossCents = subtotalCents + shippingCents;
    const split = splitOrder({
      subtotalCents, discountCents: 0, shippingCents, taxCents: 0, grossCents,
    });
    expect(quote).toEqual({
      grossCents: split.grossCents,
      platformFeeCents: split.platformFeeCents,
      processingFeeCents: split.processingFeeCents,
      sellerNetCents: split.sellerNetCents,
    });
    expect(quoteSale({ priceCents, quantity, shippingCents })).toMatchObject(quote);
    const destination = destinationApplicationFeeCents({
      merchandiseCents: subtotalCents, shippingCents, preTaxTotalCents: grossCents,
    });
    expect(destination).toEqual({
      platformFeeCents: quote.platformFeeCents,
      processingFeeEstimateCents: quote.processingFeeCents,
      applicationFeeCents: quote.platformFeeCents + quote.processingFeeCents,
    });
    expect(quote.sellerNetCents).toBeGreaterThanOrEqual(0);
    expect(quote.platformFeeCents + quote.processingFeeCents + quote.sellerNetCents).toBe(grossCents);
  });

  it('matches checkout rounding across a full basis-point remainder cycle', () => {
    // Covers every remainder, including just below/at/above half a cent,
    // and the mobile helper's separate whole-10,000-cent calculation.
    for (const bps of new Set([0, 125, schedule.platformFeeBps, schedule.processing.bps, 10_000])) {
      for (let cents = 0; cents <= 20_001; cents++) {
        const expected = checkoutBpsOfCents(cents, bps);
        if (bpsOfCents(cents, bps) !== expected) {
          throw new Error(`Rounding differs from checkout at ${cents} cents, ${bps} bps`);
        }
      }
    }
  });

  it('uses every supplied rate rather than baked-in mobile fee numbers', () => {
    const changedSchedule = parseFeeSchedule({
      platformFeeBps: 125,
      processing: { bps: 350, fixedCents: 17 },
    });
    expect(changedSchedule).not.toBeNull();
    expect(quoteFromSchedule(changedSchedule!, 10_000, { quantity: 2, shippingCents: 500 })).toEqual({
      grossCents: 20_500, platformFeeCents: 256, processingFeeCents: 735, sellerNetCents: 19_509,
    });
  });
});

import { describe, expect, it } from "vitest";
import { formatTrialEnd, nativeTrialBilling, stripeTrialBilling, trialChargeCopy, resolveTrialReminderTimezone } from "../trialReminderCopy";
import { buildTrialReminderMessage } from "../../jobs/sellerTrialReminder";
import { resolveUserTimezone } from "../userTimezone";

const end = new Date("2026-11-01T02:00:00Z");
const stripePrice = (unit_amount: number | null, currency = "usd", interval = "month", interval_count = 1) =>
  ({ items: { data: [{ price: { unit_amount, currency, recurring: { interval, interval_count } } }] } });

describe("truthful seller trial reminders", () => {
  it("defaults trial reminders to Pacific without changing other jobs' Eastern fallback", () => {
    const nearMidnight = new Date("2026-11-01T06:30:00Z");
    expect(resolveTrialReminderTimezone()).toBe("America/Los_Angeles");
    expect(resolveTrialReminderTimezone({ userTimezone: "invalid", quietHoursTimezone: "UTC" })).toBe("America/Los_Angeles");
    expect(formatTrialEnd(nearMidnight)).toBe("Oct 31");
    expect(formatTrialEnd(nearMidnight, "invalid")).toBe("Oct 31");
    expect(resolveUserTimezone({})).toBe("America/New_York");
    expect(resolveTrialReminderTimezone({ userTimezone: "UTC", quietHoursTimezone: "America/Denver" })).toBe("UTC");
    expect(resolveTrialReminderTimezone({ userTimezone: "invalid", quietHoursTimezone: "America/Denver" })).toBe("America/Denver");
    expect(buildTrialReminderMessage({ trialEndsAt: nearMidnight }).title).toBe("Your free trial ends Oct 31");
  });

  it("uses the seller's day across a UTC midnight", () => {
    expect(formatTrialEnd(end, "America/Chicago")).toBe("Oct 31");
    expect(formatTrialEnd(end, "UTC")).toBe("Nov 1");
    expect(buildTrialReminderMessage({ trialEndsAt: end, timezone: "America/Chicago" }).title).toBe("Your free trial ends Oct 31");
  });

  it("respects DST and falls back to the account timezone when the device value is invalid", () => {
    const timezone = resolveUserTimezone({ userTimezone: "invalid-zone", quietHoursTimezone: "America/Los_Angeles" });
    expect(formatTrialEnd(new Date("2026-11-02T07:30:00Z"), timezone)).toBe("Nov 1");
    expect(() => formatTrialEnd(end, "invalid-zone")).not.toThrow();
  });

  it.each([
    [4900, "usd", "month", 1, "$49", "month"],
    [49000, "usd", "year", 1, "$490", "year"],
    [43123, "usd", "year", 1, "$431.23", "year"],
    [2799, "eur", "month", 3, "€27.99", "3 months"],
    [4900, "jpy", "month", 1, "¥4,900", "month"],
  ] as const)("formats the actual recurring price %s %s / %s", (cents, currency, interval, count, amount, period) => {
    const billing = stripeTrialBilling(stripePrice(cents, currency, interval, count));
    expect(billing).toEqual({ source: "stripe", amount, period });
    expect(trialChargeCopy(billing)).toBe(`Your card will be charged ${amount}/${period}.`);
  });

  it("uses the subscription quantity as well as its actual Price rather than the plan catalogue", () => {
    const subscription = stripePrice(1499);
    const billing = stripeTrialBilling({ items: { data: [{ ...subscription.items.data[0], quantity: 3 }] } });
    expect(billing).toEqual({ source: "stripe", amount: "$44.97", period: "month" });
    expect(buildTrialReminderMessage({ plan: "growth", trialEndsAt: end, billing }).body).toContain("$44.97/month");
  });

  it("does not substitute the catalogue price for an unknown or multi-item Stripe price", () => {
    expect(stripeTrialBilling(stripePrice(null)).amount).toBeNull();
    expect(stripeTrialBilling({ items: { data: [...stripePrice(4900).items.data, ...stripePrice(900).items.data] } }).amount).toBeNull();
    const body = buildTrialReminderMessage({ plan: "growth", trialEndsAt: end }).body;
    expect(body).not.toContain("$49");
    expect(body).toContain("renewal price and billing period");
  });

  it.each([
    ["app_store", "brandthread_starter_monthly", "Your Apple ID", "month", "App Store"],
    ["play_store", "brandthread_growth_annual:annual", "Your Google account", "year", "Google Play"],
  ])("names %s accurately without presenting trial revenue or indicative product prices as a renewal quote", (store, productIdentifier, payer, period, location) => {
    const billing = nativeTrialBilling({
      productIdentifier,
      providerData: { items: [{
        status: "trialing", store, total_revenue_in_usd: { gross: 0 },
        indicative_price: { currency: "USD", amount_micros: 19990000 },
      }] },
    });
    expect(billing).toEqual({ source: store, amount: null, period });
    const body = buildTrialReminderMessage({ plan: "starter", trialEndsAt: end, billing }).body;
    expect(body).toContain(payer);
    expect(body).toContain(location);
    expect(body).toContain(`billed every ${period}`);
    expect(body).not.toContain("Your card");
    expect(body).not.toContain("$19.99");
  });

  it("does not guess the store when there are multiple ambiguous trials", () => {
    expect(nativeTrialBilling({ providerData: { items: [
      { status: "trialing", store: "app_store" }, { status: "trialing", store: "play_store" },
    ] } }).source).toBe("store");
  });
});

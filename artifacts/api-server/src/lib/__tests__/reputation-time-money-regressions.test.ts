import { describe, expect, it } from "vitest";
import { getAwayState, type AwaySettings } from "../awaySchedule";
import { spreadDiscount, taxableAmounts } from "../money/cartMath";
import { analyticsBuckets, rollingDayWindow, floorToLocalMonth, addLocalMonths,
  parseAnalyticsTimezone } from "../analyticsTime";

describe("weekly away windows", () => {
  it("gives successive Monday-only weeks distinct keys, stable throughout each closure", () => {
    const settings: AwaySettings = {
      enabled: true, message: "Back Monday", mode: "outside_hours", timezone: "America/New_York",
      openDays: 1 << 1, openMinute: 540, closeMinute: 1020, updatedAt: new Date("2026-01-01"),
    };
    const first = getAwayState(settings, new Date("2026-10-24T16:00:00Z"));
    const same = getAwayState(settings, new Date("2026-10-25T16:00:00Z"));
    const next = getAwayState(settings, new Date("2026-10-31T16:00:00Z"));
    expect(first.away).toBe(true);
    expect(first.windowKey).not.toBe("closed");
    expect(same.windowKey).toBe(first.windowKey);
    expect(next.windowKey).not.toBe(first.windowKey);
  });
});

describe("bounded discount allocation", () => {
  it.each([[10, 10, 1], [1, 10, 10], [0, 1, 0, 10, 10]])("keeps a 20-cent discount exact for %j", (...amounts) => {
    const result = spreadDiscount(amounts, 20);
    expect(result.reduce((a, b) => a + b, 0)).toBe(1);
    result.forEach((value, index) => { expect(value).toBeGreaterThanOrEqual(0); expect(value).toBeLessThanOrEqual(amounts[index]); });
  });
  it("passes the actual remaining cent to tax without negative-line clamping losses", () => {
    const result = taxableAmounts({
      items: [10, 10, 1].map(priceCents => ({ priceCents, quantity: 1 })),
      shippingCents: 0, merchandiseDiscountCents: 20, shippingDiscountCents: 0,
    }, 0);
    expect(result.lineAmounts.reduce((a, b) => a + b, 0)).toBe(1);
  });
});

describe("IANA analytics calendar buckets", () => {
  it.each([
    ["2026-03-10T16:00:00Z", 23],
    ["2026-11-03T16:00:00Z", 25],
  ] as const)("covers all seven local days crossing DST at %s", (date, changedHours) => {
    const zone = "America/New_York";
    const window = rollingDayWindow(new Date(date), 7, zone);
    const buckets = analyticsBuckets(window.start, window.end, "1 day", zone);
    expect(buckets).toHaveLength(7);
    expect(buckets.some(b => (b.end.getTime() - b.start.getTime()) / 3600000 === changedHours)).toBe(true);
    expect(buckets.every(b => new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", hourCycle: "h23" }).format(b.start) === "00")).toBe(true);
    buckets.slice(1).forEach((bucket, i) => expect(bucket.start).toEqual(buckets[i].end));
  });
  it("keeps local month boundaries across DST and retains offset fallback", () => {
    const march = floorToLocalMonth(new Date("2026-03-20T12:00:00Z"), "America/New_York");
    expect(march.toISOString()).toBe("2026-03-01T05:00:00.000Z");
    expect(addLocalMonths(march, 1, "America/New_York").toISOString()).toBe("2026-04-01T04:00:00.000Z");
    expect(parseAnalyticsTimezone("bad/zone", -240)).toBe(-240);
    expect(parseAnalyticsTimezone("America/New_York", -240)).toBe("America/New_York");
  });
});

import { describe, it, expect } from "vitest";
import { afterCalendarDay, calendarDayStart } from "../userTimezone";
import { vacationReturnAt } from "../sellerAvailability";
import { validateShipBy, maxShipByDate } from "../preorderTerms";
import { chanceBasisPoints } from "../mysteryBox";

describe("seller calendar deadlines", () => {
  const tz = "America/Los_Angeles";
  it.each([
    ["2026-01-10", "2026-01-10T08:00:00.000Z"],
    ["2026-07-10", "2026-07-10T07:00:00.000Z"],
  ])("reopens at the start of %s locally", (day, iso) => {
    expect(calendarDayStart(day, tz).toISOString()).toBe(iso);
    expect(vacationReturnAt(new Date(day), tz).toISOString()).toBe(iso);
  });
  it("keeps positive-offset sellers on their selected date", () => {
    const first = calendarDayStart("2026-11-05", "Asia/Tokyo");
    expect(first.toISOString()).toBe("2026-11-04T15:00:00.000Z");
    expect(vacationReturnAt(first, "Asia/Tokyo")).toEqual(first);
  });
  it.each([
    ["2026-03-08", "2026-03-09T07:00:00.000Z", 23],
    ["2026-11-01", "2026-11-02T08:00:00.000Z", 25],
  ])("waits for the entire DST day %s", (day, end, hours) => {
    const boundary = afterCalendarDay(new Date(day), tz);
    expect(boundary.toISOString()).toBe(end);
    expect(boundary.getTime() - calendarDayStart(day, tz).getTime()).toBe(hours * 3_600_000);
  });
  it("rejects impossible calendar dates", () => {
    expect(() => calendarDayStart("2026-02-30", tz)).toThrow();
  });
  it("allows tomorrow after UTC has already changed day", () => {
    const now = new Date("2026-11-05T03:00:00Z"); // Nov 4, 7 PM Pacific
    expect(validateShipBy({ shipBy: new Date("2026-11-05"), now, timeZone: tz }).ok).toBe(true);
    expect(validateShipBy({ shipBy: new Date("2026-11-04"), now, timeZone: tz }).ok).toBe(false);
    expect(maxShipByDate({ now, timeZone: tz }).toISOString()).toBe("2027-01-03T00:00:00.000Z");
  });
});

describe("exact mystery odds", () => {
  it("assigns equal-weight remainders deterministically", () => {
    expect(chanceBasisPoints([1, 1, 1])).toEqual([3334, 3333, 3333]);
  });
  it("totals 100% for every supported pool length", () => {
    for (let count = 1; count <= 50; count++) {
      const weights = Array.from({ length: count }, (_, i) => (i * 97 % 1000) + 1);
      const odds = chanceBasisPoints(weights);
      expect(odds.reduce((a, b) => a + b, 0)).toBe(10_000);
      expect(odds.every(Number.isInteger)).toBe(true);
    }
  });
  it("handles empty pools and rejects invalid weights", () => {
    expect(chanceBasisPoints([])).toEqual([]);
    expect(() => chanceBasisPoints([0])).toThrow();
  });
});

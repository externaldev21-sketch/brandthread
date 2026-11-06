/**
 * Pure time-bucketing helpers for the seller analytics endpoints. Kept free of
 * any DB/Express imports so they can be unit tested without a live database.
 */

import { isValidTimezone, localParts, zonedToUtc } from "./awaySchedule";

export type AnalyticsTimezone = number | string;
export const DAY_MS = 24 * 60 * 60 * 1000;
export const TEN_MIN_MS = 10 * 60 * 1000;

/**
 * Parses the caller's timezone offset (minutes east of UTC, i.e. -Date#getTimezoneOffset())
 * so day/hour boundaries land on the seller's local calendar day and clock hour instead of
 * the server's. Falls back to UTC when missing/invalid.
 */
export function parseTzOffsetMinutes(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-840, Math.min(840, Math.round(n)));
}

export function parseAnalyticsTimezone(rawZone: unknown, rawOffset: unknown): AnalyticsTimezone {
  return isValidTimezone(rawZone) ? rawZone : parseTzOffsetMinutes(rawOffset);
}

function wallDate(date: Date, zone: AnalyticsTimezone): Date {
  if (typeof zone === "number") return new Date(date.getTime() + zone * 60_000);
  const p = localParts(date, zone);
  return new Date(Date.UTC(p.year, p.month - 1, p.day, Math.floor(p.minute / 60), p.minute % 60,
    date.getUTCSeconds(), date.getUTCMilliseconds()));
}

function fromWall(date: Date, zone: AnalyticsTimezone): Date {
  if (typeof zone === "number") return new Date(date.getTime() - zone * 60_000);
  return new Date(zonedToUtc(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(),
    date.getUTCHours() * 60 + date.getUTCMinutes(), zone) + date.getUTCSeconds() * 1000 + date.getUTCMilliseconds());
}

export function addLocalDays(date: Date, days: number, zone: AnalyticsTimezone): Date {
  const local = wallDate(date, zone);
  local.setUTCDate(local.getUTCDate() + days);
  return fromWall(local, zone);
}

/** Floors `date` to the nearest `stepMs` boundary, measured in the given local timezone. */
export function floorToLocalStep(date: Date, stepMs: number, tzOffsetMinutes: AnalyticsTimezone): Date {
  const localMs = wallDate(date, tzOffsetMinutes).getTime();
  const flooredLocalMs = Math.floor(localMs / stepMs) * stepMs;
  // Sub-day buckets must retain the actual offset in the repeated DST hour.
  return stepMs < DAY_MS
    ? new Date(flooredLocalMs - (localMs - date.getTime()))
    : fromWall(new Date(flooredLocalMs), tzOffsetMinutes);
}

/**
 * The immediately preceding period of the same local-calendar length as [start, end) — e.g.
 * yesterday for "today", the prior week for "this week" — used for a real
 * period-over-period comparison instead of a fabricated one.
 */
export function previousPeriod(start: Date, end: Date, zone: AnalyticsTimezone = 0): { start: Date; end: Date } {
  const localStart = wallDate(start, zone);
  const periodMs = wallDate(end, zone).getTime() - localStart.getTime();
  return { start: fromWall(new Date(localStart.getTime() - periodMs), zone), end: start };
}

/**
 * Floors `date` to the first of its local calendar month (at local midnight),
 * in the given local timezone. Unlike `floorToLocalStep`, month length is
 * variable, so this works in local calendar fields rather than a fixed ms
 * step.
 */
export function floorToLocalMonth(date: Date, tzOffsetMinutes: AnalyticsTimezone): Date {
  const local = wallDate(date, tzOffsetMinutes);
  const flooredLocalMs = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1);
  return fromWall(new Date(flooredLocalMs), tzOffsetMinutes);
}

/**
 * Adds `months` calendar months to `date` in the given local timezone (may be
 * negative). Used to build month-bucketed windows (Year/All ranges) where a
 * fixed ms step would drift across months of different lengths.
 */
export function addLocalMonths(date: Date, months: number, tzOffsetMinutes: AnalyticsTimezone): Date {
  const local = wallDate(date, tzOffsetMinutes);
  const shiftedLocalMs = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth() + months,
    local.getUTCDate(),
    local.getUTCHours(),
    local.getUTCMinutes(),
    local.getUTCSeconds(),
  );
  return fromWall(new Date(shiftedLocalMs), tzOffsetMinutes);
}

/**
 * Floors `date` to the most recent SUNDAY at local midnight, in the given
 * local timezone — the "Week" range's calendar week starts Sunday (not the
 * ISO Monday-first convention), per product decision.
 */
export function floorToLocalWeek(date: Date, tzOffsetMinutes: AnalyticsTimezone): Date {
  const local = wallDate(date, tzOffsetMinutes);
  const dayOfWeek = local.getUTCDay(); // 0 = Sunday .. 6 = Saturday
  const flooredLocalMs = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - dayOfWeek);
  return fromWall(new Date(flooredLocalMs), tzOffsetMinutes);
}

/**
 * Floors `date` to local January 1st at local midnight, in the given local
 * timezone — the "Year" range is the current CALENDAR year (Jan–Dec), not a
 * trailing 12-month window.
 */
export function floorToLocalYear(date: Date, tzOffsetMinutes: AnalyticsTimezone): Date {
  const local = wallDate(date, tzOffsetMinutes);
  const flooredLocalMs = Date.UTC(local.getUTCFullYear(), 0, 1);
  return fromWall(new Date(flooredLocalMs), tzOffsetMinutes);
}

/**
 * Caps `naturalEnd` (the range's full, calendar-defined end — e.g. next
 * Sunday for this week, Jan 1 next year for this year) at the end of the
 * bucket containing `now`, so a range never returns buckets for a future
 * hour/day/month that hasn't happened yet — no fake flat zeros drawn ahead
 * of the present moment. `stepMs` must be the bucket step in milliseconds
 * for FIXED-length steps (hour/day/week); for variable-length steps
 * (month/year) pass the already-computed "current bucket's own end" as
 * `currentBucketEnd` instead and leave `stepMs` undefined.
 */
export function capEndAtNow(
  naturalEnd: Date,
  now: Date,
  opts: { stepMs?: number; currentBucketEnd?: Date; tzOffsetMinutes: AnalyticsTimezone },
): Date {
  const currentBucketEnd = opts.currentBucketEnd
    ?? (opts.stepMs === DAY_MS
      ? addLocalDays(floorToLocalStep(now, DAY_MS, opts.tzOffsetMinutes), 1, opts.tzOffsetMinutes)
      : new Date(floorToLocalStep(now, opts.stepMs!, opts.tzOffsetMinutes).getTime() + opts.stepMs!));
  return new Date(Math.min(naturalEnd.getTime(), currentBucketEnd.getTime()));
}

/** Rolling-window range keys for GET /api/analytics/home ("last N days", today included). */
export const ROLLING_DAY_RANGES = { "7d": 7, "30d": 30, "90d": 90 } as const;
export type RollingDayRange = keyof typeof ROLLING_DAY_RANGES;

/**
 * A rolling "last N days" window that INCLUDES today: starts at local
 * midnight N-1 days ago and ends at the end of today, so no future day is
 * drawn. Bucketed daily. Unlike the calendar "week"/"month" ranges, the
 * window is always exactly N days long, so `previousPeriod` of it is always
 * the N calendar days right before it (UTC duration can vary across DST).
 */
export function rollingDayWindow(now: Date, days: number, tzOffsetMinutes: AnalyticsTimezone): { start: Date; end: Date } {
  const today = floorToLocalStep(now, DAY_MS, tzOffsetMinutes);
  const start = addLocalDays(today, -(days - 1), tzOffsetMinutes);
  const end = addLocalDays(today, 1, tzOffsetMinutes);
  return { start, end };
}

/** Calendar buckets have variable UTC duration at DST, unlike live/hour buckets. */
export function analyticsBuckets(start: Date, end: Date, step: string, zone: AnalyticsTimezone): Array<{ start: Date; end: Date }> {
  const result: Array<{ start: Date; end: Date }> = [];
  for (let cursor = start; cursor < end;) {
    let next = step === "1 month" ? addLocalMonths(cursor, 1, zone)
      : step === "1 week" ? addLocalDays(cursor, 7, zone)
      : step === "1 day" ? addLocalDays(cursor, 1, zone)
      : new Date(cursor.getTime() + (step === "10 minutes" ? TEN_MIN_MS : 60 * 60 * 1000));
    if (next <= cursor) next = new Date(cursor.getTime() + DAY_MS);
    result.push({ start: cursor, end: new Date(Math.min(next.getTime(), end.getTime())) });
    cursor = next;
  }
  return result;
}

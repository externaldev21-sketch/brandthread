import { formatMoney } from '@/lib/format';

/**
 * Scales a positive magnitude to a K/M/B suffix, e.g. 12_400 -> "12.4K". A
 * value whose rounded form would read 1000 in its unit (999_600 -> "1000K")
 * moves up one unit instead ("1.0M").
 */
function scaleWithSuffix(magnitude: number): string {
  const units: Array<[number, string]> = [[1_000, 'K'], [1_000_000, 'M'], [1_000_000_000, 'B']];
  for (let i = units.length - 1; i >= 0; i -= 1) {
    const [threshold, suffix] = units[i];
    if (magnitude >= threshold) {
      const format = (t: number) => {
        const scaled = magnitude / t;
        return scaled.toFixed(scaled >= 100 ? 0 : 1);
      };
      const text = format(threshold);
      const up = units[i + 1];
      if (up && parseFloat(text) >= 1000) return `${format(up[0])}${up[1]}`;
      return `${text}${suffix}`;
    }
  }
  return String(Math.round(magnitude));
}

/**
 * Compact currency for a big, bold dashboard number that must never truncate:
 * under $1,000 shows the exact amount ($842, $842.50); at or above it, a
 * compact form ($12.4K, $1.2M). Pair with the exact value (formatMoney) for a
 * long-press/tap reveal.
 */
export function formatCentsCompact(cents: number): string {
  if (typeof cents !== 'number' || !Number.isFinite(cents)) return '—';
  cents = Math.round(cents);
  if (!Number.isSafeInteger(cents)) return '—';
  const sign = cents < 0 ? '-' : '';
  const dollars = Math.abs(cents) / 100;
  if (dollars < 1000) return formatMoney(cents);
  return `${sign}$${scaleWithSuffix(dollars).replace(/\.0(?=[KMB]$)/, '')}`;
}

/**
 * Compact whole-dollar label for chart axes and bar values: whole dollars
 * under $1,000 ("$842"), then the same K/M/B form as every other short
 * number in the app ("$1.2K", "$12.4K") — one rule, uppercase suffix.
 */
export function formatDollarsCompact(cents: number): string {
  if (typeof cents !== 'number' || !Number.isFinite(cents)) return '—';
  cents = Math.round(cents);
  if (!Number.isSafeInteger(cents)) return '—';
  const sign = cents < 0 ? '-' : '';
  const dollars = Math.round(Math.abs(cents) / 100);
  if (dollars < 1000) return `${sign}$${dollars}`;
  const short = dollars < 10_000 ? tryScale(dollars, 1_000, 'K') : formatCompactCount(dollars);
  return `${sign}$${short}`;
}

/**
 * One decimal place, scaled by threshold, with its suffix — but only when
 * the rounded result still fits under 1000 in that unit (e.g. 999.95K must
 * not render as "1000.0K"); returns null to signal the caller should retry
 * one unit up instead.
 */
function tryScale(magnitude: number, threshold: number, suffix: string): string | null {
  const fixed = (magnitude / threshold).toFixed(1);
  if (parseFloat(fixed) >= 1000) return null;
  return `${fixed.endsWith('.0') ? fixed.slice(0, -2) : fixed}${suffix}`;
}

/**
 * Instagram/TikTok-style compact count, guaranteed to never overflow a
 * fixed-width stat cell: exact value with commas under 10,000, then K/M/B
 * with at most one decimal (trailing .0 dropped). A value whose rounded K
 * (or M) form would hit 1000 promotes to the next unit instead of showing
 * e.g. "1000.0K" (see formatCompactCount.test.ts for the exact edge cases).
 * This is the single source of truth for every count in the app — likes,
 * comments, shares, view/viewer counts, and follower/following/post totals.
 */
export function formatCompactCount(value: number | null | undefined): string {
  const sign = Number(value) < 0 ? '-' : '';
  const magnitude = Math.max(0, Math.floor(Math.abs(Number(value) || 0)));
  if (magnitude < 10_000) return `${sign}${magnitude.toLocaleString('en-US')}`;
  const scaled = magnitude < 1_000_000
    ? tryScale(magnitude, 1_000, 'K') ?? tryScale(magnitude, 1_000_000, 'M') ?? tryScale(magnitude, 1_000_000_000, 'B')
    : magnitude < 1_000_000_000
      ? tryScale(magnitude, 1_000_000, 'M') ?? tryScale(magnitude, 1_000_000_000, 'B')
      : tryScale(magnitude, 1_000_000_000, 'B');
  return `${sign}${scaled ?? String(magnitude)}`;
}

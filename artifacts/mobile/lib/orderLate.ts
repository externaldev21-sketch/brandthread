/**
 * "Late" = a paid order that still hasn't shipped more than two business days after it
 * was paid (or created, when the row has no payment timestamp).
 *
 * The same local time two weekdays later is not late yet; one millisecond past is. Shipped, delivered,
 * cancelled, refunded and disputed orders are never late, nor is an order
 * with tracking on it, nor an unpaid one (nothing to ship until it's paid).
 */
import type { OrderStatus, PaymentStatus } from '@/services/orderTypes';
import { deviceTimeZone } from './deviceTimeZone';
import { getTimeZoneOffsetMinutes, zonedTimeToUtc } from './dropSchedule';

/** Nominal duration on consecutive weekdays; actual checks skip local weekends. */
export const LATE_AFTER_MS = 48 * 60 * 60 * 1000;

const SHIPPABLE: ReadonlySet<OrderStatus> = new Set<OrderStatus>(['new', 'processing', 'ready_to_ship']);
const UNPAID: ReadonlySet<string> = new Set(['pending', 'authorized', 'failed', 'voided']);

export interface LateCheckOrder {
  status: OrderStatus;
  paymentStatus: PaymentStatus | string;
  createdAt: string;
  paidAt?: string | null;
  sellerTimezone?: string | null;
  isPreOrder?: boolean;
  preOrderEstShipDate?: string | null;
  preOrder?: { estimatedShipDate?: string | null };
  shipments?: ReadonlyArray<{ trackingNumber?: string | null }>;
}

export function isOrderLate(order: LateCheckOrder, now: Date | number = Date.now(), timeZone = order.sellerTimezone || deviceTimeZone() || 'UTC'): boolean {
  if (!SHIPPABLE.has(order.status)) return false;
  if (UNPAID.has(order.paymentStatus)) return false;
  if (order.shipments?.some(s => !!s.trackingNumber)) return false;
  const nowMs = typeof now === 'number' ? now : now.getTime();
  if (order.isPreOrder || order.preOrder || order.preOrderEstShipDate) {
    const promised = order.preOrderEstShipDate || order.preOrder?.estimatedShipDate;
    if (!promised) return false;
    // Date-only promises include the whole shipping day, not midnight UTC.
    const day = /^(\d{4})-(\d{2})-(\d{2})(?:$|T00:00:00(?:\.000)?Z$)/.exec(promised);
    const deadline = day
      ? zonedTimeToUtc({ year: Number(day[1]), month: Number(day[2]), day: Number(day[3]) + 1, hour: 0, minute: 0 }, timeZone).getTime()
      : Date.parse(promised);
    return Number.isFinite(deadline) && (day ? nowMs >= deadline : nowMs > deadline);
  }
  const since = Date.parse(order.paidAt || order.createdAt);
  if (!Number.isFinite(since)) return false;
  const wholeSecond = Math.floor(since / 1000) * 1000;
  const local = new Date(since + getTimeZoneOffsetMinutes(wholeSecond, timeZone) * 60_000);
  let days = 0;
  while (days < 2) {
    local.setUTCDate(local.getUTCDate() + 1);
    if (local.getUTCDay() !== 0 && local.getUTCDay() !== 6) days++;
  }
  const deadline = zonedTimeToUtc({
    year: local.getUTCFullYear(), month: local.getUTCMonth() + 1, day: local.getUTCDate(),
    hour: local.getUTCHours(), minute: local.getUTCMinutes(), second: local.getUTCSeconds(),
  }, timeZone).getTime() + local.getUTCMilliseconds();
  return nowMs > deadline;
}

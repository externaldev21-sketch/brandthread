import { and, asc, eq, isNull, lte } from "drizzle-orm";
import { db, deliveryNotificationIntents } from "@workspace/db";
import { publishNotification } from "../../routes/notifications-feed";
import { withOrderImage } from "../orderItemImages";
import { logger } from "../logger";

/** No retry limit: outages must not permanently discard committed notices. */
export function deliveryNoticeRetryMs(attempt: number): number {
  return Math.min(6 * 3_600_000, 60_000 * 2 ** Math.min(Math.max(attempt - 1, 0), 9));
}

/**
 * Hold one row lock through publication and acknowledgement, not a time-based
 * lease that can expire while another worker is still sending. A crash releases
 * the lock; replay uses the intent UUID for both feed and per-device push dedupe.
 * Expo itself is at-least-once: an unknown provider outcome cannot be made
 * exactly-once, but confirmed token deliveries are never deliberately resent.
 */
export async function drainDeliveryNotificationIntents(
  { now = new Date(), limit = 100, orderId }: { now?: Date; limit?: number; orderId?: string } = {},
): Promise<number> {
  let completed = 0;
  for (let index = 0; index < limit; index++) {
    const result = await db.transaction(async (tx) => {
      const [intent] = await tx.select().from(deliveryNotificationIntents)
        .where(and(
          isNull(deliveryNotificationIntents.completedAt),
          lte(deliveryNotificationIntents.nextAttemptAt, now),
          orderId ? eq(deliveryNotificationIntents.orderId, orderId) : undefined,
        ))
        .orderBy(asc(deliveryNotificationIntents.nextAttemptAt))
        .limit(1).for("update", { skipLocked: true });
      if (!intent) return "empty";
      try {
        await publishNotification(await withOrderImage(intent.orderId, {
          ...intent.payload, durableDeliveryId: intent.id,
        }));
        await tx.update(deliveryNotificationIntents).set({
          completedAt: now, attempts: intent.attempts + 1,
        }).where(eq(deliveryNotificationIntents.id, intent.id));
        return "completed";
      } catch (err) {
        await tx.update(deliveryNotificationIntents).set({
          attempts: intent.attempts + 1,
          nextAttemptAt: new Date(now.valueOf() + deliveryNoticeRetryMs(intent.attempts + 1)),
        }).where(eq(deliveryNotificationIntents.id, intent.id));
        logger.warn({ err, intentId: intent.id, orderId: intent.orderId, attempts: intent.attempts + 1 },
          "Delivery notice failed; durable intent will retry");
        return "retry";
      }
    });
    if (result === "empty") break;
    if (result === "completed") completed++;
  }
  return completed;
}

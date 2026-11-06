import { and, asc, eq, isNull, lte, sql } from "drizzle-orm";
import { db, deliveryNotificationIntents, orders } from "@workspace/db";
import { buyerEmailOf } from "../orderNotifications";
import { sendReceiptCheckEmail } from "../brandthreadEmail";
import { notReceivedReasonSql } from "./autoRefund";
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
        if (intent.payload.type === "receipt_check") {
          const itemId = intent.eventKey.slice("receipt-check/".length);
          const responded = await tx.execute(sql`SELECT 1 FROM order_items i
            JOIN orders o ON o.id = i.order_id
            WHERE i.id = ${itemId}::uuid
              AND (i.delivered_at IS NOT NULL OR i.refunded_at IS NOT NULL
                OR i.receipt_timeout_at IS NOT NULL OR o.status IN ('cancelled', 'refunded', 'refund_pending')
                OR EXISTS (SELECT 1 FROM returns r WHERE r.order_id = o.id
                  AND ${notReceivedReasonSql(sql`r.reason`)})) LIMIT 1`);
          const promptedAt = intent.payload.receiptPromptedAt;
          if (responded.rows.length || (promptedAt
            && Date.parse(promptedAt) + 7 * 86_400_000 <= now.valueOf())) {
            await tx.update(deliveryNotificationIntents).set({ completedAt: now })
              .where(eq(deliveryNotificationIntents.id, intent.id));
            return "completed";
          }
        }
        await publishNotification(await withOrderImage(intent.orderId, {
          ...intent.payload, durableDeliveryId: intent.id,
        }));
        if (intent.payload.type === "receipt_check") {
          // Start the response window when the notice is published, not after
          // an email-provider outage ends. Email keeps its independent retry.
          await tx.update(deliveryNotificationIntents).set({
            payload: { ...intent.payload, receiptPromptedAt: intent.payload.receiptPromptedAt ?? now.toISOString() },
          }).where(eq(deliveryNotificationIntents.id, intent.id));
          const [order] = await tx.select().from(orders).where(eq(orders.id, intent.orderId));
          const email = order && await buyerEmailOf(order);
          if (email && !(await sendReceiptCheckEmail(email, intent.orderId, `receipt-check/${intent.id}`))) {
            throw new Error("Receipt-check email not accepted; retry pending");
          }
        }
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

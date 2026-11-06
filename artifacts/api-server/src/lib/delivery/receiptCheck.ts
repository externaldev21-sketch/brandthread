import { sql, eq } from "drizzle-orm";
import { db, orders, deliveryNotificationIntents } from "@workspace/db";
import { payoutBufferDays } from "./policy";
import { notReceivedReasonSql } from "./autoRefund";
import { drainDeliveryNotificationIntents } from "./notificationOutbox";

export const RECEIPT_REPLY_DAYS = 7;

/** Same item/shipment boundary as the automatic-refund sweep. */
function eligible(now: Date) {
  const tracking = sql`COALESCE(i.tracking_number, CASE WHEN NOT EXISTS (
    SELECT 1 FROM order_items j WHERE j.order_id = o.id AND j.tracking_number IS NOT NULL)
    THEN o.tracking_number END)`;
  const status = sql`CASE WHEN i.tracking_number IS NOT NULL THEN i.tracking_status ELSE o.tracking_status END`;
  return sql`i.deliver_by < ${now} AND i.delivered_at IS NULL AND i.refunded_at IS NULL
    AND i.receipt_timeout_at IS NULL
    AND ${status} IS DISTINCT FROM 'delivered'
    AND ${status} IS DISTINCT FROM 'exception' AND ${status} IS DISTINCT FROM 'returned_to_sender'
    AND EXISTS (SELECT 1 FROM order_tracking_events e WHERE e.order_id = o.id
      AND e.tracking_number = ${tracking} AND e.status IN ('in_transit', 'out_for_delivery'))
    AND NOT EXISTS (SELECT 1 FROM returns r WHERE r.order_id = o.id
      AND ${notReceivedReasonSql(sql`r.reason`)})`;
}

/** Existing delivery job owns retries. Row locks serialize claims with delivery/refunds. */
export async function runReceiptChecks(now = new Date()): Promise<void> {
  const candidates = await db.execute<{ id: string }>(sql`
    SELECT o.id FROM orders o WHERE o.buyer_id IS NOT NULL
      AND o.status NOT IN ('cancelled', 'refunded', 'refund_pending')
      AND EXISTS (SELECT 1 FROM order_items i WHERE i.order_id = o.id AND ${eligible(now)})
      AND EXISTS (SELECT 1 FROM order_items i WHERE i.order_id = o.id AND ${eligible(now)}
        AND (NOT EXISTS (SELECT 1 FROM delivery_notification_intents n WHERE n.event_key = 'receipt-check/' || i.id::text)
          OR EXISTS (SELECT 1 FROM delivery_notification_intents n
            WHERE n.event_key = 'receipt-check/' || i.id::text
              AND coalesce((n.payload->>'receiptPromptedAt')::timestamptz, n.completed_at)
                <= ${new Date(now.valueOf() - RECEIPT_REPLY_DAYS * 86_400_000)})))
    ORDER BY o.created_at LIMIT 100`);
  for (const candidate of candidates.rows) {
    await db.transaction(async (tx) => {
      const [order] = await tx.select().from(orders).where(eq(orders.id, candidate.id)).for("update");
      if (!order?.buyerId || ["cancelled", "refunded", "refund_pending"].includes(order.status)) return;
      const items = await tx.execute<{ id: string }>(sql`SELECT i.id FROM order_items i
        JOIN orders o ON o.id = i.order_id WHERE o.id = ${order.id}::uuid AND ${eligible(now)}`);
      for (const item of items.rows) {
        const eventKey = `receipt-check/${item.id}`;
        const [notice] = await tx.insert(deliveryNotificationIntents).values({
          orderId: order.id, userId: order.buyerId, eventKey,
          payload: {
            userId: order.buyerId, category: "orders", pushCategory: "order", type: "receipt_check",
            title: "Did your order arrive?",
            body: `Please open order #${order.orderNumber} to confirm receipt or report it missing. If you don't reply within ${RECEIPT_REPLY_DAYS} days, the seller's ${payoutBufferDays()}-day payout clock starts. This is not carrier-confirmed delivery.`,
            targetId: order.id, targetType: "buyer_order",
          },
          nextAttemptAt: now,
        }).onConflictDoNothing().returning();
        // A newly queued notice cannot time out before it has actually been delivered.
        if (notice) continue;
        await tx.execute(sql`UPDATE order_items SET receipt_timeout_at = (
            SELECT coalesce((n.payload->>'receiptPromptedAt')::timestamptz, n.completed_at)
                + ${RECEIPT_REPLY_DAYS} * interval '1 day'
              FROM delivery_notification_intents n WHERE n.event_key = ${eventKey})
          WHERE id = ${item.id}::uuid AND EXISTS (
            SELECT 1 FROM delivery_notification_intents n WHERE n.event_key = ${eventKey}
              AND coalesce((n.payload->>'receiptPromptedAt')::timestamptz, n.completed_at)
                <= ${new Date(now.valueOf() - RECEIPT_REPLY_DAYS * 86_400_000)})`);
      }
      await tx.execute(sql`UPDATE orders o SET payout_timeout_at = (
          SELECT max(coalesce(i.delivered_at, i.receipt_timeout_at)) FROM order_items i
            WHERE i.order_id = o.id AND i.refunded_at IS NULL),
        payout_release_at = (SELECT max(coalesce(i.delivered_at, i.receipt_timeout_at))
          FROM order_items i WHERE i.order_id = o.id AND i.refunded_at IS NULL)
          + ${payoutBufferDays()} * interval '1 day', updated_at = ${now}
        WHERE o.id = ${order.id}::uuid AND o.delivered_at IS NULL AND o.payout_timeout_at IS NULL
          AND EXISTS (SELECT 1 FROM order_items i WHERE i.order_id = o.id AND i.receipt_timeout_at IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM order_items i WHERE i.order_id = o.id AND i.refunded_at IS NULL
            AND i.delivered_at IS NULL AND i.receipt_timeout_at IS NULL)`);
    });
  }
  await drainDeliveryNotificationIntents({ now });
}

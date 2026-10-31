/**
 * Delivery-guarantee notifications (Activity feed + push, via
 * publishNotification). Extension/review notices are enqueued transactionally;
 * the other notices remain best-effort. Buyer rows open the buyer's order
 * screen (`buyer_order`), seller rows the seller's (`order`).
 */
import { eq } from "drizzle-orm";
import { db, deliveryNotificationIntents, users } from "@workspace/db";
import type { DbExecutor } from "../money/ledger";
import { publishNotification } from "../../routes/notifications-feed";
import { logger } from "../logger";
import { withOrderImage } from "../orderItemImages";
import { buyerEmailOf, formatOrderCents } from "../orderNotifications";
import { sendOrderDeliveredEmail } from "../brandthreadEmail";
import { formatDeadline, warningLabel } from "./policy";
import { carrierTrackingUrl } from "./trackingUrl";

type Notify = Parameters<typeof publishNotification>[0];

async function send(input: Notify): Promise<void> {
  try {
    // Every row here targets an order: show its product (item 55).
    await publishNotification(input.targetId ? await withOrderImage(input.targetId, input) : input);
  } catch (err) {
    logger.warn({ err, type: input.type, targetId: input.targetId }, "Delivery notification failed");
  }
}

async function timeZoneOf(userId: string | null): Promise<string | null> {
  if (!userId) return null;
  const [row] = await db.select({ tz: users.quietHoursTimezone }).from(users)
    .where(eq(users.clerkId, userId)).limit(1);
  return row?.tz ?? null;
}

type OrderRef = { id: string; orderNumber: string; buyerId: string | null; ownerId: string };

export async function enqueueTransitExtension(
  tx: DbExecutor,
  order: OrderRef,
  item: { id: string; deliver_by: Date; tracking_number: string; carrier: string | null },
): Promise<void> {
  const deadline = formatDeadline(new Date(item.deliver_by), null);
  const tracking = carrierTrackingUrl(item.carrier, item.tracking_number);
  for (const userId of new Set([order.buyerId, order.ownerId].filter((id): id is string => !!id))) {
    await tx.insert(deliveryNotificationIntents).values({
      orderId: order.id, eventKey: `transit-extension/${item.id}`, userId, nextAttemptAt: new Date(),
      payload: {
        userId, category: "orders", pushCategory: "order",
        type: "order_delivery_extended", title: "Your package is still moving",
        body: `Order #${order.orderNumber} is still on its way. The delivery deadline has been extended once to ${deadline}. If it hasn't arrived by then, it will be refunded automatically. Track it: ${tracking}`,
        targetId: order.id, targetType: userId === order.ownerId ? "order" : "buyer_order",
      },
    }).onConflictDoNothing();
  }
}

export async function enqueueDeliveredAfterRefund(tx: DbExecutor, order: OrderRef): Promise<void> {
  await tx.insert(deliveryNotificationIntents).values({
    orderId: order.id, eventKey: `delivered-after-refund/${order.id}`, userId: order.ownerId, nextAttemptAt: new Date(),
    payload: {
      userId: order.ownerId, category: "orders", pushCategory: "order",
      type: "order_delivered_after_refund", title: "Refunded order delivered — review needed",
      body: `The carrier reports delivery of order #${order.orderNumber} after an automatic refund. It has been flagged for admin review. Contact the buyer to arrange next steps.`,
      targetId: order.id, targetType: "order",
    },
  }).onConflictDoNothing();
}

export async function notifyTransitExtension(
  order: OrderRef,
  item: { deliver_by: Date; tracking_number: string; carrier: string | null },
): Promise<void> {
  const deadline = formatDeadline(new Date(item.deliver_by), null);
  const tracking = carrierTrackingUrl(item.carrier, item.tracking_number);
  for (const userId of [order.buyerId, order.ownerId].filter((id): id is string => !!id)) {
    await send({
      userId, category: "orders", pushCategory: "order",
      type: "order_delivery_extended", title: "Your package is still moving",
      body: `Order #${order.orderNumber} is still on its way. The delivery deadline has been extended once to ${deadline}. If it hasn't arrived by then, it will be refunded automatically. Track it: ${tracking}`,
      targetId: order.id, targetType: userId === order.ownerId ? "order" : "buyer_order",
    });
  }
}

export async function notifyDeliveredAfterRefund(order: OrderRef): Promise<void> {
  await send({
    userId: order.ownerId, category: "orders", pushCategory: "order",
    type: "order_delivered_after_refund", title: "Refunded order delivered — review needed",
    body: `The carrier reports delivery of order #${order.orderNumber} after an automatic refund. It has been flagged for admin review. Contact the buyer to arrange next steps.`,
    targetId: order.id, targetType: "order",
  });
}

export async function notifyBuyerPreparing(order: OrderRef): Promise<void> {
  if (!order.buyerId) return;
  await send({
    userId: order.buyerId, category: "orders", pushCategory: "order",
    type: "order_preparing", title: "The seller is preparing your order",
    body: `Order #${order.orderNumber} is being packed. We'll tell you when it ships.`,
    targetId: order.id, targetType: "buyer_order",
  });
}

export async function notifyBuyerOutForDelivery(order: OrderRef): Promise<void> {
  if (!order.buyerId) return;
  await send({
    userId: order.buyerId, category: "orders", pushCategory: "order",
    type: "order_out_for_delivery", title: "Your package is arriving today",
    body: `Order #${order.orderNumber} is out for delivery today.`,
    targetId: order.id, targetType: "buyer_order",
  });
}

export async function notifyBuyerDelivered(
  order: OrderRef & { guestEmail?: string | null },
  partial: boolean,
  confirmedBy: "carrier" | "buyer" | "seller" = "carrier",
): Promise<void> {
  if (order.buyerId) {
    await send({
      userId: order.buyerId, category: "orders", pushCategory: "order",
      type: "order_delivered", title: partial ? "Part of your order was delivered" : "Your order was delivered",
      body: partial
        ? `Some items in order #${order.orderNumber} were delivered. The rest are still on the way.`
        : confirmedBy === "seller"
          ? `The seller marked order #${order.orderNumber} as delivered. If you haven't received it, report a problem from your order.`
          : `Order #${order.orderNumber} has been delivered.`,
      targetId: order.id, targetType: "buyer_order",
    });
  }
  // The buyer confirmed it themselves, so an email would only echo their tap.
  if (partial || confirmedBy === "buyer") return;
  try {
    const to = await buyerEmailOf({ buyerId: order.buyerId, guestEmail: order.guestEmail ?? null });
    if (!to) return;
    await sendOrderDeliveredEmail({ to, orderNumber: order.orderNumber, confirmedBy, idempotencyKey: `order-delivered/${order.id}` });
  } catch (err) {
    logger.warn({ err, orderId: order.id }, "Delivered email failed");
  }
}

export async function notifyAutoRefunded(order: OrderRef & { refundedCents: number; partial: boolean; windowDays: number }): Promise<void> {
  const amount = formatOrderCents(order.refundedCents);
  if (order.buyerId) {
    await send({
      userId: order.buyerId, category: "orders", pushCategory: "order",
      type: "order_auto_refunded", title: `You've been refunded ${amount}`,
      body: order.partial
        ? `Some items in order #${order.orderNumber} weren't delivered within ${order.windowDays} days, so ${amount} is on its way back to your original payment method.`
        : `Order #${order.orderNumber} wasn't delivered within ${order.windowDays} days, so ${amount} is on its way back to your original payment method.`,
      targetId: order.id, targetType: "buyer_order",
    });
  }
  await send({
    userId: order.ownerId, category: "orders",
    type: "order_auto_refunded_seller", title: `Order #${order.orderNumber} was auto-refunded`,
    body: `It wasn't delivered within ${order.windowDays} days, so the buyer was refunded ${amount}. You can no longer ship it.`,
    targetId: order.id, targetType: "order",
  });
}

export async function notifySellerDeadlineWarning(order: OrderRef & { deliverBy: Date }, level: number): Promise<void> {
  const tz = await timeZoneOf(order.ownerId);
  await send({
    userId: order.ownerId, category: "orders", pushCategory: "order",
    type: "order_refund_warning",
    title: `Order #${order.orderNumber} will be auto-refunded in ${warningLabel(level)}`,
    body: `Ship and add tracking or this order will be auto-refunded. It must be delivered by ${formatDeadline(order.deliverBy, tz)}.`,
    targetId: order.id, targetType: "order", cta: "Add tracking",
  });
}

export async function notifyBuyerDisputePaused(order: OrderRef): Promise<void> {
  if (!order.buyerId) return;
  await send({
    userId: order.buyerId, category: "orders",
    type: "order_refund_paused", title: "Automatic refund paused",
    body: `Order #${order.orderNumber} has an open payment dispute. We'll resume the delivery guarantee when it closes.`,
    targetId: order.id, targetType: "buyer_order",
  });
}

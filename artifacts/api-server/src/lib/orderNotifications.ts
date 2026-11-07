import { formatMoney as formatMoneyExact } from "./formatMoney";
/**
 * Order-lifecycle Activity notifications that had no row before (item 79):
 *
 *   buyer  · order_confirmed          — paid checkout created the order
 *                                       (mirror of the seller's existing
 *                                       new_order_received, same webhook)
 *   buyer  · order_cancelled          — buyer cancelled it themselves, or an
 *                                       item sold out mid-payment and it was
 *                                       auto-refunded
 *   seller · order_cancelled_by_buyer — mirror of the buyer's own cancel
 *   seller · order_cancelled_sold_out — a paid order oversold and was
 *                                       auto-refunded (mirror of the buyer's
 *                                       sold_out cancellation)
 *   seller · return_request_received  — a buyer asked to return an order
 *                                       (item 108; the buyer already got
 *                                       return_requested)
 *
 *   buyer  · order_shipped            — notifyBuyerOrderShipped: one copy for
 *                                       every path that ships an order (seller
 *                                       status/tracking, labels, Shopify)
 *
 * Every other transition already publishes (routes/orders.ts status and
 * tracking changes, webhooks-shippo/-shopify, dropLifecycle, returns). Copy
 * uses "Order #<orderNumber>" and VOICE.md money ("$1,240" / "$12.50"). Buyer rows
 * target `buyer_order` so a tap opens the buyer's order screen, never the
 * seller's. All best-effort: a notification failure never fails the order
 * operation that triggered it.
 */
import { eq } from "drizzle-orm";
import { db, users } from "@workspace/db";
import { publishNotification } from "../routes/notifications-feed";
import { actorFieldsFromProfile } from "./activityEvents";
import { profilesById } from "./safety";
import { logger } from "./logger";
import { formatMoney } from "./money/fees";
import { orderThumbnailPath } from "./orderItemImages";

export const formatOrderCents = (cents: number): string => formatMoneyExact(cents);

/** "Maya Lopez" → "Maya". Null when there is no usable name. */
export function firstNameOf(name: string | null | undefined): string | null {
  const first = name?.trim().split(/\s+/)[0];
  return first ? first : null;
}

/** "Desires Tee", or "Desires Tee and 2 more" for a multi-item order. Null without a product name. */
export function orderItemsLabel(productName: string | null | undefined, itemCount = 1): string | null {
  const name = productName?.trim();
  if (!name) return null;
  return itemCount > 1 ? `${name} and ${itemCount - 1} more` : name;
}

/**
 * The seller's new-order notification (docs/VOICE.md: lead with the person
 * and the thing). "Maya bought Desires Tee" · "$89 · Order #BT-00012". With
 * no buyer name it says "Someone"; with no product name, "placed an order".
 * The seller's first sale is the one notification that gets an "!".
 */
export function newOrderCopy(input: {
  buyerName?: string | null;
  productName?: string | null;
  itemCount?: number;
  orderNumber: string;
  totalCents: number;
  firstSale?: boolean;
}): { title: string; body: string } {
  const who = firstNameOf(input.buyerName) ?? "Someone";
  const items = orderItemsLabel(input.productName, input.itemCount);
  const sentence = items ? `${who} bought ${items}` : `${who} placed an order`;
  return {
    title: input.firstSale ? `First sale! ${sentence}` : sentence,
    body: `${formatMoney(input.totalCents)} · Order #${input.orderNumber}`,
  };
}

export async function notifyBuyerOrderConfirmed(input: {
  buyerId: string;
  orderId: string;
  orderNumber: string;
  totalCents: number;
  targetImageUrl?: string | null;
  productName?: string | null;
  itemCount?: number;
}): Promise<void> {
  const items = orderItemsLabel(input.productName, input.itemCount);
  try {
    await publishNotification({
      userId: input.buyerId,
      category: "orders",
      type: "order_confirmed",
      title: items ? `You bought ${items}` : "Order confirmed",
      body: `${formatMoney(input.totalCents)} · Order #${input.orderNumber}. We'll tell you when it ships.`,
      targetId: input.orderId,
      targetType: "buyer_order",
      targetImageUrl: input.targetImageUrl ?? null,
    });
  } catch (err) {
    logger.warn({ err, orderId: input.orderId }, "Order confirmed notification failed");
  }
}

/** Where transactional email for an order goes: the buyer's account email, else the guest checkout email. */
export async function buyerEmailOf(order: { buyerId: string | null; guestEmail: string | null }): Promise<string | null> {
  let recipient = order.guestEmail;
  if (order.buyerId) {
    const [buyer] = await db.select({ email: users.email }).from(users)
      .where(eq(users.clerkId, order.buyerId)).limit(1);
    recipient = buyer?.email ?? recipient;
  }
  return recipient?.trim() || null;
}

export function orderShippedCopy(input: {
  orderNumber: string;
  carrier?: string | null;
  trackingNumber?: string | null;
  partial?: boolean;
}): { title: string; body: string } {
  const via = input.carrier ? ` via ${input.carrier}` : "";
  const tracking = input.trackingNumber ? ` Tracking number: ${input.trackingNumber}.` : "";
  return input.partial
    ? {
      title: "Part of your order has shipped",
      body: `Some items in order #${input.orderNumber} are on their way${via}.${tracking}`,
    }
    : {
      title: "Your order has shipped",
      body: `Order #${input.orderNumber} is on its way${via}.${tracking}`,
    };
}

/** In-app + push. Opens the buyer's order screen, which links to the carrier's tracking page. */
export async function notifyBuyerOrderShipped(input: {
  buyerId: string;
  orderId: string;
  orderNumber: string;
  carrier?: string | null;
  trackingNumber?: string | null;
  partial?: boolean;
}): Promise<void> {
  try {
    await publishNotification({
      userId: input.buyerId,
      category: "orders",
      pushCategory: "order",
      type: "order_shipped",
      ...orderShippedCopy(input),
      targetId: input.orderId,
      targetType: "buyer_order",
    });
  } catch (err) {
    logger.warn({ err, orderId: input.orderId }, "Order shipped notification failed");
  }
}

export async function notifyBuyerOrderCancelled(input: {
  buyerId: string;
  orderId: string;
  orderNumber: string;
  refundedCents: number;
  reason: "buyer_cancelled" | "sold_out";
}): Promise<void> {
  const refund = input.refundedCents > 0
    ? ` Your ${formatMoney(input.refundedCents)} refund is on its way.`
    : "";
  const copy = input.reason === "sold_out"
    ? {
      title: "Order cancelled: item sold out",
      body: `An item in order #${input.orderNumber} sold out, so we cancelled the order.${refund}`,
    }
    : { title: "Order cancelled", body: `You cancelled order #${input.orderNumber}.${refund}` };
  try {
    await publishNotification({
      userId: input.buyerId,
      category: "orders",
      type: "order_cancelled",
      ...copy,
      targetId: input.orderId,
      targetType: "buyer_order",
      targetImageUrl: await orderThumbnailPath(input.orderId),
    });
  } catch (err) {
    logger.warn({ err, orderId: input.orderId }, "Order cancelled notification failed");
  }
}

/** The seller hears when a buyer cancels — the buyer is the row's actor. */
export async function notifySellerOrderCancelledByBuyer(input: {
  sellerId: string;
  buyerId: string;
  orderId: string;
  orderNumber: string;
  refundedCents: number;
}): Promise<void> {
  try {
    const profile = (await profilesById([input.buyerId])).get(input.buyerId);
    const actor = profile && !profile.deleted && !profile.suspended ? actorFieldsFromProfile(profile) : null;
    const who = actor?.actorName ?? "A buyer";
    const refund = input.refundedCents > 0 ? ` ${formatMoney(input.refundedCents)} refunded.` : "";
    await publishNotification({
      userId: input.sellerId,
      category: "orders",
      type: "order_cancelled_by_buyer",
      title: `${who} cancelled order #${input.orderNumber}`,
      body: `Items restocked.${refund}`,
      ...(actor ?? {}),
      targetId: input.orderId,
      targetType: "order",
      targetImageUrl: await orderThumbnailPath(input.orderId),
    });
  } catch (err) {
    logger.warn({ err, orderId: input.orderId }, "Seller order-cancelled notification failed");
  }
}

/**
 * The seller hears when a paid order was auto-refunded because an item sold
 * out while the buyer was paying — otherwise the order just appears
 * cancelled in their list with no explanation.
 */
export async function notifySellerOrderOversold(input: {
  sellerId: string;
  orderId: string;
  orderNumber: string;
  refundedCents: number;
  productNames: string[];
}): Promise<void> {
  try {
    const items = [...new Set(input.productNames)].join(", ");
    await publishNotification({
      userId: input.sellerId,
      category: "orders",
      type: "order_cancelled_sold_out",
      title: `Order #${input.orderNumber} refunded: sold out`,
      body: `${items || "An item"} sold out before this payment finished, so the buyer was refunded ${formatMoney(input.refundedCents)}. Update your stock to avoid this.`,
      targetId: input.orderId,
      targetType: "order",
    });
  } catch (err) {
    logger.warn({ err, orderId: input.orderId }, "Seller oversold notification failed");
  }
}

/** The seller hears when a buyer requests a return — the buyer is the actor; a tap opens /return-detail. */
export async function notifySellerReturnRequested(input: {
  sellerId: string;
  buyerId: string;
  returnId: string;
  orderNumber: string;
  /** The returned order, for the row's product thumbnail (item 55). */
  orderId?: string;
}): Promise<void> {
  try {
    const profile = (await profilesById([input.buyerId])).get(input.buyerId);
    const actor = profile && !profile.deleted && !profile.suspended ? actorFieldsFromProfile(profile) : null;
    const who = actor?.actorName ?? "A buyer";
    await publishNotification({
      userId: input.sellerId,
      category: "returns",
      type: "return_request_received",
      title: `${who} requested a return`,
      body: `Order #${input.orderNumber}. Approve or decline it.`,
      ...(actor ?? {}),
      targetId: input.returnId,
      targetType: "return",
      cta: "Review return",
      targetImageUrl: input.orderId ? await orderThumbnailPath(input.orderId) : null,
    });
  } catch (err) {
    logger.warn({ err, returnId: input.returnId }, "Seller return-requested notification failed");
  }
}

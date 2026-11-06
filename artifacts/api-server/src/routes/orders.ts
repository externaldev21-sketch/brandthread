import { Router, type Request, type Response } from "express";
import crypto from "node:crypto";
import { db, orders, orderItems, orderRefunds, customers, drops, productVariants, products, notificationsFeed, users, dropWallets, dropWalletTransactions, shopifyOrderLinks, orderTrackingEvents } from "@workspace/db";
import { eq, desc, sql, and, inArray } from "drizzle-orm";
import { finishListPage, parseListPage } from "../lib/pagination";
import { executeOrderRelease, requestOrderRelease } from "../lib/money/escrow";
import { withItemImageUrls, withItemProductIds } from "../lib/orderItemProducts";
import { orderGrossCents, refundOrder, RefundError } from "../lib/money/refunds";
import { creditOnlyFunding } from "../lib/money/creditOnlyRefund";
import { loadOrderListThumbs, ORDER_LIST_THUMB_LIMIT, withItemImages, withOrderImage } from "../lib/orderItemImages";

import { orderStatusMachine, type OrderStatus } from "../lib/money/stateMachines";
import { requireAuth } from "../middlewares/requireAuth";
import { teamContext, requireRole } from "../middlewares/requireRole";
import { logActivity, reqActor } from "../lib/activityLog";
import { publishNotification } from "./notifications-feed";
import { reversePurchasePointsOnce } from "./loyalty";
import { buildOrderStatusUpdate, orderStatusTransitionConflict } from "../lib/orderStatusPolicy";
import { logger } from "../lib/logger";
import { sendOrderShippingEmail } from "../lib/brandthreadEmail";
import { loadStoreBrandingForOrderSafe } from "../lib/orderReceipt";
import { withRiskView } from "../lib/risk/orderRisk";
import { reserveStockForOrder, restoreStockForOrder } from "../lib/stockReservation";
import { notifyStockRestored } from "../lib/stockNotifications";
import { recordDelivery, shipItems } from "../lib/delivery/deliveryState";
import { buyerEmailOf, orderShippedCopy } from "../lib/orderNotifications";
import { sellerMayMarkDelivered, validateTrackingNumber } from "../lib/shippingTracking";
import { notifyBuyerPreparing } from "../lib/delivery/notifications";
import { registerTrackingWithCarrier } from "../lib/delivery/trackingSync";
import { z } from "@workspace/api-zod";
import { bodyObject, centsLike, idArray, idParams, intLike, str, validateInput } from "../lib/commerceValidation";
import { formatRefundAmount, parseSellerRefundRequest, sellerRefundBlockedReason } from "../lib/sellerRefundRequest";
import { notifyOrderLiveActivity } from "../lib/liveActivityPush";
import { withOrderNumber } from "../lib/orderNumber";
import { giftResponse } from "../lib/giftOptions";
import { carrierTrackingUrl } from "../lib/delivery/buyerView";
import { isUuid } from "../lib/uuid";

const router = Router();
router.use(requireAuth);
// Resolve team membership: managers/staff act on the owner's store while the
// audit log keeps track of who actually performed each action.
router.use(teamContext());

// orders.id is a uuid column: comparing it to a non-uuid string makes
// Postgres throw, which surfaced as a 500. A malformed id names no order, so
// answer 404 before any handler queries. Oversized ids are left to the
// route's validateInput (400), as before.
router.param("id", (req, res, next, id) => {
  if (typeof id === "string" && id.length <= 200 && !isUuid(id)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  next();
});

// Largest value an int4 money column (total_cents etc.) can hold.
const MAX_INT4 = 2_147_483_647;

const TRACKING_STATUSES = [
  "label_created",
  "accepted",
  "in_transit",
  "out_for_delivery",
  "delivered",
  "exception",
  "returned_to_sender",
] as const;

type ShipmentEmailOrder = {
  id: string;
  buyerId: string | null;
  guestEmail: string | null;
  orderNumber: string;
  trackingNumber: string | null;
  carrier: string | null;
};

async function notifyOrderShipped(
  order: ShipmentEmailOrder,
  idempotencyKey = `order-shipped/${order.id}`,
  trackingUpdate = false,
): Promise<void> {
  const recipient = await buyerEmailOf(order);
  if (!recipient) {
    logger.warn({ orderId: order.id }, "Shipping email skipped because recipient is missing");
    return;
  }

  const sent = await sendOrderShippingEmail({
    to: recipient,
    orderNumber: order.orderNumber,
    carrier: order.carrier,
    trackingNumber: order.trackingNumber,
    trackingUrl: order.trackingNumber ? carrierTrackingUrl(order.carrier, order.trackingNumber) : null,
    trackingUpdate,
    store: await loadStoreBrandingForOrderSafe(order.id),
    idempotencyKey,
  });
  if (!sent) {
    logger.warn({ orderId: order.id }, "Shipping email delivery failed");
  }
}

/**
 * Buyer "Your order has shipped" (in-app + push). One copy for every ship
 * path (orderShippedCopy), opening the buyer's order screen, with the order's
 * product thumbnail. Fire-and-forget: a notification failure never fails the
 * seller's request.
 */
function publishBuyerShipped(input: {
  buyerId: string;
  orderId: string;
  orderNumber: string;
  carrier: string | null;
  trackingNumber: string | null;
}): void {
  withOrderImage(input.orderId, {
    userId:       input.buyerId,
    category:     "orders",
    pushCategory: "order",
    type:         "order_shipped",
    ...orderShippedCopy(input),
    targetId:     input.orderId,
    targetType:   "buyer_order",
  }).then(publishNotification).catch((err) => {
    logger.warn({ err, orderId: input.orderId }, "Order shipped notification failed");
  });
}

// ── Request schemas ──────────────────────────────────────────────────────────
// Shape/type/size guards only; the handlers keep their own business checks
// (status transitions, cancellation reasons, tracking enums) and messages.
const orderIdParams = idParams("id");

// Seller manual order. Not charged to anyone's card: it records an
// off-platform sale, so a client-entered custom-item price/shipping only sets
// the stored totals (variant prices are always resolved server-side).
const createOrderBody = bodyObject({
  customerId: str(160).nullish(),
  dropId: str(160).nullish(),
  items: z.array(z.object({
    variantId: str(160).nullish(),
    productName: str(500).optional(),
    variantLabel: str(500).nullish(),
    quantity: intLike(1, 10_000).optional(),
    priceCents: centsLike.nullish(),
  }).passthrough()).max(200),
  shippingCents: centsLike.optional(),
  notes: str(5_000).nullish(),
  shippingAddress: z.record(z.unknown()).nullish(),
});

const orderStatusBody = bodyObject({
  status: str(40),
  reason: str(80).nullish(),
  notes: z.string().max(2_000).nullish(),
});

const orderTrackingBody = bodyObject({
  trackingNumber: str(200).optional(),
  carrier: str(100).nullish(),
  trackingStatus: str(40).optional(),
  estimatedDelivery: str(40).nullish(),
});

const orderItemsTrackingBody = bodyObject({
  itemIds: idArray(500),
  trackingNumber: str(200),
  carrier: str(100).nullish(),
});

const fulfillmentChecklistBody = bodyObject({
  isPicked: z.boolean().optional(),
  isPacked: z.boolean().optional(),
});

// GET /api/orders
router.get("/", async (req, res) => {
  const ownerId = (req as any).clerkUserId as string;
  // Item 144 (seller chat buyer context panel): an optional buyerId filter
  // so a seller can pull just one buyer's order history with them — always
  // ANDed with the existing ownerId scope below, so this can only ever
  // narrow a seller's own orders down to one buyer, never expose another
  // seller's orders for that buyer.
  const buyerId = typeof req.query.buyerId === "string" && req.query.buyerId ? req.query.buyerId : null;
  // Opt-in ?limit=&offset=. The app calls this without params and derives
  // seller stats (ever-sold count, to-ship tile, badge) from the whole list,
  // so the default cap is deliberately very high — it bounds pathological
  // stores without changing what any real seller sees today.
  const page = parseListPage(req.query, { defaultLimit: 2000, maxLimit: 2000 });
  const fetched = await db
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      status: orders.status,
      totalCents: orders.totalCents,
      trackingNumber: orders.trackingNumber,
      carrier: orders.carrier,
      cancellationReason: orders.cancellationReason,
      createdAt: orders.createdAt,
      updatedAt: orders.updatedAt,
      // Set by the checkout webhook when Stripe confirms payment. A paid
      // checkout order is stored as status "pending" (= new, not yet
      // processed), so the app needs this to show it as Paid — not Unpaid.
      paidAt: orders.paidAt,
      // Sales channel: null = online, 'popup' = in-person Pop-up mode sale.
      source: orders.source,
      // Delivery guarantee (docs/payments/delivery-guarantee.md): the seller's
      // deadline countdown and the auto-refunded / dispute-paused states.
      deliverBy: orders.deliverBy,
      isPreorder: orders.isPreorder,
      promisedShipDate: orders.promisedShipDate,
      deliveredAt: orders.deliveredAt,
      autoRefundedAt: orders.autoRefundedAt,
      disputePausedAt: orders.disputePausedAt,
      // Prefer the explicit customers record; fall back to the buyer's user row
      // (covers Stripe-originated orders where customerId is null but buyerId is set),
      // then — for guest checkout, which has neither — the shipping name and
      // the checkout email the guest paid with.
      customerName: sql<string>`COALESCE(${customers.name}, NULLIF(${users.displayName}, ''), ${users.name}, NULLIF(${orders.shippingAddress}->>'name', ''))`,
      customerEmail: sql<string>`COALESCE(${customers.email}, ${users.email}, ${orders.guestEmail})`,
      dropName: drops.name,
      dropType: drops.type,
      // Correlated count instead of a join + GROUP BY so the planner can walk
      // orders_owner_created_idx and stop at the page limit.
      itemCount: sql<number>`(SELECT count(*)::int FROM ${orderItems} WHERE ${orderItems.orderId} = ${orders.id})`,
      riskLevel: orders.riskLevel,
      riskScore: orders.riskScore,
      riskFlags: orders.riskFlags,
      riskReviewed: orders.riskReviewed,
    })
    .from(orders)
    .leftJoin(customers, eq(orders.customerId, customers.id))
    .leftJoin(users, eq(orders.buyerId, users.clerkId))
    .leftJoin(drops, eq(orders.dropId, drops.id))
    .where(buyerId ? and(eq(orders.ownerId, ownerId), eq(orders.buyerId, buyerId)) : eq(orders.ownerId, ownerId))
    .orderBy(desc(orders.createdAt), desc(orders.id))
    .limit(page.limit + 1)
    .offset(page.offset);
  const rows = finishListPage(res, page, fetched);
  // Item 55: first few lines with their product thumbnail (additive; the
  // full count stays in itemCount).
  const thumbs = await loadOrderListThumbs(rows.map((row) => row.id), { itemLimit: ORDER_LIST_THUMB_LIMIT });
  // Seller-only Radar summary: one `risk` object instead of the raw columns.
  res.json(rows.map((row) => ({
    ...withRiskView(row),
    items: thumbs.get(row.id)?.items ?? [],
    thumbnailUrl: thumbs.get(row.id)?.thumbnailUrl ?? null,
  })));
});

// POST /api/orders — transactional, server-side prices, stock validation (manager+)
router.post("/", requireRole("manager"), validateInput({ body: createOrderBody }), async (req, res) => {
  const ownerId = (req as any).clerkUserId as string;
  const { customerId, dropId, items, shippingCents = 0, notes, shippingAddress } = req.body;

  if (!Array.isArray(items) || items.length === 0) {
    res.status(400).json({ error: "items required" }); return;
  }
  if (typeof shippingCents !== "number" || !Number.isInteger(shippingCents) || shippingCents < 0) {
    res.status(400).json({ error: "shippingCents must be a non-negative integer" }); return;
  }

  try {
    let createdOrder: any = null;

    await db.transaction(async (tx) => {
      // Resolve server-side prices and validate items
      type ResolvedItem = {
        variantId: string | undefined;
        productName: string;
        variantLabel: string | undefined;
        quantity: number;
        priceCents: number;
      };
      const resolvedItems: ResolvedItem[] = [];
      let subtotalCents = 0;

      // The order stores these ids and the seller's order detail later reads
      // the customer row by id alone, so only accept the seller's own records.
      if (customerId && !isUuid(customerId)) throw Object.assign(new Error("Customer not found"), { status: 404 });
      if (dropId && !isUuid(dropId)) throw Object.assign(new Error("Drop not found"), { status: 404 });
      if (customerId) {
        const [ownCustomer] = await tx.select({ id: customers.id }).from(customers)
          .where(and(eq(customers.id, customerId), eq(customers.ownerId, ownerId))).limit(1);
        if (!ownCustomer) throw Object.assign(new Error("Customer not found"), { status: 404 });
      }
      if (dropId) {
        const [ownDrop] = await tx.select({ id: drops.id }).from(drops)
          .where(and(eq(drops.id, dropId), eq(drops.ownerId, ownerId))).limit(1);
        if (!ownDrop) throw Object.assign(new Error("Drop not found"), { status: 404 });
      }

      for (const item of items) {
        if (!item.productName || typeof item.productName !== "string") {
          throw Object.assign(new Error("Each item requires productName"), { status: 400 });
        }
        const qty = parseInt(item.quantity, 10);
        if (!Number.isInteger(qty) || qty < 1) {
          throw Object.assign(new Error("Each item requires quantity >= 1"), { status: 400 });
        }

        let priceCents: number;

        if (item.variantId && !isUuid(item.variantId)) {
          throw Object.assign(new Error(`Variant ${item.variantId} not found or access denied`), { status: 404 });
        }
        if (item.variantId) {
          // Server-side price lookup — also verifies ownership through product join
          const [variant] = await tx
            .select({ priceCents: productVariants.priceCents, stock: productVariants.stock })
            .from(productVariants)
            .innerJoin(products, eq(productVariants.productId, products.id))
            .where(and(eq(productVariants.id, item.variantId), eq(products.ownerId, ownerId)))
            .limit(1);

          if (!variant) {
            throw Object.assign(new Error(`Variant ${item.variantId} not found or access denied`), { status: 404 });
          }

          // For non-drop orders, validate stock upfront
          if (!dropId && variant.stock < qty) {
            throw Object.assign(new Error(`Insufficient stock (available: ${variant.stock})`), { status: 400 });
          }

          priceCents = variant.priceCents;
        } else {
          // Custom item without a variant — client must supply priceCents
          const clientPrice = parseInt(item.priceCents, 10);
          if (!Number.isInteger(clientPrice) || clientPrice <= 0) {
            throw Object.assign(new Error("priceCents required for items without variantId"), { status: 400 });
          }
          priceCents = clientPrice;
        }

        resolvedItems.push({
          variantId: item.variantId,
          productName: item.productName,
          variantLabel: item.variantLabel,
          quantity: qty,
          priceCents,
        });
        subtotalCents += priceCents * qty;
      }

      const totalCents = subtotalCents + shippingCents;
      // Per-line caps still allow a sum past what the int4 columns hold,
      // which would fail the insert with a 500.
      if (totalCents > MAX_INT4) {
        throw Object.assign(new Error("Order total is too large"), { status: 400 });
      }

      // Deduct stock for non-drop orders BEFORE inserting the order, so an
      // oversold cart never creates an order row at all (a drop's stock is
      // tracked separately — drop orders skip this). Same all-or-nothing,
      // row-locked reservation the Stripe checkout webhook uses — see
      // lib/stockReservation.ts.
      if (!dropId) {
        const reservation = await reserveStockForOrder(
          tx,
          resolvedItems
            .filter((i) => i.variantId)
            .map((i) => ({ variantId: i.variantId as string, quantity: i.quantity })),
        );
        if (!reservation.ok) {
          // Race condition — another request grabbed the stock
          throw Object.assign(new Error("Stock no longer available — please try again"), { status: 409 });
        }
      }

      // Insert order
      const [order] = await withOrderNumber(tx, (sp, orderNumber) => sp.insert(orders).values({
        ownerId,
        customerId: customerId ?? null,
        dropId: dropId ?? null,
        orderNumber,
        status: "pending",
        totalCents,
        subtotalCents,
        shippingCents,
        grossChargedCents: totalCents,
        notes: notes?.trim() || null,
        ...(shippingAddress ? { shippingAddress } : {}),
      }).returning());

      // Insert items
      await tx.insert(orderItems).values(
        resolvedItems.map(i => ({
          orderId: order.id,
          variantId: i.variantId,
          productName: i.productName,
          variantLabel: i.variantLabel,
          quantity: i.quantity,
          priceCents: i.priceCents,
        }))
      );

      // Update customer totals
      if (customerId) {
        await tx.execute(sql`
          UPDATE customers
          SET total_spent_cents = total_spent_cents + ${totalCents},
              order_count = order_count + 1,
              updated_at = NOW()
          WHERE id = ${customerId} AND owner_id = ${ownerId}
        `);
      }

      // Update drop totals
      if (dropId) {
        await tx.execute(sql`
          UPDATE drops
          SET total_collected_cents = total_collected_cents + ${totalCents},
              order_count = order_count + 1,
              updated_at = NOW()
          WHERE id = ${dropId} AND owner_id = ${ownerId}
        `);
      }

      createdOrder = order;
    });

    res.status(201).json(createdOrder);
  } catch (err: any) {
    const status: number = err.status ?? 500;
    if (status < 500) {
      res.status(status).json({ error: err.message });
    } else {
      req.log.error({ err, status }, "Order creation failed");
      res.status(500).json({ error: "Order creation failed" });
    }
  }
});

// GET /api/orders/:id
router.get("/:id", validateInput({ params: orderIdParams }), async (req, res) => {
  const ownerId = (req as any).clerkUserId as string;
  const [order] = await db.select().from(orders)
    .where(and(eq(orders.id, req.params.id), eq(orders.ownerId, ownerId)))
    .limit(1);
  if (!order) { res.status(404).json({ error: "Not found" }); return; }
  const items = await withItemImageUrls(await withItemProductIds(
    await db.select().from(orderItems).where(eq(orderItems.orderId, order.id)),
    { sku: true },
  ));

  // Resolve customer: prefer the customers record, fall back to the buyer's user row
  let customer: any = null;
  if (order.customerId) {
    const [c] = await db.select().from(customers)
      .where(eq(customers.id, order.customerId)).limit(1);
    customer = c ?? null;
  }
  if (!customer && order.buyerId) {
    const [u] = await db.select({
      id:          users.id,
      // Prefer displayName (brand/buyer alias) when set; fall back to the required name field
      name:        sql<string>`COALESCE(NULLIF(${users.displayName}, ''), ${users.name})`,
      email:       users.email,
      orderCount:  sql<number>`1`,
      totalSpentCents: sql<number>`0`,
      tags:        sql<string[]>`ARRAY[]::text[]`,
    }).from(users)
      .where(eq(users.clerkId, order.buyerId)).limit(1);
    if (u) {
      customer = u;
    }
  }

  // Guest checkouts have no customer or user row. Keep their checkout identity
  // in the same payload used by the seller detail screen so the UI does not
  // replace a supplied shipping name with a generic customer label.
  if (!customer && !order.buyerId) {
    const guestName = typeof order.shippingAddress?.name === "string"
      ? order.shippingAddress.name.trim()
      : "";
    const guestEmail = typeof order.guestEmail === "string"
      ? order.guestEmail.trim()
      : "";
    customer = {
      id: "",
      name: guestName || "Guest Customer",
      email: guestEmail,
      orderCount: 1,
      totalSpentCents: 0,
      tags: [],
    };
  }

  const [shopifyLink] = await db.select({
    status: shopifyOrderLinks.status,
    shopifyOrderName: shopifyOrderLinks.shopifyOrderName,
  }).from(shopifyOrderLinks).where(eq(shopifyOrderLinks.brandthreadOrderId, order.id)).limit(1);
  const shopifyFulfillment = shopifyLink ? {
    sentToShopify: shopifyLink.status === "sent",
    shopifyOrderName: shopifyLink.shopifyOrderName,
    // Once tracking lands (via the Shopify fulfillment webhook), the order's
    // own trackingNumber/carrier fields already reflect it — same fields the
    // buyer/seller timeline reads for a manually-entered tracking number.
    fulfilledByPartner: shopifyLink.status === "sent" && Boolean(order.trackingNumber),
  } : null;

  // Bought from one of the seller's lives (lib/liveAttribution.ts): the
  // order detail shows "From your live · <date>".
  let sourceLive: { streamId: string; title: string; startedAt: string } | null = null;
  if (order.sourceLiveStreamId) {
    const [live] = await db.execute(sql`
      SELECT id, title, started_at FROM live_streams WHERE id = ${order.sourceLiveStreamId}::uuid LIMIT 1
    `).then((r) => r.rows as any[]);
    if (live) sourceLive = { streamId: live.id, title: live.title, startedAt: new Date(live.started_at).toISOString() };
  }

  // Carrier scan history (Shippo webhook/poll, lib/delivery/trackingSync.ts)
  // so the seller's "View Tracking" can show real status, not just a number.
  const trackingEvents = order.trackingNumber
    ? (await db.select({
      id: orderTrackingEvents.id,
      trackingNumber: orderTrackingEvents.trackingNumber,
      status: orderTrackingEvents.status,
      description: orderTrackingEvents.description,
      location: orderTrackingEvents.location,
      occurredAt: orderTrackingEvents.occurredAt,
    }).from(orderTrackingEvents).where(eq(orderTrackingEvents.orderId, order.id))
      .orderBy(desc(orderTrackingEvents.occurredAt)).limit(50))
      .map((e) => ({ ...e, occurredAt: e.occurredAt.toISOString() }))
    : [];
  const trackingUrl = order.trackingNumber ? carrierTrackingUrl(order.carrier, order.trackingNumber) : null;

  res.json({ ...withRiskView(order), items, customer, shopifyFulfillment, trackingEvents, trackingUrl, sourceLive, ...giftResponse(order),
    sellerCanMarkDelivered: sellerMayMarkDelivered(order, items).ok,
  });
});

// Recognized cancellation reasons — kept in sync with mobile orderTypes.ts
const VALID_CANCELLATION_REASONS = [
  "customer_request", "out_of_stock", "production_issue",
  "fraud_risk", "shipping_restriction", "duplicate_order",
  "seller_decision", "other",
] as const;
const CANCELLATION_NOTES_MAX_LENGTH = 1000;

// PATCH /api/orders/:id/status — fulfillment (staff+)
router.patch("/:id/status", requireRole("staff"), validateInput({ params: orderIdParams, body: orderStatusBody }), async (req, res) => {
  const ownerId = (req as any).clerkUserId as string;
  const { status, reason, notes } = req.body;
  // "Send notification to customer" off on the seller's fulfil sheet: only
  // the shipped message is optional; cancellation notices always go out.
  const quietShip = status === "shipped" && req.body?.notifyCustomer === false;
  const valid = ["pending", "processing", "fulfilled", "shipped", "delivered", "cancelled"];
  if (!valid.includes(status)) {
    res.status(400).json({ error: `status must be one of: ${valid.join(", ")}` }); return;
  }

  // Delivered is decided by the carrier or the buyer, never the seller: it
  // starts the seller's payout clock and ends the buyer's refund guarantee.
  if (status === "delivered") {
    res.status(409).json({
      error: "Delivery is confirmed by the carrier or the buyer, not the seller.",
      code: "DELIVERY_NOT_SELLER_CONFIRMED",
    });
    return;
  }

  // Cancellation-specific validation
  if (status === "cancelled") {
    if (!reason) {
      res.status(400).json({ error: "reason is required when cancelling an order" }); return;
    }
    if (!VALID_CANCELLATION_REASONS.includes(reason as any)) {
      res.status(400).json({ error: `reason must be one of: ${VALID_CANCELLATION_REASONS.join(", ")}` }); return;
    }
    if (notes !== undefined) {
      if (typeof notes !== "string") {
        res.status(400).json({ error: "notes must be a string" }); return;
      }
      if (notes.length > CANCELLATION_NOTES_MAX_LENGTH) {
        res.status(400).json({ error: `notes must be ${CANCELLATION_NOTES_MAX_LENGTH} characters or fewer` }); return;
      }
    }
  }

  const [current] = await db.select().from(orders)
    .where(and(eq(orders.id, req.params.id), eq(orders.ownerId, ownerId)))
    .limit(1);
  if (!current) { res.status(404).json({ error: "Not found" }); return; }
  if (current.autoRefundedAt) {
    res.status(409).json({
      error: "This order was refunded because it wasn't delivered in time, so it can no longer be changed.",
      code: "AUTO_REFUNDED",
    });
    return;
  }
  if (current.status === status) { res.json(current); return; }
  const conflict = orderStatusTransitionConflict(current.status);
  if (conflict) { res.status(409).json({ error: conflict }); return; }
  const from = current.status as OrderStatus;
  // The machine also has edges only the refund service may use (a completed
  // return cancels a shipped order; a failed refund un-parks refund_pending).
  const sellerMayMove = !["shipped", "delivered"].includes(current.status) || status !== "cancelled";
  if (
    current.status === "refund_pending"
    || !sellerMayMove
    || !orderStatusMachine.isState(from)
    || !orderStatusMachine.can(from, status as OrderStatus)
  ) {
    res.status(409).json({
      error: current.status === "refund_pending"
        ? "A refund is in progress for this order."
        : current.status === "shipped" || current.status === "delivered"
          ? "This order has shipped. Refund it through a return instead."
          : `An order that is ${current.status} cannot be marked ${status}.`,
      code: "ILLEGAL_STATUS_TRANSITION",
    });
    return;
  }
  // Held preorder funds release per order on tracking, so a preorder can
  // only be marked shipped once it has a tracking number.
  if (status === "shipped" && current.chargeModel === "held" && !current.trackingNumber) {
    res.status(409).json({
      error: "Add a tracking number to ship a preorder — that is what releases its funds.",
      code: "TRACKING_REQUIRED",
    });
    return;
  }

  // A guaranteed order is only "shipped" with tracking: the carrier's
  // delivery scan is what completes it (and releases the seller's payout).
  if (status === "shipped" && current.deliverBy && !current.trackingNumber) {
    res.status(409).json({
      error: "Add a tracking number to ship this order. The carrier's delivery scan completes it.",
      code: "TRACKING_REQUIRED",
    });
    return;
  }

  let transitioned: typeof orders.$inferSelect | undefined;
  if (status === "cancelled" && current.stripePaymentIntentId) {
    // A paid order is only cancelled once the buyer's refund is confirmed.
    try {
      await refundOrder({
        orderId: current.id,
        reason: "seller_cancelled",
        initiatedBy: reqActor(req).actorClerkId,
        idempotencyKey: `seller-cancel/${current.id}`,
        cancelOrder: { reason, notes: notes?.trim() || null, restock: true },
        onSucceeded: async (tx, { order: locked }) => {
          if (locked.buyer_id) {
            await reversePurchasePointsOnce({
              buyerId: locked.buyer_id,
              orderId: locked.id,
              referenceId: `${locked.id}:seller-cancellation`,
              requestedPoints: Math.floor(locked.total_cents / 100),
              note: `Purchase reward reversed after seller cancellation of order ${locked.order_number}`,
            }, tx);
          }
        },
      });
    } catch (err) {
      if (err instanceof RefundError) {
        const httpStatus = err.status >= 500 ? 502 : err.status;
        if (httpStatus >= 500) req.log.error({ err, orderId: current.id }, "Seller cancellation refund failed");
        res.status(httpStatus).json({
          error: httpStatus >= 500
            ? "The buyer's refund could not be processed, so the order was not cancelled. Please try again."
            : err.message,
          code: err.code,
        });
        return;
      }
      throw err;
    }
    [transitioned] = await db.select().from(orders).where(eq(orders.id, current.id)).limit(1);
    if (transitioned?.status !== "cancelled") {
      res.status(409).json({ error: "The order changed while cancelling. Refresh and try again." });
      return;
    }
  } else {
    // Build the update payload — include cancellation fields when cancelling
    const updatePayload = buildOrderStatusUpdate(status, reason, notes);
    let restockedLines: Array<{ variantId: string; quantity: number }> = [];
    // Conditional on the current status, so a concurrent change (or a buyer
    // cancellation) wins cleanly and this request becomes a no-op.
    await db.transaction(async (tx) => {
      [transitioned] = await tx.update(orders)
        .set(updatePayload)
        .where(and(
          eq(orders.id, req.params.id),
          eq(orders.ownerId, ownerId),
          eq(orders.status, current.status),
        ))
        .returning();

      // No payment to refund, but the units were taken off the shelf when
      // the order was created (manual orders deduct unless they belong to a
      // drop; checkout orders always deduct) — put them back so buyers can
      // buy them again. The conditional update above makes this run once.
      if (status === "cancelled" && transitioned
        && (!transitioned.dropId || transitioned.stripeCheckoutSessionId)) {
        const lines = await tx.select({ variantId: orderItems.variantId, quantity: orderItems.quantity })
          .from(orderItems).where(eq(orderItems.orderId, transitioned.id));
        restockedLines = lines
          .filter((l): l is { variantId: string; quantity: number } => !!l.variantId)
          .map((l) => ({ variantId: l.variantId, quantity: l.quantity }));
        await restoreStockForOrder(tx, restockedLines);
      }

      if (status === "cancelled" && transitioned?.buyerId) {
        await reversePurchasePointsOnce({
          buyerId: transitioned.buyerId,
          orderId: transitioned.id,
          referenceId: `${transitioned.id}:seller-cancellation`,
          requestedPoints: Math.floor(transitioned.totalCents / 100),
          note: `Purchase reward reversed after seller cancellation of order ${transitioned.orderNumber}`,
        }, tx);
      }
    });
    if (restockedLines.length > 0) {
      void notifyStockRestored(restockedLines)
        .catch((err) => req.log.warn({ err, orderId: req.params.id }, "Restock notifications failed"));
    }
  }

  if (!transitioned) {
    // Either not found, or order was already at the requested status (idempotent).
    const [current] = await db.select().from(orders)
      .where(and(eq(orders.id, req.params.id), eq(orders.ownerId, ownerId)))
      .limit(1);
    if (!current) { res.status(404).json({ error: "Not found" }); return; }
    const conflict = orderStatusTransitionConflict(current.status);
    if (conflict) {
      res.status(409).json({ error: conflict }); return;
    }
    res.json(current); return;  // Already at target status — no notification needed
  }

  // Audit log: which team member changed the status
  {
    const actor = reqActor(req);
    void logActivity(
      actor.ownerClerkId, actor.actorClerkId, actor.actorRole,
      `Marked order #${transitioned.orderNumber} as ${status}`,
      "order", transitioned.id, { status, reason, notes },
    );
  }

  // Genuine transition — notify buyer for meaningful statuses
  const cancellationReasonLabel = reason
    ? ` Reason: ${reason.replace(/_/g, " ")}.`
    : "";
  const notifMap: Record<string, { type: string; title: string; body: string } | undefined> = {
    cancelled: { type: "order_cancelled", title: "Order cancelled", body: `Order #${transitioned.orderNumber} has been cancelled.${cancellationReasonLabel}` },
  };
  const notif = quietShip ? undefined : notifMap[status];
  if (transitioned.buyerId && notif) {
    withOrderImage(transitioned.id, {
      userId:     transitioned.buyerId,
      category:   "orders",
      type:       notif.type,
      title:      notif.title,
      body:       notif.body,
      targetId:   transitioned.id,
      // Buyer-facing: opens the buyer's order screen, not the seller's.
      targetType: "buyer_order",
    }).then(publishNotification).catch(() => { /* non-critical */ });
  }
  // The buyer's in-app + push "shipped" notice — the same copy every ship
  // path uses (lib/orderNotifications.ts orderShippedCopy).
  if (status === "shipped" && !quietShip && transitioned.buyerId) {
    publishBuyerShipped({
      buyerId: transitioned.buyerId,
      orderId: transitioned.id,
      orderNumber: transitioned.orderNumber,
      carrier: transitioned.carrier,
      trackingNumber: transitioned.trackingNumber,
    });
  }
  if (status === "shipped" && !quietShip) {
    void notifyOrderShipped(transitioned).catch((err) => {
      logger.error({ err, orderId: transitioned!.id }, "Shipping email delivery failed");
    });
  }
  if (status === "processing" || status === "fulfilled") {
    void notifyBuyerPreparing(transitioned);
  }
  void notifyOrderLiveActivity(transitioned.id);

  res.json(transitioned);
});

/** What can still be refunded (legacy rows only carry totalCents). */
async function refundableCentsOf(order: { id: string; buyerId: string | null; stripePaymentIntentId: string | null; grossChargedCents: number; totalCents: number; refundedCents: number }): Promise<number> {
  const gross = !order.stripePaymentIntentId
    ? (await creditOnlyFunding(db, order.id, order.buyerId)).total
    : order.grossChargedCents > 0 ? order.grossChargedCents : order.totalCents;
  return Math.max(0, gross - order.refundedCents);
}

// GET /api/orders/:id/refunds — refunds issued on this order (newest first)
router.get("/:id/refunds", validateInput({ params: orderIdParams }), async (req, res) => {
  const ownerId = (req as any).clerkUserId as string;
  const [order] = await db.select({ id: orders.id, buyerId: orders.buyerId, stripePaymentIntentId: orders.stripePaymentIntentId, refundedCents: orders.refundedCents, grossChargedCents: orders.grossChargedCents, totalCents: orders.totalCents })
    .from(orders)
    .where(and(eq(orders.id, req.params.id), eq(orders.ownerId, ownerId)))
    .limit(1);
  if (!order) { res.status(404).json({ error: "Not found" }); return; }
  const refunds = await db.select({
    id: orderRefunds.id,
    amountCents: orderRefunds.amountCents,
    reason: orderRefunds.reason,
    state: orderRefunds.state,
    createdAt: orderRefunds.createdAt,
    succeededAt: orderRefunds.succeededAt,
  }).from(orderRefunds)
    .where(eq(orderRefunds.orderId, order.id))
    .orderBy(desc(orderRefunds.createdAt));
  res.json({
    refundedCents: order.refundedCents,
    refundableCents: await refundableCentsOf(order),
    refunds,
  });
});

// POST /api/orders/:id/refund — seller refunds part or all of what is left,
// without cancelling the order (manager+). Body: { amountCents, reason, note?, requestId }
router.post("/:id/refund", requireRole("manager"), validateInput({ params: orderIdParams }), async (req, res) => {
  const ownerId = (req as any).clerkUserId as string;
  const body = req.body ?? {};
  const method = body.method ?? "original";
  if (method !== "original" && method !== "store_credit") { res.status(400).json({ error: "method must be original or store_credit" }); return; }
  const parsed = parseSellerRefundRequest({ ...body, reason: body.reason ?? "other", requestId: body.requestId ?? body.clientRequestId });
  if (!parsed.ok) { res.status(400).json({ error: parsed.error, code: parsed.code }); return; }
  const { amountCents, reason, note, requestId } = parsed.value;

  const [current] = await db.select().from(orders)
    .where(and(eq(orders.id, req.params.id), eq(orders.ownerId, ownerId)))
    .limit(1);
  if (!current) { res.status(404).json({ error: "Not found" }); return; }
  const blocked = sellerRefundBlockedReason({ ...current, refundableCents: await refundableCentsOf(current) });
  if (blocked) {
    const [done] = blocked.code === "NOT_REFUNDABLE"
      ? await db.select({ id: orderRefunds.id }).from(orderRefunds).where(and(
        eq(orderRefunds.orderId, current.id), eq(orderRefunds.idempotencyKey, `seller-refund/${current.id}/${requestId}`),
        eq(orderRefunds.state, "succeeded"),
      )).limit(1) : [];
    if (!done) { res.status(409).json(blocked); return; }
  }

  const actor = reqActor(req);
  let result: Awaited<ReturnType<typeof refundOrder>>;
  try {
    result = await refundOrder({
      orderId: current.id,
      amountCents,
      method,
      reason: "seller_refund",
      initiatedBy: actor.actorClerkId,
      idempotencyKey: `seller-refund/${current.id}/${requestId}`,
      precondition: (locked) => {
        if (locked.owner_id !== ownerId) throw new RefundError("Not found", 404, "ORDER_NOT_FOUND");
        if (locked.status === "refund_pending") {
          throw new RefundError("A refund is already in progress for this order.", 409, "REFUND_IN_PROGRESS");
        }
        if (orderGrossCents(locked) - locked.refunded_cents <= 0) {
          throw new RefundError("This order has already been fully refunded.", 409, "ALREADY_REFUNDED");
        }
      },
    });
  } catch (err) {
    if (err instanceof RefundError) {
      const httpStatus = err.status >= 500 ? 502 : err.status;
      if (httpStatus >= 500) req.log.error({ err, orderId: current.id }, "Seller refund failed");
      res.status(httpStatus).json({
        error: httpStatus >= 500 ? "The refund could not be processed. Nothing was charged back. Please try again." : err.message,
        code: err.code,
      });
      return;
    }
    throw err;
  }

  const [updated] = await db.select().from(orders).where(eq(orders.id, current.id)).limit(1);
  if (!result.duplicate) {
    void logActivity(
      actor.ownerClerkId, actor.actorClerkId, actor.actorRole,
      `Refunded ${formatRefundAmount(result.amountCents)} on order #${current.orderNumber}`,
      "order", current.id, { amountCents: result.amountCents, reason, note, refundId: result.refundId },
    );
    if (current.buyerId) {
      publishNotification({
        userId:       current.buyerId,
        category:     "orders",
        pushCategory: "order",
        type:         "refund_update",
        title:        "You've been refunded",
        body:         `${formatRefundAmount(result.amountCents)} is on its way back to you for order #${current.orderNumber}.`,
        targetId:     current.id,
        targetType:   "buyer_order",
      }).catch(() => { /* non-critical */ });
    }
  }

  res.json({
    refund: result,
    ...result,
    refundedCents: updated?.refundedCents ?? 0,
    refundableCents: updated ? await refundableCentsOf(updated) : 0,
  });
});

// PATCH /api/orders/:id/tracking — fulfillment (staff+)
async function handleTrackingUpdate(req: Request<{ id: string }>, res: Response) {
  const ownerId = (req as any).clerkUserId as string;
  const {
    trackingNumber: rawTrackingNumber,
    carrier: rawCarrier,
    trackingStatus,
    estimatedDelivery: rawEstimatedDelivery,
  } = req.body;
  // The seller's fulfil sheet can ship without telling the buyer (Shopify's
  // "Send notification to customer" switch). Only the shipped/tracking
  // message is skipped; carrier status alerts are unaffected.
  const notifyCustomer = req.body?.notifyCustomer !== false;

  if (trackingStatus === "delivered") {
    res.status(409).json({
      error: "Delivery is confirmed by the carrier or the buyer, not the seller.",
      code: "DELIVERY_NOT_SELLER_CONFIRMED",
    });
    return;
  }
  {
    const [guard] = await db.select({ autoRefundedAt: orders.autoRefundedAt }).from(orders)
      .where(and(eq(orders.id, req.params.id), eq(orders.ownerId, ownerId))).limit(1);
    if (guard?.autoRefundedAt) {
      res.status(409).json({
        error: "This order was refunded because it wasn't delivered in time, so it can no longer be shipped.",
        code: "AUTO_REFUNDED",
      });
      return;
    }
  }

  const hasTrackingNumber = rawTrackingNumber !== undefined;
  const trackingNumber = hasTrackingNumber
    ? (typeof rawTrackingNumber === "string" ? rawTrackingNumber.trim() : "")
    : undefined;
  if (hasTrackingNumber && !trackingNumber) {
    res.status(400).json({ error: "trackingNumber must be a non-empty string" }); return;
  }

  let carrier: string | null | undefined;
  if (rawCarrier !== undefined) {
    if (rawCarrier !== null && typeof rawCarrier !== "string") {
      res.status(400).json({ error: "carrier must be a string" }); return;
    }
    carrier = typeof rawCarrier === "string" ? rawCarrier.trim() || null : null;
  }

  if (
    trackingStatus !== undefined
    && (typeof trackingStatus !== "string" || !TRACKING_STATUSES.includes(trackingStatus as typeof TRACKING_STATUSES[number]))
  ) {
    res.status(400).json({ error: `trackingStatus must be one of: ${TRACKING_STATUSES.join(", ")}` }); return;
  }

  let estimatedDelivery: string | null | undefined;
  if (rawEstimatedDelivery !== undefined) {
    if (rawEstimatedDelivery === null || rawEstimatedDelivery === "") {
      estimatedDelivery = null;
    } else if (
      typeof rawEstimatedDelivery !== "string"
      || !/^\d{4}-\d{2}-\d{2}$/.test(rawEstimatedDelivery)
      || Number.isNaN(Date.parse(`${rawEstimatedDelivery}T00:00:00.000Z`))
    ) {
      res.status(400).json({ error: "estimatedDelivery must be an ISO date (YYYY-MM-DD)" }); return;
    } else {
      estimatedDelivery = rawEstimatedDelivery;
    }
  }

  if (
    trackingNumber === undefined
    && carrier === undefined
    && trackingStatus === undefined
    && estimatedDelivery === undefined
  ) {
    res.status(400).json({ error: "trackingNumber, carrier, trackingStatus, or estimatedDelivery required" }); return;
  }

  // Claim a genuinely new carrier status before applying the other tracking
  // fields. The IS DISTINCT FROM predicate is re-evaluated while PostgreSQL
  // holds the row lock, so concurrent retries can only claim one transition.
  // Keeping this separate also lets us distinguish a status transition from a
  // carrier/date-only edit when deciding whether to alert the buyer.
  let trackingStatusTransition: typeof orders.$inferSelect | undefined;
  if (trackingStatus !== undefined) {
    [trackingStatusTransition] = await db.update(orders)
      .set({ trackingStatus, updatedAt: new Date() })
      .where(and(
        eq(orders.id, req.params.id),
        eq(orders.ownerId, ownerId),
        sql`${orders.trackingStatus} IS DISTINCT FROM ${trackingStatus}`,
      ))
      .returning();
  }

  // Step 1: Atomically transition to shipped only when status isn't already shipped.
  // This prevents duplicate ship notifications on repeated tracking updates.
  // A status/date-only update must not change the order's fulfillment status,
  // except for in_transit: that status is itself the carrier's confirmation
  // that the order has shipped.
  // Supplying a new tracking number retains the existing add-tracking behavior.
  let statusTransition: {
    id: string;
    buyerId: string | null;
    orderNumber: string;
    dropId: string | null;
    ownerId: string;
    subtotalCents: number;
  } | undefined;
  if (trackingNumber !== undefined || trackingStatus === "in_transit") {
    [statusTransition] = await db.update(orders)
      .set({ status: "shipped", shippedAt: new Date(), updatedAt: new Date() })
      .where(and(
        eq(orders.id, req.params.id),
        eq(orders.ownerId, ownerId),
        // Only pre-shipment orders may become shipped: never a cancelled,
        // refunding, already-shipped or label-purchasing order.
        inArray(orders.status, orderStatusMachine.sourcesOf("shipped").filter((st) => st !== "label_purchasing")),
      ))
      .returning({ id: orders.id, buyerId: orders.buyerId, orderNumber: orders.orderNumber, dropId: orders.dropId, ownerId: orders.ownerId, subtotalCents: orders.subtotalCents });
  }

  const [previous] = trackingNumber === undefined ? [] : await db.select({ trackingNumber: orders.trackingNumber })
    .from(orders).where(and(eq(orders.id, req.params.id), eq(orders.ownerId, ownerId))).limit(1);
  const previousTrackingNumber = previous?.trackingNumber ?? null;

  const trackingNumberChanged = trackingNumber === undefined
    ? sql`FALSE`
    : sql`${orders.trackingNumber} IS DISTINCT FROM ${trackingNumber}`;
  const carrierChanged = carrier === undefined
    ? sql`FALSE`
    : sql`${orders.carrier} IS DISTINCT FROM ${carrier}`;
  // trackingStatus was claimed above so that status-only retries are
  // idempotent and can be distinguished from carrier/date edits.
  const trackingStatusChanged = sql`FALSE`;
  const estimatedDeliveryChanged = estimatedDelivery === undefined
    ? sql`FALSE`
    : sql`${orders.estimatedDelivery} IS DISTINCT FROM ${estimatedDelivery}`;

  const updatePayload: Record<string, unknown> = { updatedAt: new Date() };
  if (trackingNumber !== undefined) updatePayload.trackingNumber = trackingNumber;
  if (carrier !== undefined) updatePayload.carrier = carrier;
  if (estimatedDelivery !== undefined) updatePayload.estimatedDelivery = estimatedDelivery;

  // Step 2: Update only when tracking values materially change. PostgreSQL
  // re-checks this predicate after row locking, so concurrent identical
  // requests produce one tracking-update email. This also makes retries for
  // status/date updates idempotent.
  const [trackingChange] = await db.update(orders)
    .set(updatePayload)
    .where(and(
      eq(orders.id, req.params.id),
      eq(orders.ownerId, ownerId),
      sql`${orders.status} NOT IN ('label_purchasing', 'cancelled', 'refund_pending')`,
      sql`(${trackingNumberChanged} OR ${carrierChanged} OR ${trackingStatusChanged} OR ${estimatedDeliveryChanged})`,
    ))
    .returning();
  // Item-level tracking mirrors the order's number for every item that has no
  // shipment of its own (or still carries the number being replaced), so the
  // carrier's delivery scan can complete each item (lib/delivery).
  if (trackingChange && trackingNumber !== undefined) {
    await db.execute(sql`
      UPDATE order_items SET tracking_number = ${trackingNumber},
        carrier = COALESCE(${carrier ?? null}, carrier), shipped_at = COALESCE(shipped_at, now())
      WHERE order_id = ${trackingChange.id}::uuid AND refunded_at IS NULL AND delivered_at IS NULL
        AND (tracking_number IS NULL OR tracking_number = ${previousTrackingNumber ?? ""})
    `);
    void registerTrackingWithCarrier(trackingChange.id, trackingChange.carrier, trackingNumber);
  }
  const [current] = trackingChange
    ? [trackingChange]
    : await db.select().from(orders)
      .where(and(eq(orders.id, req.params.id), eq(orders.ownerId, ownerId)))
      .limit(1);
  const updated = trackingChange ?? current;
  if (!updated) { res.status(404).json({ error: "Not found" }); return; }

  // Audit log: which team member added tracking
  {
    const actor = reqActor(req);
    const changes = [
      trackingNumber !== undefined ? "tracking number" : null,
      carrier !== undefined ? "carrier" : null,
      trackingStatus !== undefined ? "status" : null,
      estimatedDelivery !== undefined ? "estimated delivery" : null,
    ].filter((change): change is string => change !== null);
    void logActivity(
      actor.ownerClerkId, actor.actorClerkId, actor.actorRole,
      `${trackingNumber !== undefined ? "Added tracking" : "Updated tracking"} for order #${updated.orderNumber}`,
      "order", updated.id, { changes, trackingNumber, carrier, trackingStatus, estimatedDelivery },
    );
  }

  // Notify buyer only when status genuinely transitioned to shipped
  if (statusTransition?.buyerId && notifyCustomer) {
    publishBuyerShipped({
      buyerId: statusTransition.buyerId,
      orderId: statusTransition.id,
      orderNumber: statusTransition.orderNumber,
      carrier: updated.carrier ?? carrier ?? null,
      trackingNumber: updated.trackingNumber,
    });
  }
  const trackingAlertMap: Partial<Record<typeof TRACKING_STATUSES[number], {
    type: string;
    title: string;
    body: string;
  }>> = {
    out_for_delivery: {
      type: "order_out_for_delivery",
      title: "Your package is arriving today",
      body: `Order #${updated.orderNumber} is out for delivery today.`,
    },
    exception: {
      type: "order_exception",
      title: "Delivery problem with your order",
      body: `Order #${updated.orderNumber} has a delivery exception. Check the tracking details or contact the seller.`,
    },
    returned_to_sender: {
      type: "order_returned_to_sender",
      title: "Your package is being returned",
      body: `Order #${updated.orderNumber} is being returned to the sender. Contact the seller for help.`,
    },
  };
  const trackingAlert = trackingStatusTransition
    && trackingAlertMap[trackingStatusTransition.trackingStatus as typeof TRACKING_STATUSES[number]];
  if (trackingAlert && updated.buyerId) {
    withOrderImage(updated.id, {
      userId:     updated.buyerId,
      category:   "orders",
      pushCategory: "order",
      type:        trackingAlert.type,
      title:      trackingAlert.title,
      body:       trackingAlert.body,
      targetId:   updated.id,
      targetType: "buyer_order",
    }).then(publishNotification).catch(() => { /* non-critical */ });
  }
  if (notifyCustomer && statusTransition) {
    void notifyOrderShipped(updated).catch((err) => {
      logger.error({ err, orderId: statusTransition!.id }, "Shipping email delivery failed");
    });
  } else if (notifyCustomer && trackingChange && (trackingNumber !== undefined || carrier !== undefined)) {
    // Each committed material change is its own event. The atomic IS DISTINCT
    // FROM predicate suppresses identical retries, while a fresh event ID keeps
    // A → B → A changes distinct inside Resend's idempotency window.
    const trackingEventId = crypto.randomUUID();
    void notifyOrderShipped(
      updated,
      `order-tracking/${updated.id}/${trackingEventId}`,
      true,
    ).catch((err) => {
      logger.error({ err, orderId: updated.id }, "Tracking update email delivery failed");
    });
  }

  // Held preorder: this order now has tracking, so its own funds (and only
  // its own) are released to the seller. The release is recorded before we
  // respond; the Stripe transfer runs in the background and the money sweep
  // retries it if anything interrupts it (lib/money/escrow.ts).
  if (updated.chargeModel === "held" && updated.trackingNumber) {
    try {
      const release = await requestOrderRelease(updated.id, "tracking");
      if (release.releaseId) {
        const releaseId = release.releaseId;
        setImmediate(() => {
          executeOrderRelease(releaseId, { reclaimStale: true }).catch((err) =>
            logger.error({ err, orderId: updated.id, releaseId }, "Order release transfer failed; sweep will retry"));
        });
      }
    } catch (err) {
      logger.error({ err, orderId: updated.id }, "Could not record the order release; sweep will retry");
    }
  }
  if (statusTransition || trackingStatusTransition || trackingChange) void notifyOrderLiveActivity(updated.id);

  res.json(updated);
}
router.patch("/:id/tracking", requireRole("staff"), validateInput({ params: orderIdParams, body: orderTrackingBody }), handleTrackingUpdate);

// POST /api/orders/:id/ship — seller "Mark as shipped" (staff+). Same effect
// as adding tracking (ships the order, alerts the buyer, releases held
// funds), but the carrier and tracking number are required and the number
// must match the carrier's format.
router.post("/:id/ship", requireRole("staff"), validateInput({ params: orderIdParams }), async (req, res) => {
  const check = validateTrackingNumber(req.body?.carrier, req.body?.trackingNumber);
  if (!check.ok) {
    res.status(400).json({ error: check.error, field: check.field, code: "INVALID_TRACKING" }); return;
  }
  const ownerId = (req as any).clerkUserId as string;
  const [current] = await db.select({ status: orders.status }).from(orders)
    .where(and(eq(orders.id, req.params.id), eq(orders.ownerId, ownerId))).limit(1);
  if (!current) { res.status(404).json({ error: "Not found" }); return; }
  if (!orderStatusMachine.isState(current.status) || !orderStatusMachine.can(current.status, "shipped") || current.status === "label_purchasing") {
    res.status(409).json({
      error: current.status === "shipped" || current.status === "delivered"
        ? "This order has already shipped."
        : `An order that is ${current.status.replace(/_/g, " ")} cannot be marked shipped.`,
      code: "ILLEGAL_STATUS_TRANSITION",
    });
    return;
  }
  req.body = { carrier: check.carrier, trackingNumber: check.trackingNumber };
  await handleTrackingUpdate(req, res);
});

// POST /api/orders/:id/mark-delivered — seller fallback (staff+). Only for
// a shipment no carrier status can arrive for (see sellerMayMarkDelivered);
// otherwise the carrier's scan or the buyer confirms delivery.
router.post("/:id/mark-delivered", requireRole("staff"), validateInput({ params: orderIdParams }), async (req, res) => {
  const ownerId = (req as any).clerkUserId as string;
  const [order] = await db.select().from(orders)
    .where(and(eq(orders.id, req.params.id), eq(orders.ownerId, ownerId))).limit(1);
  if (!order) { res.status(404).json({ error: "Not found" }); return; }
  if (order.status === "delivered") { res.json(order); return; }
  const items = await db.select().from(orderItems).where(eq(orderItems.orderId, order.id));
  const check = sellerMayMarkDelivered(order, items);
  if (!check.ok) { res.status(409).json({ error: check.error, code: check.code }); return; }
  orderStatusMachine.assert("shipped", "delivered");

  const result = await recordDelivery({ orderId: order.id, source: "seller" });
  if (result.blocked === "cancelled") {
    res.status(409).json({ error: "This order was cancelled or refunded.", code: "ALREADY_REFUNDED" }); return;
  }
  {
    const actor = reqActor(req);
    void logActivity(
      actor.ownerClerkId, actor.actorClerkId, actor.actorRole,
      `Marked order #${order.orderNumber} as delivered`,
      "order", order.id, { status: "delivered", confirmedBy: "seller" },
    );
  }
  const [fresh] = await db.select().from(orders).where(eq(orders.id, order.id)).limit(1);
  res.json(fresh);
});

// PATCH /api/orders/:id/items-tracking — ship part of an order (staff+)
// Each shipment carries its own tracking number; the delivery guarantee then
// tracks, and if needed refunds, item by item (lib/delivery).
router.patch("/:id/items-tracking", requireRole("staff"), validateInput({ params: orderIdParams, body: orderItemsTrackingBody }), async (req, res) => {
  const ownerId = (req as any).clerkUserId as string;
  const { itemIds, trackingNumber: rawTracking, carrier: rawCarrier } = req.body ?? {};
  const notifyCustomer = req.body?.notifyCustomer !== false;
  const trackingNumber = typeof rawTracking === "string" ? rawTracking.trim() : "";
  if (!Array.isArray(itemIds) || itemIds.length === 0 || itemIds.some((id) => typeof id !== "string")) {
    res.status(400).json({ error: "itemIds must be a non-empty array of order item ids" }); return;
  }
  if (!trackingNumber || trackingNumber.length > 100) {
    res.status(400).json({ error: "trackingNumber is required" }); return;
  }
  if (rawCarrier !== undefined && rawCarrier !== null && typeof rawCarrier !== "string") {
    res.status(400).json({ error: "carrier must be a string" }); return;
  }
  const carrier = typeof rawCarrier === "string" ? rawCarrier.trim() || null : null;

  const result = await shipItems({ orderId: req.params.id, ownerId, itemIds, trackingNumber, carrier });
  if (!result.ok) { res.status(result.status).json({ error: result.message, code: result.code }); return; }

  void registerTrackingWithCarrier(req.params.id, carrier, trackingNumber);
  {
    const actor = reqActor(req);
    void logActivity(
      actor.ownerClerkId, actor.actorClerkId, actor.actorRole,
      `Shipped ${result.shippedItemIds.length} item(s) of order #${result.orderNumber}`,
      "order", req.params.id, { itemIds: result.shippedItemIds, trackingNumber, carrier },
    );
  }
  if (result.buyerId && notifyCustomer) {
    withOrderImage(req.params.id, {
      userId: result.buyerId, category: "orders", pushCategory: "order", type: "order_shipped",
      title: "Part of your order has shipped!",
      body: `Order #${result.orderNumber} is on its way via ${carrier ?? "carrier"} — tracking: ${trackingNumber}`,
      targetId: req.params.id, targetType: "buyer_order",
    }).then(publishNotification).catch(() => { /* non-critical */ });
  }
  void notifyOrderLiveActivity(req.params.id);
  const [order] = await db.select().from(orders).where(eq(orders.id, req.params.id)).limit(1);
  const items = await db.select().from(orderItems).where(eq(orderItems.orderId, req.params.id));
  res.json({ ...order, items });
});

// PATCH /api/orders/:id/fulfillment-checklist — seller packing checklist
// (mobile Fulfillment.isPicked/isPacked). Not a money- or status-path field:
// it only records whether the seller has checked off picking/packing the
// order's line items in the fulfillment wizard.
router.patch("/:id/fulfillment-checklist", requireRole("staff"), validateInput({ params: orderIdParams, body: fulfillmentChecklistBody }), async (req, res) => {
  const ownerId = (req as any).clerkUserId as string;
  const { isPicked, isPacked } = req.body ?? {};
  if (isPicked === undefined && isPacked === undefined) {
    res.status(400).json({ error: "isPicked or isPacked required" }); return;
  }
  if (isPicked !== undefined && typeof isPicked !== "boolean") {
    res.status(400).json({ error: "isPicked must be a boolean" }); return;
  }
  if (isPacked !== undefined && typeof isPacked !== "boolean") {
    res.status(400).json({ error: "isPacked must be a boolean" }); return;
  }
  const update: Record<string, unknown> = { updatedAt: new Date() };
  if (isPicked !== undefined) update.fulfillmentPicked = isPicked;
  if (isPacked !== undefined) update.fulfillmentPacked = isPacked;
  const [updated] = await db.update(orders).set(update)
    .where(and(eq(orders.id, req.params.id), eq(orders.ownerId, ownerId)))
    .returning();
  if (!updated) { res.status(404).json({ error: "Not found" }); return; }
  res.json(updated);
});

export default router;

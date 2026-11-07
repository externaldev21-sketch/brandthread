import { publicErrorMessage } from "../lib/apiError";
/**
 * Sample & Bulk Order management — 6-stage production tracker with Stripe payments.
 * Mounted at /api/sample-orders
 *
 * POST /              seller creates a sample order (initiates Stripe PaymentIntent)
 * GET  /              list seller's orders
 * GET  /:id           get order detail
 * POST /:id/pay       confirm Stripe payment and activate order
 * PATCH/:id/advance   manufacturer advances production stage
 * PATCH/:id/tracking  add carrier and tracking number
 * POST /:id/pay-from-wallet  seller pays bulk order from drop wallet
 * POST /:id/refund           manufacturer refunds a paid card (full or partial)
 * POST /:id/cancel-request   seller asks to cancel a paid card before production
 *
 * Sample image flow (no Stripe):
 * POST /:id/images/request-upload  → { uploadURL, objectPath } presigned GCS PUT
 * POST /:id/images                 → record objectPath + set ACL owner; returns display URLs
 * GET  /:id/images                 → list images as short-lived signed GET URLs
 */
import express, { Router } from "express";
import { getAuth } from "@clerk/express";
import { db } from "@workspace/db";
import { sampleOrders, manufacturers, manufacturerThreads, manufacturerActivityEvents, manufacturerRelationships, dropWallets, dropWalletTransactions, drops, users } from "@workspace/db";
import { eq, and, desc, sql, inArray, ne } from "drizzle-orm";
import { requireAuth } from "../middlewares/requireAuth";
import { requireStripe, PLATFORM_COMMISSION_RATE, computeApplicationFeeCents } from "../lib/stripe";
import { lockDrop, recordBulkPaidFromHeld } from "../lib/money/escrow";
import { DROP_OPEN_STATES } from "../lib/money/stateMachines";
import { bulkWalletRefusal, bulkWalletRemainingCents } from "../lib/money/bulkWalletPolicy";
import { BulkBankIdentityError, connectedBankFingerprints } from "../lib/money/bulkBankIdentity";
import { loginFor } from "../lib/accountProfiles";
import { announceFailedDropShortfall, moveFailedDropShortfall } from "../lib/money/dropShortfall";
import { ObjectStorageService } from "../lib/objectStorage";
import { ObjectPermission } from "../lib/objectAcl";
import { publishNotification } from "./notifications-feed";
import { isAllowedBrandthreadCallbackUrl } from "../lib/brandthreadCallbackUrls";
import { CreateProductionOrderBody } from "@workspace/api-zod";
import { connectReadiness } from "./manufacturer-connect";
import { afterStageChange, postThreadSystemMessage, recordOrderEvent } from "../lib/manufacturerOrders";
import { normalizeUploadedImage } from "../lib/productImageResize";
import { acceptUploadSession } from "../lib/uploadSessions";
import { emailManufacturerOrderPaid, inBackground, sellerNameFor } from "../lib/manufacturerNotifications";
import { visibleToSellerCondition } from "../lib/manufacturerTrust";
import { achEligible, b2bFees, manufacturerNetCents } from "@workspace/manufacturer-flow";
import { B2bRefundError, refundSampleOrder } from "../lib/b2b/refunds";
import { isUuid } from "../lib/uuid";

const router = Router();
router.use(requireAuth);

// sample_orders.id is a uuid: a malformed id can't name an order (and must not
// reach the query, where it would fail as a 500).
router.param("id", (req, res, next, id) => {
  if (!isUuid(id)) { res.status(404).json({ error: "Order not found" }); return; }
  next();
});

const objectStorage = new ObjectStorageService();

// Accepted image MIME types + max size for sample progress photos.
const ACCEPTED_IMAGE_MIMES = new Set([
  "image/jpeg", "image/jpg", "image/png", "image/webp",
  "image/heic", "image/heif",
]);
const MAX_IMAGE_BYTES = 20 * 1024 * 1024; // 20 MB

function isValidImageBytes(bytes: Buffer, contentType: string): boolean {
  if (contentType === "image/jpeg" || contentType === "image/jpg") {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (contentType === "image/png") {
    return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  }
  if (contentType === "image/webp") {
    return bytes.length >= 12 && bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP";
  }
  if (contentType === "image/heic" || contentType === "image/heif") {
    return bytes.length >= 12 && bytes.subarray(4, 8).toString() === "ftyp";
  }
  return false;
}

/**
 * Loads a sample order and authorizes the caller against the existing
 * seller/manufacturer model (mirrors the /advance route). Returns the order
 * row (with mfrClerkId) or null if not found / unauthorized.
 */
async function loadAuthorizedOrder(orderId: string, clerkUserId: string) {
  const [row] = await db
    .select({ order: sampleOrders, mfrClerkId: manufacturers.clerkId })
    .from(sampleOrders)
    .leftJoin(manufacturers, eq(sampleOrders.manufacturerId, manufacturers.id))
    .where(eq(sampleOrders.id, orderId))
    .limit(1);

  if (!row) return { status: 404 as const, order: null };

  const isSeller       = row.order.sellerId === clerkUserId;
  const isManufacturer = row.mfrClerkId === clerkUserId;
  if (!isSeller && !isManufacturer) return { status: 403 as const, order: null };

  return { status: 200 as const, order: row.order };
}

const ORDER_STAGES = [
  "payment_received",
  "processing",
  "cut_and_sew",
  "packing",
  "shipped",
  "delivered",
] as const;

function orderNotificationContext(order: Pick<typeof sampleOrders.$inferSelect, "id" | "orderType">) {
  const isBulk = order.orderType === "bulk";
  return {
    targetType: isBulk ? "bulk_order" : "sample_order",
    sellerCta: isBulk ? `/bulk-orders/${order.id}` : `/sample-orders/${order.id}`,
    manufacturerCta: `/manufacturers/orders/${order.id}`,
  };
}

export function isDefinitiveTransferRejection(error: unknown) {
  const statusCode = (error as { statusCode?: number } | null)?.statusCode;
  return statusCode != null && statusCode >= 400 && statusCode < 500
    && statusCode !== 409 && statusCode !== 429;
}

export function isAllowedCheckoutReturnUrl(value: unknown): value is string {
  return isAllowedBrandthreadCallbackUrl(value, "sample_checkout");
}

// ── GET /api/sample-orders ────────────────────────────────────────────────────

router.get("/", async (req, res) => {
  try {
    const sellerId = (req as any).clerkUserId as string;
    const rows = await db
      .select({
        order:        sampleOrders,
        mfrName:      manufacturers.businessName,
        mfrCountry:   manufacturers.country,
      })
      .from(sampleOrders)
      .leftJoin(manufacturers, eq(sampleOrders.manufacturerId, manufacturers.id))
      .where(eq(sampleOrders.sellerId, sellerId))
      .orderBy(desc(sampleOrders.createdAt));

    res.json(rows.map(r => ({
      ...r.order,
      manufacturerName:    r.mfrName,
      manufacturerCountry: r.mfrCountry,
      createdAt: r.order.createdAt.toISOString(),
      updatedAt: r.order.updatedAt.toISOString(),
      shippedAt: r.order.shippedAt?.toISOString() ?? null,
      deliveredAt: r.order.deliveredAt?.toISOString() ?? null,
    })));
  } catch (err) {
    req.log.error({ err }, "Failed to list sample orders");
    res.status(500).json({ error: "Failed to list orders" });
  }
});

// ── POST /api/sample-orders ────────────────────────────────────────────────────
// Creates order + Stripe PaymentIntent (manufacturer must have Connect account).

router.post("/", async (req, res) => {
  try {
    const sellerId = (req as any).clerkUserId as string;
    const parsed = CreateProductionOrderBody.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: parsed.error.flatten() }); return; }
    const { clientRequestId, manufacturerId, threadId, orderType, title, description, quantity, priceCents, notes } = parsed.data;
    const [duplicate] = await db.select().from(sampleOrders).where(and(
      eq(sampleOrders.sellerId, sellerId),
      eq(sampleOrders.clientRequestId, clientRequestId),
    )).limit(1);
    if (duplicate) {
      if (duplicate.manufacturerId !== manufacturerId || duplicate.threadId !== (threadId ?? null)
        || duplicate.orderType !== orderType || duplicate.title !== title
        || duplicate.quantity !== quantity || duplicate.priceCents !== priceCents) {
        res.status(409).json({ error: "clientRequestId was already used for a different order" });
        return;
      }
      res.json({ ...duplicate, createdAt: duplicate.createdAt.toISOString(), updatedAt: duplicate.updatedAt.toISOString() });
      return;
    }

    const [mfr] = await db
      .select({
        stripeAccountId: manufacturers.stripeAccountId,
        paymentSetup: manufacturers.paymentSetup,
        clerkId: manufacturers.clerkId,
        businessName: manufacturers.businessName,
      })
      .from(manufacturers)
      .where(and(eq(manufacturers.id, manufacturerId), visibleToSellerCondition(sellerId)))
      .limit(1);

    if (!mfr) { res.status(404).json({ error: "Manufacturer not found" }); return; }
    await db.insert(manufacturerRelationships).values({ sellerId, manufacturerId })
      .onConflictDoNothing();
    if (threadId != null) {
      const [thread] = await db.select({ id: manufacturerThreads.id }).from(manufacturerThreads)
        .where(and(
          eq(manufacturerThreads.id, threadId),
          eq(manufacturerThreads.manufacturerId, manufacturerId),
          eq(manufacturerThreads.buyerClerkId, sellerId),
        )).limit(1);
      if (!thread) { res.status(403).json({ error: "threadId is not an authorized thread for this manufacturer" }); return; }
    }

    const platformFeeCents = computeApplicationFeeCents(priceCents);
    const [order] = await db
      .insert(sampleOrders)
      .values({
        manufacturerId,
        sellerId,
        clientRequestId,
        threadId:  threadId ?? null,
        orderType,
        title,
        description: description ?? null,
        quantity,
        priceCents,
        platformFeeCents,
        stripePaymentIntentId: null,
        notes: notes ?? null,
        status: "pending_payment",
      }).onConflictDoNothing()
      .returning();
    if (!order) {
      const [existing] = await db.select().from(sampleOrders).where(and(
        eq(sampleOrders.sellerId, sellerId),
        eq(sampleOrders.clientRequestId, clientRequestId),
      )).limit(1);
      if (!existing) { res.status(409).json({ error: "Order request conflicted; refresh and retry" }); return; }
      res.json({ ...existing, createdAt: existing.createdAt.toISOString(), updatedAt: existing.updatedAt.toISOString() });
      return;
    }

    if (mfr.clerkId) {
      const notificationContext = orderNotificationContext(order);
      await publishNotification({
        userId: mfr.clerkId,
        category: "production",
        type: "manufacturer_sample_request",
        title: `New ${orderType} request`,
        body: title,
        actorName: await sellerNameFor(sellerId),
        targetId: order.id,
        targetType: notificationContext.targetType,
        cta: notificationContext.manufacturerCta,
      }).catch((error) => req.log.error({ err: error, orderId: order.id }, "Sample request notification failed"));
    }

    res.status(201).json({
      ...order,
      hasConnect:  !!mfr.stripeAccountId,
      manufacturerPayoutReady: mfr.paymentSetup,
      createdAt:   order.createdAt.toISOString(),
      updatedAt:   order.updatedAt.toISOString(),
    });
  } catch (err) {
    req.log.error({ err }, "Failed to create sample order");
    res.status(500).json({ error: "Failed to create order" });
  }
});

// Creates the single card-charge path for sample and bulk order cards
// (card, Apple Pay and Google Pay via Stripe Checkout). The Checkout Session is
// deterministic per order so retries/concurrent presses reuse Stripe's session.
router.post("/:id/checkout-session", async (req, res) => {
  try {
    const sellerId = (req as any).clerkUserId as string;
    const { returnUrl } = req.body ?? {};
    if (!isAllowedCheckoutReturnUrl(returnUrl)) {
      res.status(400).json({ error: "returnUrl must be an allowed Brandthread app or web URL" }); return;
    }
    const [row] = await db.select({
      order: sampleOrders,
      stripeAccountId: manufacturers.stripeAccountId,
      manufacturerName: manufacturers.businessName,
      verificationStatus: manufacturers.verificationStatus,
    })
      .from(sampleOrders).leftJoin(manufacturers, eq(sampleOrders.manufacturerId, manufacturers.id))
      .where(and(eq(sampleOrders.id, req.params.id), eq(sampleOrders.sellerId, sellerId))).limit(1);
    if (!row) { res.status(404).json({ error: "Order not found" }); return; }
    if (row.order.status !== "pending_payment" || row.order.walletPaymentState !== "pending") {
      res.status(409).json({ error: "Order is not awaiting payment" }); return;
    }
    if (!row.stripeAccountId) { res.status(409).json({ error: "Manufacturer cannot receive card payment" }); return; }
    if (row.verificationStatus !== "verified") {
      res.status(409).json({ error: "This manufacturer isn't verified yet, so this card can't be paid.", code: "MANUFACTURER_NOT_VERIFIED" }); return;
    }
    const stripe = requireStripe();
    const connectedAccount = await stripe.accounts.retrieve(row.stripeAccountId);
    // Cross-border "recipient" accounts never have charges enabled; destination
    // charges only need transfers + payouts, which connectReadiness accounts for.
    if (connectedAccount.deleted || !connectReadiness(connectedAccount).ready) {
      res.status(409).json({
        error: "Manufacturer payouts are not ready",
        code: "MANUFACTURER_PAYOUTS_INCOMPLETE",
        recovery: "Ask the manufacturer to complete Stripe verification and add an eligible bank account.",
      });
      return;
    }
    let checkoutSessionVersion = row.order.checkoutSessionVersion;
    if (row.order.stripeCheckoutSessionId) {
      const session = await stripe.checkout.sessions.retrieve(row.order.stripeCheckoutSessionId);
      // A paid/complete session must never be replaced; confirmation owns the
      // order transition. An open session is safely reusable.
      if (session.payment_status === "paid" || session.status === "complete" || session.status === "open") {
        res.json({ sessionId: session.id, url: session.url, paymentStatus: session.payment_status }); return;
      }
      // Expired/unpaid sessions are atomically detached. The incremented
      // version makes replacement idempotency distinct from the expired call.
      const [rotated] = await db.update(sampleOrders).set({
        stripeCheckoutSessionId: null,
        checkoutSessionVersion: sql`${sampleOrders.checkoutSessionVersion} + 1`,
        updatedAt: new Date(),
      }).where(and(
        eq(sampleOrders.id, row.order.id),
        eq(sampleOrders.status, "pending_payment"),
        eq(sampleOrders.stripeCheckoutSessionId, row.order.stripeCheckoutSessionId),
      )).returning({ checkoutSessionVersion: sampleOrders.checkoutSessionVersion });
      if (rotated) {
        checkoutSessionVersion = rotated.checkoutSessionVersion;
      } else {
        // Another request rotated/persisted a replacement. Re-read it rather
        // than returning the old expired session.
        const [current] = await db.select({
          stripeCheckoutSessionId: sampleOrders.stripeCheckoutSessionId,
          checkoutSessionVersion: sampleOrders.checkoutSessionVersion,
        }).from(sampleOrders).where(eq(sampleOrders.id, row.order.id)).limit(1);
        if (current?.stripeCheckoutSessionId) {
          const replacement = await stripe.checkout.sessions.retrieve(current.stripeCheckoutSessionId);
          res.json({ sessionId: replacement.id, url: replacement.url, paymentStatus: replacement.payment_status }); return;
        }
        checkoutSessionVersion = current?.checkoutSessionVersion ?? checkoutSessionVersion;
      }
    }
    // BT-452/454: the manufacturer-side fee covers Stripe processing (one
    // switch in @workspace/manufacturer-flow fees.ts); large bulk cards can
    // also be paid by US bank account (ACH), whose lower fee is settled when
    // the payment succeeds (lib/b2b/payments.ts).
    const fees = b2bFees({ priceCents: row.order.priceCents, method: "card" });
    const offerAch = achEligible(row.order);
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: offerAch ? ["card", "us_bank_account"] : ["card"],
      line_items: [{
        quantity: 1,
        price_data: {
          currency: "usd", unit_amount: row.order.priceCents,
          product_data: {
            name: `${row.order.orderType === "bulk" ? "Bulk order" : "Sample"}: ${row.order.title}`,
            description: [
              `${row.order.quantity.toLocaleString("en-US")} ${row.order.quantity === 1 ? "piece" : "pieces"}`,
              row.manufacturerName ? `made by ${row.manufacturerName}` : null,
              row.order.description,
            ].filter(Boolean).join(" · ").slice(0, 500),
          },
        },
      }, ...(fees.sellerSurchargeCents > 0 ? [{
        quantity: 1,
        price_data: { currency: "usd", unit_amount: fees.sellerSurchargeCents, product_data: { name: "Card processing" } },
      }] : [])],
      success_url: returnUrl.includes("?") ? `${returnUrl}&checkout_session_id={CHECKOUT_SESSION_ID}` : `${returnUrl}?checkout_session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: returnUrl,
      payment_intent_data: {
        application_fee_amount: fees.applicationFeeCents,
        transfer_data: { destination: row.stripeAccountId },
        metadata: { sampleOrderId: row.order.id, sellerId, manufacturerId: row.order.manufacturerId },
      },
      metadata: { sampleOrderId: row.order.id, sellerId },
    }, { idempotencyKey: `sample-order-checkout/${row.order.id}/v${checkoutSessionVersion}/b2b-fees` });
    const [persisted] = await db.update(sampleOrders).set({
      stripeCheckoutSessionId: session.id, updatedAt: new Date(),
      platformFeeCents: fees.platformFeeCents,
      processingFeeEstimateCents: fees.processingFeeEstimateCents,
      manufacturerNetCents: fees.manufacturerNetCents,
    }).where(and(
      eq(sampleOrders.id, row.order.id),
      eq(sampleOrders.status, "pending_payment"),
      sql`${sampleOrders.stripeCheckoutSessionId} IS NULL`,
      eq(sampleOrders.checkoutSessionVersion, checkoutSessionVersion),
    ))
      .returning({ stripeCheckoutSessionId: sampleOrders.stripeCheckoutSessionId });
    if (persisted) {
      res.status(201).json({ sessionId: persisted.stripeCheckoutSessionId, url: session.url, paymentStatus: session.payment_status }); return;
    }
    const [current] = await db.select({ stripeCheckoutSessionId: sampleOrders.stripeCheckoutSessionId })
      .from(sampleOrders).where(eq(sampleOrders.id, row.order.id)).limit(1);
    if (current?.stripeCheckoutSessionId) {
      const replacement = await stripe.checkout.sessions.retrieve(current.stripeCheckoutSessionId);
      res.json({ sessionId: replacement.id, url: replacement.url, paymentStatus: replacement.payment_status }); return;
    }
    res.status(409).json({ error: "Checkout session changed; retry" });
  } catch (err) {
    req.log.error({ err, orderId: req.params.id }, "Failed to create sample Checkout Session");
    res.status(500).json({ error: "Failed to create checkout session" });
  }
});

// Confirms that Stripe actually collected the seller payment. This endpoint is
// idempotent: a notification is emitted only when transitioning into paid state.
router.post("/:id/pay", async (req, res) => {
  try {
    const stripe = requireStripe();
    const sellerId = (req as any).clerkUserId as string;
    const [row] = await db.select({
      order: sampleOrders,
      mfrClerkId: manufacturers.clerkId,
      mfrName: manufacturers.businessName,
    }).from(sampleOrders)
      .leftJoin(manufacturers, eq(sampleOrders.manufacturerId, manufacturers.id))
      .where(and(eq(sampleOrders.id, req.params.id), eq(sampleOrders.sellerId, sellerId)))
      .limit(1);
    if (!row) { res.status(404).json({ error: "Order not found" }); return; }
    let paymentStatus: string;
    if (row.order.stripeCheckoutSessionId) {
      const session = await stripe.checkout.sessions.retrieve(row.order.stripeCheckoutSessionId);
      paymentStatus = session.payment_status;
      if (paymentStatus !== "paid") {
        res.status(409).json({ error: "Payment has not succeeded", paymentStatus }); return;
      }
    } else if (row.order.stripePaymentIntentId) {
      const intent = await stripe.paymentIntents.retrieve(row.order.stripePaymentIntentId);
      paymentStatus = intent.status;
      if (paymentStatus !== "succeeded") {
        res.status(409).json({ error: "Payment has not succeeded", paymentStatus }); return;
      }
    } else {
      res.status(409).json({ error: "Order has no payment session to confirm" }); return;
    }
    const [updated] = await db.update(sampleOrders)
      .set({ status: "payment_received", updatedAt: new Date() })
      .where(and(
        eq(sampleOrders.id, row.order.id),
        eq(sampleOrders.status, "pending_payment"),
      )).returning();
    if (!updated) {
      const [reconciled] = await db.select().from(sampleOrders)
        .where(eq(sampleOrders.id, row.order.id)).limit(1);
      if (reconciled?.status === "payment_received") {
        res.json({
          ...reconciled,
          paymentStatus,
          createdAt: reconciled.createdAt.toISOString(),
          updatedAt: reconciled.updatedAt.toISOString(),
        });
        return;
      }
      res.status(409).json({ error: "Order is no longer awaiting payment" }); return;
    }
    await db.insert(manufacturerActivityEvents).values({
      manufacturerId: row.order.manufacturerId,
      sampleOrderId: row.order.id,
      actorClerkId: sellerId,
      category: "payment",
      type: "payment_received",
      amountCents: row.order.priceCents,
      providerEventId: `checkout:${row.order.stripeCheckoutSessionId ?? row.order.stripePaymentIntentId}`,
      metadata: { source: "seller_confirmation", orderType: row.order.orderType },
    }).onConflictDoNothing({ target: manufacturerActivityEvents.providerEventId });
    if (row.mfrClerkId) {
      const notificationContext = orderNotificationContext(row.order);
      await publishNotification({
        userId: row.mfrClerkId, category: "production", type: "manufacturer_payment_received",
        title: "Payment received", body: `${row.order.title} is ready for production.`,
        targetId: row.order.id, targetType: notificationContext.targetType,
        cta: notificationContext.manufacturerCta,
      }).catch((error) => req.log.error({ err: error, orderId: row.order.id }, "Payment notification failed"));
    }
    inBackground(emailManufacturerOrderPaid(row.order.id), { orderId: row.order.id });
    res.json({ ...updated, paymentStatus, createdAt: updated.createdAt.toISOString(), updatedAt: updated.updatedAt.toISOString() });
  } catch (err) {
    req.log.error({ err, orderId: req.params.id }, "Failed to confirm sample order payment");
    res.status(500).json({ error: "Failed to confirm payment" });
  }
});

// ── GET /api/sample-orders/:id ────────────────────────────────────────────────

router.get("/:id", async (req, res) => {
  try {
    const clerkUserId = (req as any).clerkUserId as string;
    const auth = await loadAuthorizedOrder(req.params.id, clerkUserId);
    if (auth.status === 404) { res.status(404).json({ error: "Not found" }); return; }
    if (auth.status === 403) { res.status(403).json({ error: "Forbidden" }); return; }

    const [row] = await db
      .select({
        order:      sampleOrders,
        mfrName:    manufacturers.businessName,
        mfrCountry: manufacturers.country,
        mfrStripe:  manufacturers.stripeAccountId,
        mfrPaymentReady: manufacturers.paymentSetup,
        mfrTimeZone: manufacturers.timeZone,
      })
      .from(sampleOrders)
      .leftJoin(manufacturers, eq(sampleOrders.manufacturerId, manufacturers.id))
      .where(eq(sampleOrders.id, req.params.id))
      .limit(1);

    if (!row) { res.status(404).json({ error: "Not found" }); return; }

    const stageIndex = ORDER_STAGES.indexOf(row.order.status as any);

    res.json({
      ...row.order,
      manufacturerName:     row.mfrName,
      manufacturerCountry:  row.mfrCountry,
      manufacturerHasStripe: !!row.mfrStripe,
      manufacturerPayoutReady: row.mfrPaymentReady,
      manufacturerTimeZone: row.mfrTimeZone,
      stageIndex,
      stages: ORDER_STAGES,
      createdAt:  row.order.createdAt.toISOString(),
      updatedAt:  row.order.updatedAt.toISOString(),
      shippedAt:  row.order.shippedAt?.toISOString() ?? null,
      deliveredAt: row.order.deliveredAt?.toISOString() ?? null,
    });
  } catch (err) {
    req.log.error({ err, orderId: req.params.id }, "Failed to get sample order");
    res.status(500).json({ error: "Failed to get order" });
  }
});

// ── PATCH /api/sample-orders/:id/sample-detail ────────────────────────────────
// Persist seller sample-detail decisions and revision requests with the order.
// The tracker predates dedicated review/revision tables, so structured detail is
// kept in the order notes until those entities are introduced.
router.patch("/:id/sample-detail", async (req, res) => {
  try {
    const clerkUserId = (req as any).clerkUserId as string;
    const auth = await loadAuthorizedOrder(req.params.id, clerkUserId);
    if (auth.status === 404) { res.status(404).json({ error: "Not found" }); return; }
    if (auth.status === 403) { res.status(403).json({ error: "Forbidden" }); return; }
    if (auth.order!.sellerId !== clerkUserId) {
      res.status(403).json({ error: "Only the seller can submit sample decisions." }); return;
    }

    const { status, review, revision, expectedRevision } = req.body as {
      status?: string; review?: unknown; revision?: unknown; expectedRevision?: unknown;
    };
    if (typeof expectedRevision !== "number" || !Number.isInteger(expectedRevision) || expectedRevision < 1) {
      res.status(400).json({ error: "expectedRevision is required." }); return;
    }
    if (auth.order!.revision !== expectedRevision) {
      res.status(409).json({
        error: "Sample changed since it was loaded; refresh and review the latest values.",
        code: "STALE_WRITE",
      });
      return;
    }
    if (!review && !revision) {
      res.status(400).json({ error: "A review or revision request is required." }); return;
    }
    if (!["delivered", "review_needed"].includes(auth.order!.status)) {
      res.status(409).json({ error: "Sample must be delivered before a seller decision." }); return;
    }
    const reviewDecision = (review as { decision?: unknown } | undefined)?.decision;
    const expectedStatus = review
      ? reviewDecision === "approved" ? "approved" : reviewDecision === "rejected" ? "rejected" : "revision_requested"
      : "revision_requested";
    if (status !== expectedStatus) {
      res.status(400).json({ error: "Invalid seller decision transition." }); return;
    }
    // Notes hold the structured detail as JSON. Plain-text notes from an
    // older order (or JSON that isn't an object) are kept as `legacyNotes`
    // instead of being overwritten.
    let details: { review?: unknown; revisions?: unknown[]; legacyNotes?: string } = {};
    const notes = auth.order!.notes;
    if (notes) {
      let parsed: unknown;
      try { parsed = JSON.parse(notes); } catch { parsed = undefined; }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) details = parsed as typeof details;
      else details = { legacyNotes: notes };
    }
    if (review) details.review = review;
    if (revision) details.revisions = [...(Array.isArray(details.revisions) ? details.revisions : []), revision];
    const [updated] = await db.update(sampleOrders)
      .set({
        status: expectedStatus,
        notes: JSON.stringify(details),
        updatedAt: new Date(),
        revision: sql`${sampleOrders.revision} + 1`,
      })
      .where(and(
        eq(sampleOrders.id, req.params.id),
        eq(sampleOrders.sellerId, clerkUserId),
        eq(sampleOrders.revision, expectedRevision),
        eq(sampleOrders.status, auth.order!.status),
      ))
      .returning();
    if (!updated) {
      res.status(409).json({
        error: "Sample changed since it was loaded; refresh and review the latest values.",
        code: "STALE_WRITE",
      });
      return;
    }
    const [recipient] = await db.select({
      clerkId: manufacturers.clerkId,
    }).from(manufacturers)
      .where(eq(manufacturers.id, auth.order!.manufacturerId))
      .limit(1);
    if (recipient?.clerkId) {
      const notificationContext = orderNotificationContext(auth.order!);
      await publishNotification({
        userId: recipient.clerkId,
        category: "production",
        type: "manufacturer_order_status",
        title: `${auth.order!.title}: ${expectedStatus.replaceAll("_", " ")}`,
        body: "The seller submitted a sample decision.",
        targetId: auth.order!.id,
        targetType: notificationContext.targetType,
        cta: notificationContext.manufacturerCta,
      }).catch((error) => req.log.error({ err: error, orderId: auth.order!.id }, "Sample decision notification failed"));
    }
    res.json({ ...updated, createdAt: updated.createdAt.toISOString(), updatedAt: updated.updatedAt.toISOString() });
  } catch (err) {
    req.log.error({ err, orderId: req.params.id }, "Failed to update sample order detail");
    res.status(500).json({ error: "Failed to update sample detail" });
  }
});

// ── PATCH /api/sample-orders/:id/advance ──────────────────────────────────────
// Manufacturer advances production stage.

router.patch("/:id/advance", async (req, res) => {
  try {
    const clerkUserId = (req as any).clerkUserId as string;

    const [row] = await db
      .select({ order: sampleOrders, mfrClerkId: manufacturers.clerkId })
      .from(sampleOrders)
      .leftJoin(manufacturers, eq(sampleOrders.manufacturerId, manufacturers.id))
      .where(eq(sampleOrders.id, req.params.id))
      .limit(1);

    if (!row) { res.status(404).json({ error: "Not found" }); return; }

    const isManufacturer  = row.mfrClerkId === clerkUserId;
    if (!isManufacturer) {
      res.status(403).json({ error: "Forbidden" }); return;
    }

    const current = row.order.status;
    const idx     = ORDER_STAGES.indexOf(current as any);
    if (idx < 0 || idx >= ORDER_STAGES.length - 1) {
      res.status(400).json({ error: "Already at final stage" }); return;
    }

    const nextStage = ORDER_STAGES[idx + 1];
    if (nextStage === "shipped" && (
      typeof req.body?.trackingNumber !== "string" || !req.body.trackingNumber.trim()
      || typeof req.body?.carrier !== "string" || !req.body.carrier.trim()
    )) {
      res.status(400).json({ error: "carrier and trackingNumber are required when shipping an order" }); return;
    }
    const now       = new Date();
    const extra: Partial<typeof sampleOrders.$inferInsert> = {};
    if (nextStage === "shipped") {
      extra.shippedAt = now;
      extra.trackingNumber = req.body.trackingNumber.trim();
      extra.carrier = req.body.carrier.trim();
    }
    if (nextStage === "delivered") extra.deliveredAt = now;

    const [updated] = await db
      .update(sampleOrders)
      .set({ status: nextStage, ...extra, updatedAt: now, revision: sql`${sampleOrders.revision} + 1` })
      .where(and(eq(sampleOrders.id, req.params.id), eq(sampleOrders.status, current)))
      .returning();
    if (!updated) { res.status(409).json({ error: "Order status changed; refresh and retry" }); return; }
    await afterStageChange({
      order: updated, actorRole: "manufacturer", actorClerkId: clerkUserId,
      fromStatus: current, toStatus: nextStage, carrier: updated.carrier, trackingNumber: updated.trackingNumber,
    }).catch((error) => req.log.error({ err: error, orderId: updated.id }, "Failed to record order stage event"));

    const notificationContext = orderNotificationContext(row.order);
    await publishNotification({
      userId: row.order.sellerId, category: "production", type: "manufacturer_order_status",
      title: `${row.order.title} is now ${nextStage.replaceAll("_", " ")}`,
      body: "Your manufacturer updated the order status.",
      targetId: row.order.id,
      targetType: notificationContext.targetType,
      cta: notificationContext.sellerCta,
    }).catch((error) => req.log.error({ err: error, orderId: row.order.id }, "Order status notification failed"));

    res.json({
      ...updated,
      createdAt:  updated.createdAt.toISOString(),
      updatedAt:  updated.updatedAt.toISOString(),
      shippedAt:  updated.shippedAt?.toISOString() ?? null,
      deliveredAt: updated.deliveredAt?.toISOString() ?? null,
    });
  } catch (err) {
    req.log.error({ err, orderId: req.params.id }, "Failed to advance sample order stage");
    res.status(500).json({ error: "Failed to advance stage" });
  }
});

// ── PATCH /api/sample-orders/:id/tracking ─────────────────────────────────────
// Manufacturer records tracking only once production has reached packing. Stripe
// destination charges already route payment to Connect; creating a Transfer here
// would duplicate the settlement and is intentionally not performed.

router.patch("/:id/tracking", async (req, res) => {
  try {
    const clerkUserId = (req as any).clerkUserId as string;
    const { trackingNumber, carrier } = req.body ?? {};

    if (typeof trackingNumber !== "string" || !trackingNumber.trim()) {
      res.status(400).json({ error: "trackingNumber required" }); return;
    }
    if (typeof carrier !== "string" || !carrier.trim()) {
      res.status(400).json({ error: "carrier is required" }); return;
    }

    const [row] = await db
      .select({
        order: sampleOrders,
        mfrClerkId: manufacturers.clerkId,
      })
      .from(sampleOrders)
      .leftJoin(manufacturers, eq(sampleOrders.manufacturerId, manufacturers.id))
      .where(eq(sampleOrders.id, req.params.id))
      .limit(1);

    if (!row) { res.status(404).json({ error: "Not found" }); return; }
    if (row.mfrClerkId !== clerkUserId) { res.status(403).json({ error: "Forbidden" }); return; }

    const order = row.order;
    if (order.status !== "packing") {
      res.status(409).json({ error: "Tracking can only be added when the order is packing" }); return;
    }
    const now   = new Date();

    const [updated] = await db
      .update(sampleOrders)
      .set({
        trackingNumber: trackingNumber.trim(),
        carrier:         carrier.trim(),
        status:          "shipped",
        shippedAt:       now,
        updatedAt:       now,
        revision:        sql`${sampleOrders.revision} + 1`,
      })
      .where(and(eq(sampleOrders.id, req.params.id), eq(sampleOrders.status, "packing")))
      .returning();
    if (!updated) { res.status(409).json({ error: "Order status changed; refresh and retry" }); return; }
    await afterStageChange({
      order: updated, actorRole: "manufacturer", actorClerkId: clerkUserId,
      fromStatus: "packing", toStatus: "shipped", carrier: updated.carrier, trackingNumber: updated.trackingNumber,
    }).catch((error) => req.log.error({ err: error, orderId: updated.id }, "Failed to record order stage event"));

    res.json({
      ...updated,
      createdAt:   updated.createdAt.toISOString(),
      updatedAt:   updated.updatedAt.toISOString(),
      shippedAt:   updated.shippedAt?.toISOString() ?? null,
      deliveredAt: updated.deliveredAt?.toISOString() ?? null,
    });
  } catch (err) {
    req.log.error({ err, orderId: req.params.id }, "Failed to add sample order tracking");
    res.status(500).json({ error: "Failed to add tracking" });
  }
});

// ── GET /api/sample-orders/:id/payment-options ────────────────────────────────
router.get("/:id/payment-options", async (req, res) => {
  try {
    const sellerId = (req as any).clerkUserId as string;
    const [order] = await db.select().from(sampleOrders).where(and(
      eq(sampleOrders.id, req.params.id), eq(sampleOrders.sellerId, sellerId),
    )).limit(1);
    if (!order) { res.status(404).json({ error: "Order not found" }); return; }
    if (order.orderType !== "bulk" || order.status !== "pending_payment" || order.walletPaymentState !== "pending") {
      res.status(409).json({ error: "Order is not eligible for wallet payment" }); return;
    }
    const wallets = await db.select().from(dropWallets).where(eq(dropWallets.sellerId, sellerId));
    const bulkPaid = await walletBulkPaidCents(wallets.map((wallet) => wallet.id), order.id);
    res.json({
      orderId: order.id,
      requiredCents: order.priceCents,
      wallets: wallets.map((wallet) => {
        const availableCents = wallet.balanceCents - wallet.releasedCents - wallet.reservedCents;
        // BT-065: bulk orders may use only part of a drop's pre-order money.
        const bulkRemainingCents = bulkWalletRemainingCents(wallet.balanceCents, bulkPaid.get(wallet.id) ?? 0);
        return {
          id: wallet.id, dropId: wallet.dropId, availableCents, bulkRemainingCents,
          eligible: availableCents >= order.priceCents && bulkRemainingCents >= order.priceCents,
        };
      }),
    });
  } catch (err) {
    req.log.error({ err, orderId: req.params.id }, "Failed to list wallet payment options");
    res.status(500).json({ error: "Failed to list payment options" });
  }
});

/** Cumulative paid/claimed bulk allowance, excluding one order. Reversals do
 * not recycle the cap: even a partial reversal changes the whole card's state. */
async function walletBulkPaidCents(walletIds: string[], excludeOrderId: string): Promise<Map<string, number>> {
  if (walletIds.length === 0) return new Map();
  const rows = await db.select({
    walletId: sampleOrders.walletId,
    total: sql<string>`COALESCE(SUM(${sampleOrders.priceCents}), 0)`,
  }).from(sampleOrders).where(and(
    inArray(sampleOrders.walletId, walletIds),
    inArray(sampleOrders.walletPaymentState, ["processing", "paid", "reversed"]),
    ne(sampleOrders.id, excludeOrderId),
  )).groupBy(sampleOrders.walletId);
  return new Map(rows.map((row) => [row.walletId as string, Number(row.total)]));
}

// ── POST /api/sample-orders/:id/pay-from-wallet ───────────────────────────────
// Seller pays a bulk order from their drop wallet (no new card charge).

router.post("/:id/pay-from-wallet", async (req, res) => {
  try {
    const stripe   = requireStripe();
    const sellerId = (req as any).clerkUserId as string;
    const { walletId } = req.body;

    if (!walletId) { res.status(400).json({ error: "walletId required" }); return; }

    const [row] = await db
      .select({
        order:       sampleOrders,
        mfrStripeId: manufacturers.stripeAccountId,
        mfrClerkId: manufacturers.clerkId,
        mfrVerificationStatus: manufacturers.verificationStatus,
        wallet:      dropWallets,
      })
      .from(sampleOrders)
      .leftJoin(manufacturers, eq(sampleOrders.manufacturerId, manufacturers.id))
      .leftJoin(dropWallets, eq(dropWallets.id, walletId))
      .where(and(eq(sampleOrders.id, req.params.id), eq(sampleOrders.sellerId, sellerId)))
      .limit(1);

    if (!row?.order) { res.status(404).json({ error: "Order not found" }); return; }
    if (!row.wallet) { res.status(404).json({ error: "Wallet not found" }); return; }

    const order  = row.order;
    const wallet = row.wallet;
    if (order.orderType !== "bulk" || order.status !== "pending_payment" || order.stripeTransferId
      || !["pending", "processing"].includes(order.walletPaymentState)) {
      res.status(409).json({ error: "This bulk order is not eligible for wallet payment" }); return;
    }
    if (wallet.sellerId !== sellerId) { res.status(403).json({ error: "Wallet does not belong to you" }); return; }
    // Held preorder money can only fund production while its drop is live;
    // a failing or finished drop's money belongs to refunds / releases.
    const [walletDrop] = await db.select({ escrowState: drops.escrowState })
      .from(drops).where(eq(drops.id, wallet.dropId)).limit(1);
    if (!walletDrop?.escrowState || !(DROP_OPEN_STATES as readonly string[]).includes(walletDrop.escrowState)) {
      res.status(409).json({
        error: "This drop's held funds can no longer pay for production",
        code: "DROP_FUNDS_UNAVAILABLE",
      });
      return;
    }
    if (!row.mfrStripeId) { res.status(409).json({ error: "Manufacturer cannot receive wallet payment" }); return; }
    if (order.walletPaymentState === "pending" && row.mfrVerificationStatus !== "verified") {
      res.status(409).json({ error: "This manufacturer isn't verified yet, so this card can't be paid.", code: "MANUFACTURER_NOT_VERIFIED" }); return;
    }
    // BT-065: a new wallet payment needs a manufacturer quote, a verified and
    // independent manufacturer, and stays under the drop's bulk cap. An
    // in-flight ("processing") payment is only reconciled below.
    if (order.walletPaymentState === "pending") {
      const [mfr] = await db.select({
        status: manufacturers.status, verifiedAt: manufacturers.verifiedAt, contactEmail: manufacturers.contactEmail,
      }).from(manufacturers).where(eq(manufacturers.id, order.manufacturerId)).limit(1);
      const [mfrUser] = row.mfrClerkId
        ? await db.select({ email: users.email }).from(users).where(eq(users.clerkId, row.mfrClerkId)).limit(1)
        : [];
      const [seller] = await db.select({ email: users.email, stripeAccountId: users.stripeAccountId })
        .from(users).where(eq(users.clerkId, sellerId)).limit(1);
      const bulkPaid = await walletBulkPaidCents([wallet.id], order.id);
      const [manufacturerLogin, sellerLogin] = await Promise.all([
        row.mfrClerkId ? loginFor(row.mfrClerkId) : Promise.resolve(null), loginFor(sellerId),
      ]);
      const [manufacturerBanks, sellerBanks] = await Promise.all([
        connectedBankFingerprints(stripe, row.mfrStripeId),
        connectedBankFingerprints(stripe, seller?.stripeAccountId),
      ]);
      const refusal = bulkWalletRefusal({
        order: { issuedBy: order.issuedBy, priceCents: order.priceCents },
        manufacturer: {
          status: mfr?.status, verifiedAt: mfr?.verifiedAt, clerkId: manufacturerLogin, stripeAccountId: row.mfrStripeId,
          emails: [mfr?.contactEmail, mfrUser?.email],
          bankFingerprints: manufacturerBanks,
        },
        seller: { clerkId: sellerLogin, stripeAccountId: seller?.stripeAccountId, email: seller?.email, bankFingerprints: sellerBanks },
        wallet: { balanceCents: wallet.balanceCents, bulkPaidCents: bulkPaid.get(wallet.id) ?? 0 },
      });
      if (refusal) {
        req.log.warn({ orderId: order.id, code: refusal.code }, "Wallet bulk payment refused");
        res.status(refusal.status).json({ error: refusal.message, code: refusal.code, ...(refusal.details ?? {}) });
        return;
      }
    }
    const connectedAccount = await stripe.accounts.retrieve(row.mfrStripeId);
    if (connectedAccount.deleted || !connectReadiness(connectedAccount).ready) {
      res.status(409).json({
        error: "Manufacturer payouts are not ready",
        code: "MANUFACTURER_PAYOUTS_INCOMPLETE",
        recovery: "Ask the manufacturer to complete Stripe verification and add an eligible bank account.",
      });
      return;
    }
    const attemptKey = order.walletPaymentAttemptKey ?? `sample-order-wallet/${order.id}`;
    if (order.walletPaymentState === "processing" && order.walletId !== walletId) {
      res.status(409).json({ error: "Payment is already processing from a different wallet" }); return;
    }

    // BT-453: wallet-funded bulk carries the same 5% platform fee as a card
    // (no processing: no card is charged). A claim made before fees were
    // fixed on the row keeps its original full-amount transfer on retry.
    const walletFees = b2bFees({ priceCents: order.priceCents, method: "drop_wallet" });
    const transferCents = order.walletPaymentState === "processing"
      ? (order.manufacturerNetCents ?? order.priceCents)
      : walletFees.manufacturerNetCents;

    // Claim the order and reserve funds together before calling Stripe. Both
    // predicates are conditional, so replayed/concurrent requests cannot pay it.
    const claimed = order.walletPaymentState === "processing" ? true : await db.transaction(async (tx) => {
      const [claim] = await tx.update(sampleOrders).set({
        walletPaymentState: "processing", walletPaymentAttemptKey: attemptKey,
        walletId, updatedAt: new Date(),
        platformFeeCents: walletFees.platformFeeCents, processingFeeEstimateCents: 0,
        manufacturerNetCents: walletFees.manufacturerNetCents, paymentMethodType: "drop_wallet",
      }).where(and(
        eq(sampleOrders.id, order.id), eq(sampleOrders.sellerId, sellerId),
        eq(sampleOrders.orderType, "bulk"), eq(sampleOrders.status, "pending_payment"),
        eq(sampleOrders.walletPaymentState, "pending"),
        sql`${sampleOrders.walletId} IS NULL`, sql`${sampleOrders.stripeTransferId} IS NULL`,
      )).returning({ id: sampleOrders.id });
      if (!claim) return false;
      await lockDrop(tx, wallet.dropId);
      // Recheck the lifecycle and cumulative cap under the same drop lock as
      // refunds, releases and wallet reservations. A preflight read cannot
      // protect against two different bulk cards being paid concurrently.
      const [currentDrop] = await tx.select({ state: drops.escrowState })
        .from(drops).where(eq(drops.id, wallet.dropId)).limit(1);
      const [currentWallet] = await tx.select().from(dropWallets).where(eq(dropWallets.id, walletId)).limit(1);
      if (!currentDrop?.state || !(DROP_OPEN_STATES as readonly string[]).includes(currentDrop.state)) {
        throw new Error("DROP_FUNDS_UNAVAILABLE");
      }
      const [spent] = await tx.select({ total: sql<string>`COALESCE(SUM(${sampleOrders.priceCents}), 0)` })
        .from(sampleOrders).where(and(eq(sampleOrders.walletId, walletId),
          ne(sampleOrders.id, order.id), inArray(sampleOrders.walletPaymentState, ["processing", "paid", "reversed"])));
      if (!currentWallet || order.priceCents > bulkWalletRemainingCents(currentWallet.balanceCents, Number(spent?.total ?? 0))) {
        throw new Error("BULK_EXCEEDS_PREORDER_CAP");
      }
      const [reserved] = await tx.update(dropWallets).set({
        reservedCents: sql`${dropWallets.reservedCents} + ${order.priceCents}`,
        updatedAt: new Date(),
      }).where(and(eq(dropWallets.id, walletId), eq(dropWallets.sellerId, sellerId),
        sql`${dropWallets.balanceCents} - ${dropWallets.releasedCents} - ${dropWallets.reservedCents} >= ${order.priceCents}`,
      )).returning({ id: dropWallets.id });
      if (!reserved) throw new Error("INSUFFICIENT_WALLET");
      return true;
    }).catch((error) => {
      if ((error as Error).message === "INSUFFICIENT_WALLET") return false;
      throw error;
    });
    if (!claimed) { res.status(409).json({ error: "Wallet funds unavailable or payment already in progress" }); return; }

    let stripeTransferId: string;
    try {
      const transfer = await stripe.transfers.create({
        amount: transferCents, currency: "usd", destination: row.mfrStripeId,
        transfer_group: wallet.stripeTransferGroup ?? `drop_${wallet.dropId}`,
        metadata: {
          sampleOrderId: order.id, sellerId, paymentSource: "drop_wallet",
          platformFeeCents: String(order.priceCents - transferCents),
        },
      }, { idempotencyKey: attemptKey });
      stripeTransferId = transfer.id;
    } catch (error) {
      // A 4xx request error (other than conflict/rate limiting) is definitive:
      // Stripe rejected the transfer before creation. Network/5xx/ambiguous
      // errors retain processing+reservation so retry reconciles via the same key.
      const definitivelyRejected = isDefinitiveTransferRejection(error);
      if (definitivelyRejected) {
        await db.transaction(async (tx) => {
          const [released] = await tx.update(sampleOrders).set({
            walletPaymentState: "pending", walletId: null, updatedAt: new Date(),
          }).where(and(
            eq(sampleOrders.id, order.id), eq(sampleOrders.walletPaymentState, "processing"),
            eq(sampleOrders.walletPaymentAttemptKey, attemptKey),
          )).returning({ id: sampleOrders.id });
          if (released) {
            await tx.update(dropWallets).set({
              reservedCents: sql`GREATEST(${dropWallets.reservedCents} - ${order.priceCents}, 0)`,
              updatedAt: new Date(),
            }).where(and(eq(dropWallets.id, walletId), eq(dropWallets.sellerId, sellerId)));
          }
        });
      }
      throw error;
    }

    const reconciliation = await db.transaction(async (tx) => {
      const finalized = await tx.update(sampleOrders).set({
        walletId, stripeTransferId, walletPaymentState: "paid", status: "payment_received", updatedAt: new Date(),
      }).where(and(eq(sampleOrders.id, order.id), eq(sampleOrders.walletPaymentState, "processing")))
        .returning();
      let reconciled = finalized[0];
      if (reconciled) {
        await lockDrop(tx, wallet.dropId);
        await tx.update(dropWallets).set({
          releasedCents: sql`${dropWallets.releasedCents} + ${order.priceCents}`,
          reservedCents: sql`GREATEST(${dropWallets.reservedCents} - ${order.priceCents}, 0)`,
          updatedAt: new Date(),
        }).where(and(eq(dropWallets.id, walletId), eq(dropWallets.sellerId, sellerId)));
        await tx.insert(dropWalletTransactions).values({
          walletId, type: "bulk_payment", amountCents: order.priceCents,
          sampleOrderId: order.id, description: `Bulk order payment: ${order.title}`, stripeTransferId,
        }).onConflictDoNothing();
        await recordBulkPaidFromHeld(tx, {
          sampleOrderId: order.id,
          dropId: wallet.dropId,
          sellerId,
          manufacturerId: order.manufacturerId,
          amountCents: order.priceCents,
          platformFeeCents: order.priceCents - transferCents,
          transferId: stripeTransferId,
        });
      } else {
        [reconciled] = await tx.select().from(sampleOrders).where(and(
          eq(sampleOrders.id, order.id),
          eq(sampleOrders.status, "payment_received"),
          eq(sampleOrders.walletPaymentState, "paid"),
          eq(sampleOrders.stripeTransferId, stripeTransferId),
        )).limit(1);
        if (!reconciled) throw new Error("WALLET_FINALIZE_CONFLICT");
      }
      const existingPayment = await tx.select({ id: manufacturerActivityEvents.id })
        .from(manufacturerActivityEvents).where(and(
          eq(manufacturerActivityEvents.sampleOrderId, order.id),
          eq(manufacturerActivityEvents.type, "payment_received"),
        )).limit(1);
      const [notificationOwner] = existingPayment.length ? [] : await tx.insert(manufacturerActivityEvents).values({
        manufacturerId: order.manufacturerId,
        sampleOrderId: order.id,
        actorClerkId: sellerId,
        category: "payment",
        type: "payment_received",
        amountCents: order.priceCents,
        providerEventId: `transfer:${stripeTransferId}`,
        metadata: { source: "drop_wallet", orderType: order.orderType, notificationOwner: "request" },
      }).onConflictDoNothing({ target: manufacturerActivityEvents.providerEventId })
        .returning({ id: manufacturerActivityEvents.id });
      const dropDebt = await moveFailedDropShortfall(tx, wallet.dropId);
      return { order: reconciled, ownsNotification: !!notificationOwner, dropDebt };
    });
    await announceFailedDropShortfall(reconciliation.dropDebt);
    if (row.mfrClerkId && reconciliation.ownsNotification) {
      const notificationContext = orderNotificationContext(order);
      await publishNotification({
        userId: row.mfrClerkId, category: "production", type: "manufacturer_payment_received",
        title: "Payment received", body: `${order.title} is ready for production.`,
        targetId: order.id, targetType: notificationContext.targetType,
        cta: notificationContext.manufacturerCta,
      }).catch((error) => req.log.error({ err: error, orderId: order.id }, "Wallet payment notification failed"));
    }
    if (reconciliation.ownsNotification) inBackground(emailManufacturerOrderPaid(order.id), { orderId: order.id });

    res.json({
      ...reconciliation.order,
      paidFromWallet: true,
      createdAt: reconciliation.order.createdAt.toISOString(),
      updatedAt: reconciliation.order.updatedAt.toISOString(),
    });
  } catch (err) {
    if (err instanceof BulkBankIdentityError) {
      res.status(err.status).json({ error: publicErrorMessage(err.status, err), code: err.code }); return;
    }
    if (err instanceof Error && ["BULK_EXCEEDS_PREORDER_CAP", "DROP_FUNDS_UNAVAILABLE"].includes(err.message)) {
      res.status(409).json({ error: err.message === "BULK_EXCEEDS_PREORDER_CAP"
        ? "This payment exceeds the remaining manufacturer allowance for the drop."
        : "This drop's held funds can no longer pay for production.", code: err.message });
      return;
    }
    req.log.error({ err, orderId: req.params.id }, "Failed to pay sample order from wallet");
    res.status(500).json({ error: "Failed to pay from wallet" });
  }
});

// ── Refunds and seller cancel requests on paid cards (BT-460) ─────────────────
// POST /:id/refund                     manufacturer refunds (full or partial)
// POST /:id/cancel-request             seller asks to cancel before production starts
// POST /:id/cancel-request/approve     manufacturer approves → full refund
// POST /:id/cancel-request/decline     manufacturer declines
// Admins refund through POST /api/admin/sample-orders/:id/refund.

function sendRefundError(res: express.Response, err: unknown, req: express.Request, orderId: string) {
  if (err instanceof B2bRefundError) { res.status(err.status).json({ error: publicErrorMessage(err.status, err), code: err.code }); return; }
  if ((err as { status?: number })?.status === 503) { res.status(503).json({ error: "Payments are not configured on this server." }); return; }
  req.log.error({ err, orderId }, "Sample order refund failed");
  res.status(500).json({ error: "The refund couldn't be completed. Try again." });
}

function serializeRefundResult(result: Awaited<ReturnType<typeof refundSampleOrder>>) {
  return {
    refund: {
      id: result.refund.id, amountCents: result.refund.amountCents, state: result.refund.state,
      platformFeeRefundedCents: result.refund.platformFeeRefundedCents, method: result.refund.method,
      createdAt: result.refund.createdAt.toISOString(),
    },
    order: {
      ...result.order,
      manufacturerNetCents: manufacturerNetCents(result.order),
      createdAt: result.order.createdAt.toISOString(),
      updatedAt: result.order.updatedAt.toISOString(),
      shippedAt: result.order.shippedAt?.toISOString() ?? null,
      deliveredAt: result.order.deliveredAt?.toISOString() ?? null,
    },
    replayed: result.replayed,
  };
}

router.post("/:id/refund", async (req, res) => {
  try {
    const clerkUserId = (req as any).clerkUserId as string;
    const [row] = await db.select({ order: sampleOrders, mfrClerkId: manufacturers.clerkId })
      .from(sampleOrders).leftJoin(manufacturers, eq(sampleOrders.manufacturerId, manufacturers.id))
      .where(eq(sampleOrders.id, req.params.id)).limit(1);
    if (!row) { res.status(404).json({ error: "Order not found" }); return; }
    if (row.mfrClerkId !== clerkUserId) {
      res.status(403).json({ error: "Only the manufacturer can refund this order." }); return;
    }
    const { amountCents, reason, idempotencyKey } = (req.body ?? {}) as { amountCents?: unknown; reason?: unknown; idempotencyKey?: unknown };
    if (amountCents !== undefined && amountCents !== null && (!Number.isSafeInteger(amountCents) || (amountCents as number) < 1)) {
      res.status(400).json({ error: "amountCents must be a positive whole number of cents." }); return;
    }
    if (reason !== undefined && reason !== null && (typeof reason !== "string" || reason.length > 500)) {
      res.status(400).json({ error: "Reason must be 500 characters or fewer." }); return;
    }
    const result = await refundSampleOrder({
      orderId: row.order.id,
      amountCents: (amountCents as number | undefined) ?? null,
      reason: (reason as string | undefined) ?? null,
      actor: { role: "manufacturer", clerkId: clerkUserId },
      idempotencyKey: typeof idempotencyKey === "string" ? idempotencyKey : null,
      notify: publishNotification,
    });
    res.json(serializeRefundResult(result));
  } catch (err) {
    sendRefundError(res, err, req, req.params.id);
  }
});

router.post("/:id/cancel-request", async (req, res) => {
  try {
    const sellerId = (req as any).clerkUserId as string;
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (reason.length > 500) { res.status(400).json({ error: "Reason must be 500 characters or fewer." }); return; }
    const [row] = await db.select({ order: sampleOrders, mfrClerkId: manufacturers.clerkId })
      .from(sampleOrders).leftJoin(manufacturers, eq(sampleOrders.manufacturerId, manufacturers.id))
      .where(and(eq(sampleOrders.id, req.params.id), eq(sampleOrders.sellerId, sellerId))).limit(1);
    if (!row) { res.status(404).json({ error: "Order not found" }); return; }
    if (row.order.cancelRequestState === "requested") {
      res.json({ ...row.order, createdAt: row.order.createdAt.toISOString(), updatedAt: row.order.updatedAt.toISOString() }); return;
    }
    if (row.order.status !== "payment_received") {
      res.status(409).json({
        error: row.order.status === "pending_payment"
          ? "This card isn't paid yet. Decline it instead."
          : "Production has started, so this order can't be cancelled here. Message the manufacturer about a refund.",
        code: "PRODUCTION_STARTED",
      });
      return;
    }
    if (row.order.cancelRequestState !== "none") {
      res.status(409).json({ error: "The manufacturer already answered a cancel request for this order.", code: "ALREADY_ANSWERED" }); return;
    }
    const [updated] = await db.update(sampleOrders).set({
      cancelRequestState: "requested", cancelRequestReason: reason || null, cancelRequestedAt: new Date(),
      updatedAt: new Date(), revision: sql`${sampleOrders.revision} + 1`,
    }).where(and(
      eq(sampleOrders.id, row.order.id), eq(sampleOrders.status, "payment_received"), eq(sampleOrders.cancelRequestState, "none"),
    )).returning();
    if (!updated) { res.status(409).json({ error: "This order changed. Refresh and try again.", code: "STALE_WRITE" }); return; }
    await recordOrderEvent(db, {
      order: updated, actorRole: "seller", actorClerkId: sellerId,
      fromStatus: updated.status, toStatus: updated.status, note: `Asked to cancel${reason ? `: ${reason}` : ""}`,
    }).catch((err) => req.log.error({ err, orderId: updated.id }, "Failed to record cancel request event"));
    await postThreadSystemMessage(db, {
      threadId: updated.threadId,
      content: `The seller asked to cancel "${updated.title}" and get a refund${reason ? `: ${reason}` : "."}`,
      notify: "manufacturer",
      dedupeKey: `cancel-request:${updated.id}`,
    }).catch((err) => req.log.error({ err, orderId: updated.id }, "Failed to post cancel request message"));
    if (row.mfrClerkId) {
      const notificationContext = orderNotificationContext(updated);
      await publishNotification({
        userId: row.mfrClerkId, category: "production", type: "manufacturer_cancel_requested",
        title: `Cancel requested: ${updated.title}`,
        body: reason || "The seller asked to cancel before production starts. Approve to refund them, or decline.",
        targetId: updated.id, targetType: notificationContext.targetType, cta: notificationContext.manufacturerCta,
      }).catch((err) => req.log.error({ err, orderId: updated.id }, "Cancel request notification failed"));
    }
    res.status(201).json({ ...updated, createdAt: updated.createdAt.toISOString(), updatedAt: updated.updatedAt.toISOString() });
  } catch (err) {
    req.log.error({ err, orderId: req.params.id }, "Failed to request cancellation");
    res.status(500).json({ error: "The cancel request couldn't be sent. Try again." });
  }
});

router.post("/:id/cancel-request/:decision", async (req, res) => {
  const decision = req.params.decision;
  if (decision !== "approve" && decision !== "decline") { res.status(404).json({ error: "Not found" }); return; }
  try {
    const clerkUserId = (req as any).clerkUserId as string;
    const [row] = await db.select({ order: sampleOrders, mfrClerkId: manufacturers.clerkId, mfrName: manufacturers.businessName })
      .from(sampleOrders).leftJoin(manufacturers, eq(sampleOrders.manufacturerId, manufacturers.id))
      .where(eq(sampleOrders.id, req.params.id)).limit(1);
    if (!row) { res.status(404).json({ error: "Order not found" }); return; }
    if (row.mfrClerkId !== clerkUserId) { res.status(403).json({ error: "Only the manufacturer can answer a cancel request." }); return; }
    if (decision === "approve") {
      // A refund already made for this request replays; any other state needs an open request.
      if (row.order.cancelRequestState !== "requested" && row.order.cancelRequestState !== "approved") {
        res.status(409).json({ error: "There's no open cancel request on this order.", code: "NO_REQUEST" }); return;
      }
      const result = await refundSampleOrder({
        orderId: row.order.id,
        reason: row.order.cancelRequestReason ? `Seller cancelled: ${row.order.cancelRequestReason}` : "Seller cancelled before production",
        actor: { role: "cancel_request", clerkId: clerkUserId },
        idempotencyKey: "cancel-request",
        retryAfterFailure: true,
        notify: publishNotification,
      });
      res.json(serializeRefundResult(result));
      return;
    }
    if (row.order.cancelRequestState !== "requested") {
      res.status(409).json({ error: "There's no open cancel request on this order.", code: "NO_REQUEST" }); return;
    }
    const note = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 500) : "";
    const [updated] = await db.update(sampleOrders).set({
      cancelRequestState: "declined", updatedAt: new Date(), revision: sql`${sampleOrders.revision} + 1`,
    }).where(and(eq(sampleOrders.id, row.order.id), eq(sampleOrders.cancelRequestState, "requested"))).returning();
    if (!updated) { res.status(409).json({ error: "This order changed. Refresh and try again.", code: "STALE_WRITE" }); return; }
    await recordOrderEvent(db, {
      order: updated, actorRole: "manufacturer", actorClerkId: clerkUserId,
      fromStatus: updated.status, toStatus: updated.status, note: `Declined the cancel request${note ? `: ${note}` : ""}`,
    }).catch((err) => req.log.error({ err, orderId: updated.id }, "Failed to record cancel decline event"));
    await postThreadSystemMessage(db, {
      threadId: updated.threadId,
      content: `${row.mfrName ?? "The manufacturer"} declined the cancel request for "${updated.title}"${note ? `: ${note}` : "."}`,
      notify: "seller",
      dedupeKey: `cancel-declined:${updated.id}`,
    }).catch((err) => req.log.error({ err, orderId: updated.id }, "Failed to post cancel decline message"));
    const notificationContext = orderNotificationContext(updated);
    await publishNotification({
      userId: updated.sellerId, category: "production", type: "manufacturer_cancel_declined",
      title: `Cancel declined: ${updated.title}`,
      body: note || `${row.mfrName ?? "The manufacturer"} is going ahead with production.`,
      targetId: updated.id, targetType: notificationContext.targetType, cta: notificationContext.sellerCta,
    }).catch((err) => req.log.error({ err, orderId: updated.id }, "Cancel decline notification failed"));
    res.json({ ...updated, createdAt: updated.createdAt.toISOString(), updatedAt: updated.updatedAt.toISOString() });
  } catch (err) {
    sendRefundError(res, err, req, req.params.id);
  }
});

// ── POST /api/sample-orders/:id/images/request-upload ────────────────────────
// Returns a presigned GCS PUT URL plus the normalized objectPath. The client
// never parses the signed URL — the server supplies objectPath authoritatively.

router.post("/:id/images/request-upload", async (_req, res) => {
  res.status(410).json({ error: "Direct image uploads are no longer supported. Use the authenticated upload endpoint." });
});

// ── POST /api/sample-orders/:id/images/upload ─────────────────────────────────
// A raw, authenticated upload avoids an unconstrained client-direct storage write.
// The parser rejects bodies above 20 MB before any object is created.
router.post("/:id/images/upload", acceptUploadSession<{ id: string }>({ allowedTypes: ["image/*"], maxBytes: MAX_IMAGE_BYTES }), express.raw({ type: "image/*", limit: MAX_IMAGE_BYTES }), async (req, res) => {
  try {
    const clerkUserId = (req as any).clerkUserId as string;
    const contentType = String(req.headers["content-type"] ?? "").split(";")[0].toLowerCase();
    const bytes = req.body as Buffer;

    if (!contentType || !ACCEPTED_IMAGE_MIMES.has(contentType)) {
      res.status(400).json({
        error: `Invalid content type. Accepted: ${[...ACCEPTED_IMAGE_MIMES].join(", ")}`,
      });
      return;
    }
    if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) {
      res.status(400).json({ error: `Image too large. Maximum ${MAX_IMAGE_BYTES / 1024 / 1024} MB.` });
      return;
    }
    if (!isValidImageBytes(bytes, contentType)) {
      res.status(400).json({ error: "Uploaded file content does not match its image type." });
      return;
    }

    const auth = await loadAuthorizedOrder(req.params.id, clerkUserId);
    if (auth.status === 404) { res.status(404).json({ error: "Order not found" }); return; }
    if (auth.status === 403) { res.status(403).json({ error: "Forbidden" }); return; }

    const stored = await normalizeUploadedImage(bytes, contentType);
    const objectPath = await objectStorage.createObjectEntityFromBuffer(stored.buffer, stored.contentType);
    try {
      try {
        await objectStorage.trySetObjectEntityAclPolicy(objectPath, { owner: clerkUserId, visibility: "private" });
      } catch (error) {
        await objectStorage.deleteObjectEntity(objectPath).catch(() => undefined);
        throw error;
      }
      let updated: { imageUrls: unknown; revision: number } | undefined;
      try {
        [updated] = await db.update(sampleOrders)
          .set({
            // Append inside PostgreSQL rather than reading/replacing JSON in the
            // request. Parallel uploads therefore preserve every object path.
            imageUrls: sql`(COALESCE(${sampleOrders.imageUrls}::jsonb, '[]'::jsonb) || jsonb_build_array(${objectPath}::text))::json`,
            updatedAt: new Date(),
            revision: sql`${sampleOrders.revision} + 1`,
          })
          .where(eq(sampleOrders.id, req.params.id))
          .returning({ imageUrls: sampleOrders.imageUrls, revision: sampleOrders.revision });
      } catch (error) {
        await objectStorage.deleteObjectEntity(objectPath).catch(() => undefined);
        throw error;
      }
      if (!updated) {
        await objectStorage.deleteObjectEntity(objectPath).catch(() => undefined);
        res.status(409).json({
          error: "Order changed while the image was uploading; refresh and retry.",
          code: "STALE_WRITE",
        });
        return;
      }
      const imageUrls = await Promise.all((updated.imageUrls as string[]).map(p => objectStorage.getObjectEntityDownloadURL(p)));
      res.status(201).json({ imageUrls, revision: updated.revision });
    } catch (err) {
      throw err;
    }
  } catch (err) {
    req.log.error({ err, orderId: req.params.id }, "Sample order image upload failed");
    res.status(500).json({ error: "The photo couldn't be uploaded. Try again." });
  }
});

// ── POST /api/sample-orders/:id/images ───────────────────────────────────────
// Records an uploaded object path against the order and binds the object's ACL
// owner to the uploading user. Returns fresh signed display URLs.

router.post("/:id/images", async (_req, res) => {
  res.status(410).json({ error: "Direct image attachment is no longer supported. Upload the image through the authenticated upload endpoint." });
});

// ── GET /api/sample-orders/:id/images ─────────────────────────────────────────
// Lists the order's images as short-lived signed GET URLs so React Native
// <Image> can load them directly without an Authorization header.

router.get("/:id/images", async (req, res) => {
  try {
    const clerkUserId = (req as any).clerkUserId as string;

    const auth = await loadAuthorizedOrder(req.params.id, clerkUserId);
    if (auth.status === 404) { res.status(404).json({ error: "Order not found" }); return; }
    if (auth.status === 403) { res.status(403).json({ error: "Forbidden" }); return; }

    const stored: string[] = Array.isArray(auth.order!.imageUrls)
      ? (auth.order!.imageUrls as string[]) : [];
    const displayUrls = await Promise.all(
      stored.map(p => objectStorage.getObjectEntityDownloadURL(p).catch(() => null)),
    );
    res.json({ imageUrls: displayUrls.filter((u): u is string => !!u) });
  } catch (err) {
    req.log.error({ err, orderId: req.params.id }, "Failed to list sample order images");
    res.status(500).json({ error: "Failed to list images" });
  }
});

export default router;

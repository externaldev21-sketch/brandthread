import { publicErrorMessage } from "../lib/apiError";
import express, { Router } from "express";
import { sellerNameSql } from "../lib/sellerName";
import { formatMoney } from "../lib/formatMoney";
import { db, returns, orders, orderItems, users } from "@workspace/db";
import { eq, and, inArray, sql } from "drizzle-orm";
import { z } from "@workspace/api-zod";
import { requireAuth } from "../middlewares/requireAuth";
import { bodyObject, cents, idParams, validateInput } from "../lib/commerceValidation";
import {
  orderGrossCents, refundMethodForResolution, refundOrderAsChosen, RefundError, threadCashRefundsEnabled,
} from "../lib/money/refunds";
import crypto from "crypto";
import { reversePurchasePointsOnce } from "./loyalty";
import { sendReturnStatusEmail } from "../lib/brandthreadEmail";
import { loadStoreBrandingForOrderSafe } from "../lib/orderReceipt";
import { isChannelEnabledForUser } from "../lib/notificationChannels";
import { logger } from "../lib/logger";
import { publishNotification } from "./notifications-feed";
import { ObjectStorageService } from "../lib/objectStorage";
import { notifySellerReturnRequested } from "../lib/orderNotifications";
import { normalizeUploadedImage } from "../lib/productImageResize";
import { finishListPage, parseListPage } from "../lib/pagination";
import { acceptUploadSession } from "../lib/uploadSessions";
import { isUuid } from "../lib/uuid";
import { assertReturnDeliveryWindow, sellerReturnWindowDays } from "../lib/returnEligibility";

const router = Router();
const objectStorage = new ObjectStorageService();
router.use(requireAuth);

// ── Request schemas ──────────────────────────────────────────────────────────
// Type/size guards; the handlers keep their ownership, status and evidence
// checks. Buyers select line ids and quantities; prices come from the order.
const returnIdParams = idParams("id");
const createReturnBody = bodyObject({
  orderId: z.string().max(160).optional(),
  reason: z.string().max(500).optional(),
  notes: z.string().max(5_000).nullish(),
  resolutionRequested: z.string().max(40).nullish(),
  evidenceUrls: z.array(z.string().max(2_048)).max(20).optional(),
  requestedItems: z.array(z.object({
    lineItemId: z.string().min(1).max(160),
    quantity: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  }).passthrough()).min(1).max(200).optional(),
});
const returnStatusBody = bodyObject({
  status: z.string().max(20).optional(),
  sellerResponse: z.string().max(5_000).nullish(),
  // Upper-bounded again by the refund service against what was actually paid.
  refundAmountCents: cents.optional(),
  refundOnScan: z.boolean().optional(),
});

// ─── Evidence photos (item 108) ───────────────────────────────────────────────
// Buyers upload return photos first (POST /evidence), then send the returned
// private object paths as evidenceUrls. Paths live under the buyer's own
// prefix, so a request can only attach photos that buyer uploaded; readers
// (the buyer and the order's seller, already authorised by each route) get
// short-lived signed URLs, never the raw private path.
const EVIDENCE_MIMES = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp"]);
const MAX_EVIDENCE_BYTES = 20 * 1024 * 1024;
const MAX_EVIDENCE_PHOTOS = 5;

export function evidencePrefix(buyerId: string): string {
  return `/objects/returns/${buyerId.replace(/[^A-Za-z0-9_-]/g, "_")}/`;
}

function hasImageSignature(bytes: Buffer, contentType: string): boolean {
  if (contentType === "image/jpeg" || contentType === "image/jpg") {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (contentType === "image/png") {
    return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  }
  return bytes.length >= 12 && bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP";
}

async function signEvidence<T extends { evidenceUrls: unknown }>(row: T): Promise<T> {
  const paths = Array.isArray(row.evidenceUrls) ? (row.evidenceUrls as unknown[]).filter((v): v is string => typeof v === "string") : [];
  const urls = await Promise.all(paths.map((path) =>
    path.startsWith("/objects/") ? objectStorage.getObjectEntityDownloadURL(path).catch(() => null) : Promise.resolve(path),
  ));
  return { ...row, evidenceUrls: urls.filter((url): url is string => !!url) };
}

router.post(
  "/evidence",
  acceptUploadSession({ allowedTypes: ["image/*"], maxBytes: MAX_EVIDENCE_BYTES }),
  express.raw({ type: "image/*", limit: MAX_EVIDENCE_BYTES }),
  async (req, res): Promise<void> => {
    const buyerId = (req as any).clerkUserId as string;
    const contentType = String(req.headers["content-type"] ?? "").split(";")[0].toLowerCase();
    const bytes = req.body as Buffer;
    if (!EVIDENCE_MIMES.has(contentType)) {
      res.status(400).json({ error: "Use a JPEG, PNG, or WebP photo." });
      return;
    }
    if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > MAX_EVIDENCE_BYTES) {
      res.status(400).json({ error: "Photos must be no larger than 20 MB." });
      return;
    }
    if (!hasImageSignature(bytes, contentType)) {
      res.status(400).json({ error: "The uploaded file does not match its declared image type." });
      return;
    }
    let objectPath: string | null = null;
    try {
      const stored = await normalizeUploadedImage(bytes, contentType);
      objectPath = await objectStorage.createObjectEntityFromBuffer(stored.buffer, stored.contentType, `${evidencePrefix(buyerId)}${crypto.randomUUID()}`);
      await objectStorage.trySetObjectEntityAclPolicy(objectPath, { owner: buyerId, visibility: "private" });
      res.status(201).json({ objectPath });
    } catch (err) {
      if (objectPath) await objectStorage.deleteObjectEntity(objectPath).catch(() => {});
      req.log.error({ err }, "Could not upload return evidence photo");
      res.status(500).json({ error: "The photo could not be uploaded" });
    }
  },
);

const RETURN_STATUS_COPY: Record<"pending" | "approved" | "denied" | "refunded", { type: string; title: string; body: (orderNumber: string, refundAmountCents?: number | null) => string }> = {
  pending: {
    type: "return_requested",
    title: "Return request received",
    body: (orderNumber) => `We received your return request for order #${orderNumber}.`,
  },
  approved: {
    type: "return_approved",
    title: "Return approved",
    body: (orderNumber) => `Your return for order #${orderNumber} was approved.`,
  },
  denied: {
    type: "return_denied",
    title: "Return update",
    body: (orderNumber) => `Your return for order #${orderNumber} was declined.`,
  },
  refunded: {
    type: "return_refunded",
    title: "Refund issued",
    body: (orderNumber, refundAmountCents) =>
      refundAmountCents
        ? `A refund of ${formatMoney(refundAmountCents)} was issued for order #${orderNumber}.`
        : `A refund was issued for order #${orderNumber}.`,
  },
};

async function notifyReturnStatus(returnId: string, status: "pending" | "approved" | "denied" | "refunded", refundAmountCents?: number | null, sellerResponse?: string | null): Promise<void> {
  const [row] = await db
    .select({
      buyerId: returns.buyerId,
      buyerEmail: users.email,
      orderId: returns.orderId,
      orderNumber: orders.orderNumber,
      refundOnScan: returns.refundOnScan,
      refundMethod: sql<string | null>`(SELECT r.method FROM order_refunds r WHERE r.idempotency_key = 'return/' || ${returns.id} AND r.state = 'succeeded' LIMIT 1)`,
    })
    .from(returns)
    .innerJoin(orders, eq(orders.id, returns.orderId))
    .innerJoin(users, eq(users.clerkId, returns.buyerId))
    .where(eq(returns.id, returnId))
    .limit(1);

  if (!row) {
    return;
  }

  const copy = RETURN_STATUS_COPY[status];
  await publishNotification({
    userId: row.buyerId,
    category: "returns",
    type: copy.type,
    title: copy.title,
    body: status === "approved" && row.refundOnScan
      ? "Send it back with the prepaid label in the app. You'll be refunded when it reaches the seller."
      : copy.body(row.orderNumber, refundAmountCents),
    targetId: returnId,
    targetType: "return",
    cta: "View return",
  }).catch((err) => {
    logger.warn({ err, returnId, status }, "Return status push notification failed");
  });

  // Settings → Notifications → Email (Returns).
  if (!row.buyerEmail || !(await isChannelEnabledForUser(row.buyerId, "return", "email"))) return;

  const sent = await sendReturnStatusEmail({
    to: row.buyerEmail,
    orderNumber: row.orderNumber,
    status,
    refundAmountCents,
    refundMethod: row.refundMethod === "original" || row.refundMethod === "thread_cash" || row.refundMethod === "store_credit" ? row.refundMethod : null,
    sellerResponse,
    prepaidLabel: row.refundOnScan,
    store: await loadStoreBrandingForOrderSafe(row.orderId),
    idempotencyKey: `return-status/${returnId}/${status}`,
  });
  if (!sent) {
    logger.warn({ returnId, status }, "Return status email delivery failed");
  }
}

// ─── BUYER ENDPOINTS ──────────────────────────────────────────────────────────

const RESOLUTIONS = new Set(["refund", "exchange", "store_credit", "replacement", "thread_cash"]);

// GET /refund-options — how the buyer can take a refund (items 113/114):
// back to the original payment, as Thread Cash (only while Thread Cash can be
// spent at checkout), or as store credit for this seller.
router.get("/refund-options", async (_req, res) => {
  const threadCash = await threadCashRefundsEnabled();
  res.json({ methods: ["original", ...(threadCash ? ["thread_cash"] : []), "store_credit"] });
});

// POST / — buyer creates a return request
router.post("/", validateInput({ body: createReturnBody }), async (req, res) => {
  try {
    const clerkUserId = (req as any).clerkUserId as string;
    const { orderId, reason, notes, resolutionRequested, evidenceUrls, requestedItems } = req.body as {
      orderId?: string;
      reason?: string;
      notes?: string;
      resolutionRequested?: "refund" | "exchange" | "store_credit" | "replacement" | "thread_cash";
      evidenceUrls?: unknown;
      requestedItems?: unknown;
    };
    if (resolutionRequested !== undefined && !RESOLUTIONS.has(resolutionRequested)) {
      return res.status(400).json({ error: "resolutionRequested is not a valid option" });
    }
    if (resolutionRequested === "thread_cash" && !(await threadCashRefundsEnabled())) {
      return res.status(400).json({ error: "Refunds to Thread Cash aren't available right now", code: "THREAD_CASH_REFUNDS_OFF" });
    }

    // 1. Validate required fields
    if (!orderId || !reason) {
      return res.status(400).json({ error: "orderId and reason are required" });
    }
    if (evidenceUrls !== undefined && (!Array.isArray(evidenceUrls) || evidenceUrls.some((url) => typeof url !== "string"))) {
      return res.status(400).json({ error: "evidenceUrls must be an array of strings" });
    }
    // Only photos this buyer uploaded through POST /evidence can be attached.
    const evidence = (evidenceUrls as string[] | undefined) ?? [];
    // `..` would climb out of the buyer's own prefix after the check.
    if (evidence.length > MAX_EVIDENCE_PHOTOS
      || evidence.some((url) => !url.startsWith(evidencePrefix(clerkUserId)) || url.includes(".."))) {
      return res.status(400).json({ error: "Attach up to 5 photos uploaded with this return request" });
    }
    if (requestedItems !== undefined && !Array.isArray(requestedItems)) {
      return res.status(400).json({ error: "requestedItems must be an array" });
    }

    // 2. Look up the order (orders.id is a uuid: anything else can't match)
    if (!isUuid(orderId)) {
      return res.status(404).json({ error: "Order not found" });
    }
    const [order] = await db
      .select({
        id: orders.id,
        buyerId: orders.buyerId,
        ownerId: orders.ownerId,
        status: orders.status,
        orderNumber: orders.orderNumber,
        totalCents: orders.totalCents,
        stripePaymentIntentId: orders.stripePaymentIntentId,
      })
      .from(orders)
      .where(eq(orders.id, orderId));

    if (!order) {
      return res.status(404).json({ error: "Order not found" });
    }

    // 3. Verify the buyer owns this order
    if (order.buyerId !== clerkUserId) {
      return res.status(403).json({ error: "You are not the buyer of this order" });
    }

    // Lock before checking eligibility and remaining quantities so concurrent
    // requests cannot both reserve the same order's items.
    const id = crypto.randomUUID();
    const created = await db.transaction(async (tx) => {
      const [locked] = await tx.select().from(orders).where(eq(orders.id, orderId)).for("update");
      if (!locked || locked.buyerId !== clerkUserId) {
        throw Object.assign(new Error("Order not found"), { status: 404 });
      }
      const [seller] = await tx.select({ returnPolicy: users.returnPolicy })
        .from(users).where(eq(users.clerkId, order.ownerId)).limit(1);
      // Missing parcels use the existing refund-request flow before delivery.
      if (!(typeof reason === "string" && /not[ _]received|never arrived/i.test(reason)
        && !locked.deliveredAt && ["shipped", "fulfilled"].includes(locked.status))) {
        assertReturnDeliveryWindow(locked, sellerReturnWindowDays(seller?.returnPolicy));
      }
      const previous = await tx
        .select({ status: returns.status, requestedItems: returns.requestedItems })
        .from(returns)
        .where(eq(returns.orderId, orderId));
      if (previous.some((ret) => ret.status === "pending" || ret.status === "approved")) return null;
      const lines = await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId));
      const requested = requestedItems as Array<{ lineItemId: string; quantity?: number }> | undefined;
      if (requested && (new Set(requested.map((item) => item.lineItemId)).size !== requested.length
        || requested.some((item) => !lines.some((line) => line.id === item.lineItemId)))) {
        throw Object.assign(new Error("Choose valid order items once each for this return."), { status: 400, code: "INVALID_RETURN_ITEMS" });
      }
      const items = lines.flatMap((line) => {
        const choice = requested?.find((item) => item.lineItemId === line.id);
        if (requested && !choice) return [];
        const alreadyReturned = previous.filter((ret) => ret.status === "refunded").reduce((sum, ret) => {
          // Legacy returns without item selection represented the whole order.
          if (!ret.requestedItems.length) return sum + line.quantity;
          return sum + ret.requestedItems.filter((item) => item.lineItemId === line.id)
            .reduce((quantity, item) => quantity + (item.quantity ?? line.quantity), 0);
        }, 0);
        const remaining = Math.max(0, line.quantity - alreadyReturned);
        const quantity = choice?.quantity ?? remaining;
        if (choice && (quantity <= 0 || quantity > remaining)) {
          throw Object.assign(new Error("The requested quantity exceeds the quantity still available to return."), {
            status: 400, code: "RETURN_QUANTITY_EXCEEDED",
          });
        }
        if (quantity === 0) return [];
        return [{
          lineItemId: line.id, productName: line.productName,
          variantTitle: line.variantLabel ?? undefined, quantity, unitPriceCents: line.priceCents,
        }];
      });
      if (!items.length) {
        throw Object.assign(new Error("No items are available for this return."), { status: 400, code: "NO_RETURNABLE_ITEMS" });
      }
      const [row] = await tx
        .insert(returns)
        .values({
          id,
          orderId,
          buyerId: clerkUserId,
          sellerId: order.ownerId,
          reason,
          notes: notes ?? null,
          resolutionRequested: resolutionRequested ?? "refund",
          status: "pending",
          evidenceUrls: evidence,
          requestedItems: items,
        })
        .returning();
      return row;
    });

    if (!created) {
      return res.status(409).json({ error: "A return request already exists for this order" });
    }

    // 7. Tell both sides: the buyer's confirmation, and the seller's
    //    "return requested" row (so a request never sits unseen).
    void notifyReturnStatus(created.id, "pending").catch((err) => {
      req.log.error({ err, returnId: created.id }, "Return request email delivery failed");
    });
    void notifySellerReturnRequested({
      sellerId: order.ownerId,
      buyerId: clerkUserId,
      returnId: created.id,
      orderNumber: order.orderNumber,
      orderId: order.id,
    });
    return res.status(201).json(await signEvidence(created));
  } catch (err: any) {
    const status = err.status ?? 500;
    req.log.error({ err }, "Return request failed");
    return res.status(status).json({ error: status >= 500 ? "Something went wrong. Try again." : err.message, code: status < 500 ? err.code : undefined });
  }
});

// GET /buyer — list all return requests for the authenticated buyer
router.get("/buyer", async (req, res) => {
  try {
    const clerkUserId = (req as any).clerkUserId as string;
    // Opt-in ?limit=&offset=; no params = same bare array, capped generously.
    const page = parseListPage(req.query, { defaultLimit: 500, maxLimit: 500 });

    const fetched = await db
      .select({
        id: returns.id,
        orderId: returns.orderId,
        buyerId: returns.buyerId,
        sellerId: returns.sellerId,
        reason: returns.reason,
        notes: returns.notes,
        resolutionRequested: returns.resolutionRequested,
        status: returns.status,
        stripeRefundId: returns.stripeRefundId,
        refundAmountCents: returns.refundAmountCents,
        sellerResponse: returns.sellerResponse,
        evidenceUrls: returns.evidenceUrls,
        requestedItems: returns.requestedItems,
        returnLabelUrl: returns.returnLabelUrl,
        returnCarrier: returns.returnCarrier,
        returnTrackingNumber: returns.returnTrackingNumber,
        returnTrackingStatus: returns.returnTrackingStatus,
        refundOnScan: returns.refundOnScan,
        createdAt: returns.createdAt,
        updatedAt: returns.updatedAt,
        orderNumber: orders.orderNumber,
        totalCents: orders.totalCents,
        sellerName: sellerNameSql,
      })
      .from(returns)
      .innerJoin(orders, eq(orders.id, returns.orderId))
      .leftJoin(users, eq(users.clerkId, returns.sellerId))
      .where(eq(returns.buyerId, clerkUserId))
      .orderBy(sql`${returns.createdAt} DESC`, sql`${returns.id} DESC`)
      .limit(page.limit + 1)
      .offset(page.offset);
    const rows = finishListPage(res, page, fetched);

    return res.json(await Promise.all(rows.map(signEvidence)));
  } catch (err: any) {
    const status = err.status ?? 500;
    req.log.error({ err }, "Return request failed");
    return res.status(status).json({ error: status >= 500 ? "Something went wrong. Try again." : err.message });
  }
});

// ─── SELLER ENDPOINTS ─────────────────────────────────────────────────────────

// GET / — list all return requests for orders owned by the authenticated seller
router.get("/", async (req, res) => {
  try {
    const clerkUserId = (req as any).clerkUserId as string;
    // Opt-in ?limit=&offset=; no params = same bare array, capped generously.
    const page = parseListPage(req.query, { defaultLimit: 500, maxLimit: 500 });

    const fetched = await db
      .select({
        id: returns.id,
        orderId: returns.orderId,
        buyerId: returns.buyerId,
        sellerId: returns.sellerId,
        reason: returns.reason,
        notes: returns.notes,
        resolutionRequested: returns.resolutionRequested,
        status: returns.status,
        stripeRefundId: returns.stripeRefundId,
        refundAmountCents: returns.refundAmountCents,
        sellerResponse: returns.sellerResponse,
        evidenceUrls: returns.evidenceUrls,
        requestedItems: returns.requestedItems,
        returnLabelUrl: returns.returnLabelUrl,
        returnCarrier: returns.returnCarrier,
        returnTrackingNumber: returns.returnTrackingNumber,
        returnTrackingStatus: returns.returnTrackingStatus,
        refundOnScan: returns.refundOnScan,
        createdAt: returns.createdAt,
        updatedAt: returns.updatedAt,
        orderNumber: orders.orderNumber,
        totalCents: orders.totalCents,
        buyerName: sql<string>`COALESCE(${users.displayName}, ${users.name}, 'Buyer')`,
      })
      .from(returns)
      .innerJoin(orders, eq(orders.id, returns.orderId))
      .leftJoin(users, eq(users.clerkId, returns.buyerId))
      .where(eq(returns.sellerId, clerkUserId))
      .orderBy(sql`${returns.createdAt} DESC`, sql`${returns.id} DESC`)
      .limit(page.limit + 1)
      .offset(page.offset);
    const rows = finishListPage(res, page, fetched);

    return res.json(await Promise.all(rows.map(signEvidence)));
  } catch (err: any) {
    const status = err.status ?? 500;
    req.log.error({ err }, "Return request failed");
    return res.status(status).json({ error: status >= 500 ? "Something went wrong. Try again." : err.message });
  }
});

// GET /:id — get a specific return request (seller or buyer)
router.get("/:id", async (req, res) => {
  try {
    const clerkUserId = (req as any).clerkUserId as string;
    const { id } = req.params;

    const [row] = await db
      .select({
        id: returns.id,
        orderId: returns.orderId,
        buyerId: returns.buyerId,
        sellerId: returns.sellerId,
        reason: returns.reason,
        notes: returns.notes,
        resolutionRequested: returns.resolutionRequested,
        status: returns.status,
        stripeRefundId: returns.stripeRefundId,
        refundAmountCents: returns.refundAmountCents,
        sellerResponse: returns.sellerResponse,
        evidenceUrls: returns.evidenceUrls,
        requestedItems: returns.requestedItems,
        returnLabelUrl: returns.returnLabelUrl,
        returnCarrier: returns.returnCarrier,
        returnTrackingNumber: returns.returnTrackingNumber,
        returnTrackingStatus: returns.returnTrackingStatus,
        refundOnScan: returns.refundOnScan,
        createdAt: returns.createdAt,
        updatedAt: returns.updatedAt,
        orderNumber: orders.orderNumber,
        totalCents: orders.totalCents,
        sellerName: sql<string>`(SELECT ${sellerNameSql} FROM ${users} WHERE ${users.clerkId} = ${returns.sellerId} LIMIT 1)`,
        buyerName: sql<string>`(SELECT COALESCE(u.display_name, u.name, 'Buyer') FROM users u WHERE u.clerk_id = ${returns.buyerId} LIMIT 1)`,
        // How the refund was actually paid (card / Thread Cash / store credit), once it was.
        refundMethod: sql<string | null>`(SELECT r.method FROM order_refunds r WHERE r.idempotency_key = 'return/' || ${returns.id} AND r.state = 'succeeded' LIMIT 1)`,
      })
      .from(returns)
      .innerJoin(orders, eq(orders.id, returns.orderId))
      .where(eq(returns.id, id));

    if (!row) {
      return res.status(404).json({ error: "Return not found" });
    }

    // Verify the requester is either the seller or the buyer
    if (row.sellerId !== clerkUserId && row.buyerId !== clerkUserId) {
      return res.status(403).json({ error: "Access denied" });
    }

    return res.json(await signEvidence(row));
  } catch (err: any) {
    const status = err.status ?? 500;
    req.log.error({ err }, "Return request failed");
    return res.status(status).json({ error: status >= 500 ? "Something went wrong. Try again." : err.message });
  }
});

// PATCH /:id/status — seller approves or denies a return
router.patch("/:id/status", validateInput({ params: returnIdParams, body: returnStatusBody }), async (req, res) => {
  try {
    const clerkUserId = (req as any).clerkUserId as string;
    const { id } = req.params;
    const {
      status: newStatus,
      sellerResponse,
      refundAmountCents: bodyRefundAmount,
      refundOnScan,
    } = req.body as {
      status?: "approved" | "denied";
      sellerResponse?: string;
      refundAmountCents?: number;
      /** Approve now, refund when the carrier delivers the prepaid return to the seller. */
      refundOnScan?: boolean;
    };

    if (!newStatus || !["approved", "denied"].includes(newStatus)) {
      return res.status(400).json({ error: "status must be 'approved' or 'denied'" });
    }

    // 1. Look up the return and verify seller ownership
    const [returnRow] = await db
      .select()
      .from(returns)
      .where(eq(returns.id, id));

    if (!returnRow) {
      return res.status(404).json({ error: "Return not found" });
    }

    if (returnRow.sellerId !== clerkUserId) {
      return res.status(403).json({ error: "Only the seller can update this return" });
    }

    if (newStatus === "approved") {
      if (bodyRefundAmount !== undefined && (!Number.isSafeInteger(bodyRefundAmount) || bodyRefundAmount <= 0)) {
        return res.status(400).json({ error: "refundAmountCents must be a positive whole number of cents" });
      }
      // A return is refunded once. Approving again only retries a refund
      // that could not be confirmed (same idempotency key → same refund).
      if (returnRow.status === "refunded") return res.json(await signEvidence(returnRow));
      if (returnRow.status !== "pending" && returnRow.status !== "approved") {
        return res.status(409).json({ error: `This return is already ${returnRow.status}` });
      }

      if (refundOnScan === true) {
        if (!returnRow.returnLabelId || !returnRow.returnLabelUrl?.trim() || !returnRow.returnTrackingNumber?.trim()) {
          return res.status(400).json({
            error: "Refund on scan requires a prepaid return label and tracking number. Choose refund now instead.",
            code: "RETURN_LABEL_REQUIRED",
          });
        }
        // Approved, refund held until the buyer's parcel is scanned by the carrier
        // (see lib/returnLabels.ts). The refund itself is unchanged.
        const [approved] = await db.update(returns).set({
          status: "approved",
          sellerResponse: sellerResponse ?? null,
          refundAmountCents: bodyRefundAmount ?? null,
          refundOnScan: true,
          updatedAt: new Date(),
        }).where(and(eq(returns.id, id), inArray(returns.status, ["pending", "approved"]))).returning();
        if (approved && returnRow.status === "pending") {
          void notifyReturnStatus(id, "approved", null, approved.sellerResponse).catch((err) => {
            req.log.error({ err, returnId: id }, "Return status email delivery failed");
          });
        }
        return res.json(await signEvidence(approved ?? returnRow));
      }

      try {
        // The refund service caps the amount at what is still refundable,
        // pulls the seller's share back, returns the proportional 5% fee and
        // posts the ledger — exactly once for this return. It pays out the
        // way the buyer asked: card, Thread Cash or store credit.
        await refundOrderAsChosen({
          method: refundMethodForResolution(returnRow.resolutionRequested),
          orderId: returnRow.orderId,
          amountCents: bodyRefundAmount,
          reason: "return_approved",
          initiatedBy: clerkUserId,
          idempotencyKey: `return/${id}`,
          precondition: (order) => {
            if (order.owner_id !== clerkUserId) {
              throw new RefundError("Only the seller can refund this order", 403, "FORBIDDEN");
            }
          },
          onSucceeded: async (tx, { order, amountCents, refundId }) => {
            await tx.update(returns).set({
              status: "refunded",
              refundAmountCents: amountCents,
              sellerResponse: sellerResponse ?? null,
              updatedAt: new Date(),
            }).where(eq(returns.id, id));
            // A partial return leaves the order as it was; a full refund of
            // a shipped order closes it.
            if (order.refunded_cents + amountCents >= orderGrossCents(order)) {
              await tx.update(orders).set({ status: "refunded", updatedAt: new Date() })
                .where(and(eq(orders.id, order.id), inArray(orders.status, ["shipped", "delivered", "pending", "processing", "fulfilled"])));
            }
            if (order.buyer_id) {
              await reversePurchasePointsOnce({
                buyerId: order.buyer_id,
                orderId: order.id,
                referenceId: `${order.id}:return:${id}`,
                requestedPoints: Math.floor(amountCents / 100),
                note: `Purchase reward reversed after refund for order ${order.id} (refund ${refundId})`,
              }, tx);
            }
          },
        }).then(async (result) => {
          if (result.stripeRefundId) {
            await db.update(returns).set({ stripeRefundId: result.stripeRefundId }).where(eq(returns.id, id));
          }
        });

        const [updated] = await db.select().from(returns).where(eq(returns.id, id)).limit(1);
        void notifyReturnStatus(
          id,
          "refunded",
          updated.refundAmountCents,
          updated.sellerResponse,
        ).catch((err) => {
          req.log.error({ err, returnId: id }, "Return status email delivery failed");
        });
        return res.json(await signEvidence(updated));
      } catch (refundErr: any) {
        if (refundErr instanceof RefundError && refundErr.status < 500) {
          return res.status(refundErr.status).json({ error: publicErrorMessage(refundErr.status, refundErr), code: refundErr.code });
        }
        req.log.error({ err: refundErr, returnId: id }, "Return refund could not be completed");
        // Approved but not yet refunded; approving again retries safely.
        const [updated] = await db
          .update(returns)
          .set({
            status: "approved",
            sellerResponse: sellerResponse ?? null,
            updatedAt: new Date(),
          })
          .where(and(eq(returns.id, id), inArray(returns.status, ["pending", "approved"])))
          .returning();

        if (updated && returnRow.status === "pending") {
          void notifyReturnStatus(id, "approved", null, updated.sellerResponse).catch((err) => {
            req.log.error({ err, returnId: id }, "Return status email delivery failed");
          });
        }
        return res.json(await signEvidence(updated ?? returnRow));
      }
    } else {
      // status === 'denied'
      // a. Update: status = 'denied', seller_response, updated_at = now()
      const [updated] = await db
        .update(returns)
        .set({
          status: "denied",
          sellerResponse: sellerResponse ?? null,
          updatedAt: new Date(),
        })
        // A refunded return cannot be "un-refunded" by denying it.
        .where(and(eq(returns.id, id), inArray(returns.status, ["pending", "approved"])))
        .returning();
      if (!updated) {
        return res.status(409).json({ error: `This return is already ${returnRow.status}` });
      }

      void notifyReturnStatus(id, "denied", null, updated.sellerResponse).catch((err) => {
        req.log.error({ err, returnId: id }, "Return status email delivery failed");
      });
      return res.json(await signEvidence(updated));
    }
  } catch (err: any) {
    const status = err.status ?? 500;
    req.log.error({ err }, "Return request failed");
    return res.status(status).json({ error: status >= 500 ? "Something went wrong. Try again." : err.message });
  }
});

export default router;

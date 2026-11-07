import { Router, type RequestHandler } from "express";
import { db, discountCodes, discountCodeUses, liveStreams, products, shopifyImportCollections, users } from "@workspace/db";
import { broadcastToRoom } from "../ws/liveHub";
import { eq, and, inArray, desc } from "drizzle-orm";
import { finishListPage, parseListPage } from "../lib/pagination";
import { requireAuth } from "../middlewares/requireAuth";
import { z } from "@workspace/api-zod";
import { bodyObject, cents, dateLike, idParams, validateInput } from "../lib/commerceValidation";
import { requirePermission } from "../middlewares/requireRole";
import { validateDiscountCode, DiscountValidationError } from "../lib/discounts";
import { parseInstant, parseTimeZone } from "../lib/scheduleWindow";
import crypto from "crypto";
import { flashDealExpiry } from "../lib/liveShopping";

const router = Router();
router.use(requireAuth);

const VALID_TYPES = ["percentage", "fixed", "free_shipping", "free_item"] as const;
const VALID_APPLIES_TO = ["entire_store", "specific_products", "collections"] as const;

/** Validate the complete, effective targeting state for both create and edit. */
async function validateTargeting(sellerId: string, v: {
  appliesTo: string; productIds: string[]; collectionIds: string[];
}, query: Pick<typeof db, "select"> = db): Promise<string | null> {
  if (v.appliesTo === "specific_products" && v.productIds.length === 0) {
    return "Select at least one product for a specific-products discount code";
  }
  if (v.appliesTo === "collections" && v.collectionIds.length === 0) {
    return "Select at least one collection for a collections discount code";
  }
  if (v.productIds.length > 0) {
    const ids = [...new Set(v.productIds)];
    const owned = await query.select({ id: products.id }).from(products)
      .where(and(eq(products.ownerId, sellerId), inArray(products.id, ids)));
    if (owned.length !== ids.length) return "One or more productIds don't belong to this store";
  }
  if (v.collectionIds.length > 0) {
    const ids = [...new Set(v.collectionIds)];
    const owned = await query.select({ id: shopifyImportCollections.id }).from(shopifyImportCollections)
      .where(and(eq(shopifyImportCollections.ownerId, sellerId), inArray(shopifyImportCollections.id, ids)));
    if (owned.length !== ids.length) return "One or more collectionIds don't belong to this store";
  }
  return null;
}

/** Validates the newer optional rules shared by create + update; returns an error message or null. */
function validateExtensions(v: {
  maxUsesPerCustomer?: unknown; minQuantity?: unknown; maxUses?: unknown;
}): string | null {
  if (v.maxUses != null && (!Number.isInteger(v.maxUses) || (v.maxUses as number) < 1)) {
    return "maxUses must be a whole number of at least 1";
  }
  if (v.maxUsesPerCustomer != null && (!Number.isInteger(v.maxUsesPerCustomer) || (v.maxUsesPerCustomer as number) < 1)) {
    return "maxUsesPerCustomer must be a whole number of at least 1";
  }
  if (v.minQuantity != null && (!Number.isInteger(v.minQuantity) || (v.minQuantity as number) < 0)) {
    return "minQuantity must be a whole number of 0 or more";
  }
  return null;
}

type ScheduleValues = { startsAt?: Date | null; expiresAt?: Date | null; scheduleTimeZone?: string | null };

/**
 * Active dates + the seller's time zone, for create (existing = null) and
 * update. Returns the column values to write, or an error message.
 */
function scheduleUpdates(
  body: { startsAt?: unknown; expiresAt?: unknown; scheduleTimeZone?: unknown },
  existing: { startsAt: Date | null; expiresAt: Date | null } | null,
): { error: string } | { values: ScheduleValues } {
  const startsAt = parseInstant(body.startsAt);
  const expiresAt = parseInstant(body.expiresAt);
  const zone = parseTimeZone(body.scheduleTimeZone);
  if (startsAt === "invalid" || expiresAt === "invalid") return { error: "startsAt / expiresAt must be valid dates" };
  if (zone === "invalid") return { error: "scheduleTimeZone must be an IANA time zone, e.g. America/New_York" };
  const effStart = startsAt === undefined ? existing?.startsAt ?? null : startsAt;
  const effEnd = expiresAt === undefined ? existing?.expiresAt ?? null : expiresAt;
  if (effStart && effEnd && effEnd.getTime() <= effStart.getTime()) return { error: "expiresAt must be after startsAt" };
  const values: ScheduleValues = {};
  if (startsAt !== undefined) values.startsAt = startsAt;
  if (expiresAt !== undefined) values.expiresAt = expiresAt;
  if (zone !== undefined) values.scheduleTimeZone = zone;
  return { values };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ── Request schemas ──────────────────────────────────────────────────────────
// Type/size guards; the handlers keep the type-specific value rules, the
// product/collection/live-stream ownership checks and their messages.
const discountIdParams = idParams("id");
const discountFields = {
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{3,32}$/, "Use 3–32 letters, numbers, dashes or underscores.").nullish(),
  type: z.string().max(40).optional(),
  // Percent (1–100) or a fixed amount; never negative.
  value: z.number().finite().min(0).max(100_000_000).nullish(),
  minOrderCents: cents.nullish(),
  appliesTo: z.string().max(40).nullish(),
  productIds: z.array(z.string().max(160)).max(1_000).nullish(),
  collectionIds: z.array(z.string().max(160)).max(1_000).nullish(),
  maxUses: z.number().int().min(0).max(100_000_000).nullish(),
  maxUsesPerCustomer: z.number().finite().max(100_000_000).nullish(),
  minQuantity: z.number().finite().max(100_000).nullish(),
  oneUsePerCustomer: z.boolean().nullish(),
  singleUse: z.boolean().nullish(),
  firstOrderOnly: z.boolean().nullish(),
  startsAt: dateLike.nullish(),
  expiresAt: dateLike.nullish(),
  liveStreamId: z.string().max(160).nullish(),
};
const createDiscountBody = bodyObject(discountFields);
const updateDiscountBody = bodyObject({ ...discountFields, code: z.string().nullish(), active: z.boolean().nullish() });
const validateCode: RequestHandler = (req, res, next) => {
  const result = discountFields.code.safeParse(req.body?.code);
  if (!result.success) {
    res.status(400).json({ error: "Use 3–32 letters, numbers, dashes or underscores." });
    return;
  }
  next();
};

/** What a viewer may see of a live-only code (shared in the live, so the code itself is public to viewers). */
export function toLiveCodePublic(code: typeof discountCodes.$inferSelect) {
  return {
    id: code.id,
    code: code.code,
    type: code.type,
    value: Number(code.value),
    minOrderCents: code.minOrderCents,
    expiresAt: code.expiresAt ? code.expiresAt.toISOString() : null,
  };
}

function randomCode(): string {
  // Unambiguous alphabet (no 0/O/1/I) — easy to read back over the phone.
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < 8; i++) out += alphabet[crypto.randomInt(alphabet.length)];
  return out;
}

/** Live status for the seller's discount list — computed, never stored. */
function statusOf(code: typeof discountCodes.$inferSelect, now = new Date()): string {
  if (!code.active) return "paused";
  if (code.startsAt && code.startsAt.getTime() > now.getTime()) return "scheduled";
  if (code.expiresAt && code.expiresAt.getTime() <= now.getTime()) return "expired";
  if (code.maxUses != null && code.usesCount >= code.maxUses) return "exhausted";
  return "active";
}

/**
 * Validates a discount's active window. `undefined` means "not supplied";
 * `null`/"" means "no bound". Returns an error message for a 400, or null.
 * The window is [startsAt, expiresAt): redemption is refused once
 * expiresAt <= now (see statusOf / lib/discounts), so clients send the end
 * date as the end of the seller's local day to make it inclusive.
 */
export function discountDateWindowError(
  startsAt: string | Date | null | undefined,
  expiresAt: string | Date | null | undefined,
): string | null {
  const toDate = (v: string | Date | null | undefined) => (v ? new Date(v) : null);
  const start = toDate(startsAt);
  const end = toDate(expiresAt);
  if (start && Number.isNaN(start.getTime())) return "startsAt must be a valid date";
  if (end && Number.isNaN(end.getTime())) return "expiresAt must be a valid date";
  if (start && end && end.getTime() <= start.getTime()) return "expiresAt must be after startsAt";
  return null;
}

function decorate(code: typeof discountCodes.$inferSelect) {
  return { ...code, status: statusOf(code) };
}

// ─── Seller Endpoints ─────────────────────────────────────────────────────────

// GET / — list all discount codes for the authenticated seller
router.get("/", async (req, res) => {
  try {
    const sellerId = (req as any).clerkUserId as string;
    // Opt-in ?limit=&offset=; no params = same bare array, capped generously.
    // Newest first, so a cap can only ever hide the oldest codes (the query
    // previously had no ORDER BY at all).
    const page = parseListPage(req.query, { defaultLimit: 500, maxLimit: 500 });
    const fetched = await db
      .select()
      .from(discountCodes)
      .where(eq(discountCodes.sellerId, sellerId))
      .orderBy(desc(discountCodes.createdAt), desc(discountCodes.id))
      .limit(page.limit + 1)
      .offset(page.offset);
    res.json(finishListPage(res, page, fetched).map(decorate));
  } catch (err) {
    req.log.error({ err }, "Failed to list discount codes");
    res.status(500).json({ error: "Something went wrong. Try again." });
  }
});

// GET /collections — the seller's collections, for the "applies to" picker
router.get("/collections", async (req, res) => {
  try {
    const sellerId = (req as any).clerkUserId as string;
    const rows = await db
      .select({ id: shopifyImportCollections.id, title: shopifyImportCollections.title })
      .from(shopifyImportCollections)
      .where(eq(shopifyImportCollections.ownerId, sellerId));
    res.json(rows);
  } catch (err) {
    req.log.error({ err }, "Failed to list collections for discount codes");
    res.status(500).json({ error: "Something went wrong. Try again." });
  }
});

// POST / — create a new discount code
router.post("/", requirePermission("marketing"), validateCode, validateInput({ body: createDiscountBody }), async (req, res) => {
  try {
    const sellerId = (req as any).clerkUserId as string;
    const {
      code,
      type,
      value,
      minOrderCents,
      appliesTo,
      productIds,
      maxUses,
      oneUsePerCustomer,
      singleUse,
      startsAt,
      expiresAt,
      firstOrderOnly,
      collectionIds,
      maxUsesPerCustomer,
      minQuantity,
      liveStreamId,
      scheduleTimeZone,
      durationMinutes,
    } = req.body as {
      scheduleTimeZone?: string | null;
      firstOrderOnly?: boolean;
      collectionIds?: string[];
      maxUsesPerCustomer?: number | null;
      minQuantity?: number;
      code?: string;
      type?: string;
      value?: number;
      minOrderCents?: number;
      appliesTo?: string;
      productIds?: string[];
      maxUses?: number | null;
      oneUsePerCustomer?: boolean;
      singleUse?: boolean;
      startsAt?: string | null;
      expiresAt?: string | null;
      liveStreamId?: string | null;
      /** Live flash deal: the code expires this many minutes from now (lib/liveShopping.ts). */
      durationMinutes?: number | null;
    };

    if (!VALID_TYPES.includes(type as any)) {
      res.status(400).json({ error: `type must be one of: ${VALID_TYPES.join(", ")}` });
      return;
    }
    const dateError = discountDateWindowError(startsAt, expiresAt);
    if (dateError) {
      res.status(400).json({ error: dateError });
      return;
    }
    if (type === "percentage") {
      const pct = Number(value);
      if (!Number.isFinite(pct) || pct < 1 || pct > 100) {
        res.status(400).json({ error: "value must be between 1 and 100 for percentage codes" });
        return;
      }
    }
    if (type === "fixed") {
      const amt = Number(value);
      if (!Number.isFinite(amt) || amt <= 0) {
        res.status(400).json({ error: "value must be greater than 0 for fixed codes" });
        return;
      }
    }
    const scope = appliesTo && VALID_APPLIES_TO.includes(appliesTo as any) ? appliesTo : "entire_store";
    const scopedProductIds = Array.isArray(productIds) ? productIds.filter((id) => typeof id === "string") : [];
    const targetingError = await validateTargeting(sellerId, {
      appliesTo: scope, productIds: scopedProductIds,
      collectionIds: Array.isArray(collectionIds) ? collectionIds : [],
    });
    if (targetingError) {
      res.status(400).json({ error: targetingError });
      return;
    }

    const extError = validateExtensions({
      maxUsesPerCustomer, minQuantity, maxUses: singleUse ? null : maxUses,
    });
    if (extError) {
      res.status(400).json({ error: extError });
      return;
    }
    const schedule = scheduleUpdates({ startsAt, expiresAt, scheduleTimeZone }, null);
    if ("error" in schedule) {
      res.status(400).json({ error: schedule.error });
      return;
    }

    // Live-only code: the stream must be this seller's and currently live.
    // (Seller creates it from the host controls; see routes/live-commerce.ts.)
    let scopedLiveStreamId: string | null = null;
    if (liveStreamId) {
      if (typeof liveStreamId !== "string" || !UUID_RE.test(liveStreamId)) {
        res.status(400).json({ error: "liveStreamId is invalid" });
        return;
      }
      const [stream] = await db
        .select({ id: liveStreams.id, status: liveStreams.status })
        .from(liveStreams)
        .where(and(eq(liveStreams.id, liveStreamId), eq(liveStreams.sellerId, sellerId)))
        .limit(1);
      if (!stream || stream.status !== "live") {
        res.status(400).json({ error: "Live codes can only be created for your own live stream while it is live" });
        return;
      }
      scopedLiveStreamId = stream.id;
    }

    // Live flash deal: the server, never the client clock, sets the expiry.
    let flashExpiresAt: Date | null = null;
    if (durationMinutes != null) {
      if (!scopedLiveStreamId) {
        res.status(400).json({ error: "durationMinutes is only for live codes" });
        return;
      }
      try {
        flashExpiresAt = flashDealExpiry(durationMinutes);
      } catch (e: any) {
        res.status(400).json({ error: e.message });
        return;
      }
    }

    // Auto-generate a code if the seller didn't type one; retry on collision.
    let normalizedCode = code?.trim() ? code.trim().toUpperCase() : "";
    if (!normalizedCode) {
      for (let attempt = 0; attempt < 5; attempt++) {
        const candidate = randomCode();
        const [clash] = await db
          .select({ id: discountCodes.id })
          .from(discountCodes)
          .where(and(eq(discountCodes.sellerId, sellerId), eq(discountCodes.code, candidate)))
          .limit(1);
        if (!clash) { normalizedCode = candidate; break; }
      }
      if (!normalizedCode) {
        res.status(500).json({ error: "Could not generate a unique code, try again" });
        return;
      }
    } else {
      const [clash] = await db
        .select({ id: discountCodes.id })
        .from(discountCodes)
        .where(and(eq(discountCodes.sellerId, sellerId), eq(discountCodes.code, normalizedCode)))
        .limit(1);
      if (clash) {
        res.status(409).json({ error: `${normalizedCode} is already in use` });
        return;
      }
    }

    const effectiveMaxUses = singleUse ? 1 : (maxUses ?? null);
    const id = crypto.randomUUID();

    const [created] = await db
      .insert(discountCodes)
      .values({
        id,
        sellerId,
        code: normalizedCode,
        type: type as string,
        value: String(type === "free_shipping" || type === "free_item" ? 0 : value),
        minOrderCents: minOrderCents ?? 0,
        appliesTo: scope,
        productIds: scopedProductIds,
        maxUses: effectiveMaxUses,
        usesCount: 0,
        oneUsePerCustomer: !!oneUsePerCustomer,
        firstOrderOnly: !!firstOrderOnly,
        collectionIds: scope === "collections" && Array.isArray(collectionIds) ? collectionIds : [],
        maxUsesPerCustomer: maxUsesPerCustomer ?? null,
        minQuantity: minQuantity ?? 0,
        startsAt: schedule.values.startsAt ?? null,
        expiresAt: flashExpiresAt ?? schedule.values.expiresAt ?? null,
        scheduleTimeZone: schedule.values.scheduleTimeZone ?? null,
        active: true,
        liveStreamId: scopedLiveStreamId,
      })
      .returning();

    if (scopedLiveStreamId) {
      broadcastToRoom(scopedLiveStreamId, { type: "liveCode", code: toLiveCodePublic(created) });
    }
    res.status(201).json(decorate(created));
  } catch (err) {
    req.log.error({ err }, "Failed to create discount code");
    res.status(500).json({ error: "Something went wrong. Try again." });
  }
});

// ─── Buyer Endpoint ───────────────────────────────────────────────────────────

function isCartLine(value: unknown): value is { productId: string; priceCents: number; quantity: number } {
  if (!value || typeof value !== "object") return false;
  const line = value as Record<string, unknown>;
  return typeof line.productId === "string" && line.productId.length <= 160 &&
    typeof line.priceCents === "number" && Number.isFinite(line.priceCents) && line.priceCents >= 0 &&
    typeof line.quantity === "number" && Number.isInteger(line.quantity) && line.quantity > 0 && line.quantity <= 10_000;
}

// GET /validate?code=CODE&sellerId=SELLER_ID&subtotalCents=AMOUNT&productIds=a,b,c
router.get("/validate", async (req, res) => {
  try {
    const { code, sellerId, subtotalCents, liveStreamId } = req.query as {
      code?: string;
      sellerId?: string;
      subtotalCents?: string;
      liveStreamId?: string;
    };
    const buyerId = (req as any).clerkUserId as string;

    if (!code || !sellerId || subtotalCents === undefined) {
      res.status(400).json({ error: "code, sellerId, and subtotalCents are required" });
      return;
    }

    const subtotal = Number(subtotalCents);
    if (!Number.isFinite(subtotal) || subtotal < 0) {
      res.status(400).json({ error: "subtotalCents must be a non-negative number" });
      return;
    }

    const itemsParam = typeof req.query.items === "string" ? req.query.items : null;
    let lines: Array<{ productId: string; priceCents: number; quantity: number }> = [];
    if (itemsParam) {
      try {
        const parsed = JSON.parse(itemsParam);
        // Client-supplied JSON: keep only well-formed lines, so a stray null
        // or a non-numeric price can't throw (500) or price the code at NaN.
        if (Array.isArray(parsed)) lines = parsed.slice(0, 500).filter(isCartLine);
      } catch { /* fall through to synthetic single-line cart below */ }
    }
    if (lines.length === 0) {
      // No line-item breakdown supplied (e.g. a bare code-preview call) —
      // synthesize one line so entire_store codes still validate against subtotal.
      lines = [{ productId: "*", priceCents: subtotal, quantity: 1 }];
    }

    let application;
    try {
      application = await validateDiscountCode({
        sellerId, code, customerKey: buyerId, cartSubtotalCents: subtotal, lines,
        liveStreamId: typeof liveStreamId === "string" && UUID_RE.test(liveStreamId) ? liveStreamId : null,
      });
    } catch (err) {
      if (err instanceof DiscountValidationError) {
        res.status(err.code === "NOT_FOUND" ? 404 : 400).json({ error: err.code, message: err.message, ...err.details });
        return;
      }
      throw err;
    }

    res.json({
      id: application.discount.id,
      code: application.discount.code,
      type: application.discount.type,
      value: application.discount.value,
      appliedAmountCents: application.appliedAmountCents,
      freeShipping: application.freeShipping,
      description: application.description,
    });
  } catch (err) {
    req.log.error({ err }, "Failed to validate discount code");
    res.status(500).json({ error: "Something went wrong. Try again." });
  }
});

// ─── Seller Parameterized Endpoints ──────────────────────────────────────────

// PATCH /:id — update any editable field, or pause/resume via `active`
router.patch("/:id", requirePermission("marketing"), validateInput({ params: discountIdParams, body: updateDiscountBody }), async (req, res) => {
  try {
    const sellerId = (req as any).clerkUserId as string;
    const id = req.params.id as string;
    const {
      code, active, expiresAt, startsAt, minOrderCents, maxUses, oneUsePerCustomer,
      appliesTo, productIds, value, firstOrderOnly, collectionIds, maxUsesPerCustomer, minQuantity, scheduleTimeZone,
    } = req.body as {
      code?: string | null;
      scheduleTimeZone?: string | null;
      firstOrderOnly?: boolean;
      collectionIds?: string[];
      maxUsesPerCustomer?: number | null;
      minQuantity?: number;
      active?: boolean;
      expiresAt?: string | null;
      startsAt?: string | null;
      minOrderCents?: number;
      maxUses?: number | null;
      oneUsePerCustomer?: boolean;
      appliesTo?: string;
      productIds?: string[];
      value?: number;
    };

    const result = await db.transaction(async (tx) => {
      // Lock before reading any saved fields: a waiting edit must validate
      // against the preceding edit's committed state, not the old targeting.
      const [current] = await tx.select().from(discountCodes)
        .where(and(eq(discountCodes.id, id), eq(discountCodes.sellerId, sellerId)))
        .limit(1).for("update");
      if (!current) return { status: 404, body: { error: "Discount code not found" } };

      if (code != null && code !== current.code && !discountFields.code.safeParse(code).success) {
        return { status: 400, body: { error: "Use 3–32 letters, numbers, dashes or underscores." } };
      }

      if (typeof value === "number") {
        if (current.type === "percentage" && (value < 1 || value > 100)) {
          return { status: 400, body: { error: "value must be between 1 and 100 for percentage codes" } };
        }
        if (current.type === "fixed" && value <= 0) {
          return { status: 400, body: { error: "value must be greater than 0 for fixed codes" } };
        }
      }
      if (startsAt !== undefined || expiresAt !== undefined) {
        const effectiveStart = startsAt === undefined ? current.startsAt : startsAt;
        const effectiveEnd = expiresAt === undefined ? current.expiresAt : expiresAt;
        const dateError = discountDateWindowError(effectiveStart, effectiveEnd);
        if (dateError) {
          return { status: 400, body: { error: dateError } };
        }
      }

      if (appliesTo !== undefined || productIds !== undefined || collectionIds !== undefined) {
        const targetingError = await validateTargeting(sellerId, {
          appliesTo: appliesTo && VALID_APPLIES_TO.includes(appliesTo as any) ? appliesTo : current.appliesTo,
          productIds: productIds === undefined ? current.productIds ?? [] : productIds ?? [],
          collectionIds: collectionIds === undefined ? current.collectionIds ?? [] : collectionIds ?? [],
        }, tx);
        if (targetingError) {
          return { status: 400, body: { error: targetingError } };
        }
      }

      const updates: Record<string, unknown> = {};
      if (code != null && code !== current.code) updates.code = code.trim().toUpperCase();
      if (active !== undefined) updates.active = active;
      if (startsAt !== undefined || expiresAt !== undefined || scheduleTimeZone !== undefined) {
        // Compare against whichever side isn't being changed.
        const schedule = scheduleUpdates({ startsAt, expiresAt, scheduleTimeZone }, current);
        if ("error" in schedule) {
          return { status: 400, body: { error: schedule.error } };
        }
        Object.assign(updates, schedule.values);
      }
      if (minOrderCents !== undefined) updates.minOrderCents = minOrderCents;
      if (maxUses !== undefined) updates.maxUses = maxUses;
      if (oneUsePerCustomer !== undefined) updates.oneUsePerCustomer = oneUsePerCustomer;
      if (appliesTo !== undefined && VALID_APPLIES_TO.includes(appliesTo as any)) updates.appliesTo = appliesTo;
      if (productIds !== undefined) updates.productIds = Array.isArray(productIds) ? productIds : [];
      if (value !== undefined) updates.value = String(value);
      if (firstOrderOnly !== undefined) updates.firstOrderOnly = !!firstOrderOnly;
      if (collectionIds !== undefined) updates.collectionIds = Array.isArray(collectionIds) ? collectionIds : [];
      if (maxUsesPerCustomer !== undefined) updates.maxUsesPerCustomer = maxUsesPerCustomer;
      if (minQuantity !== undefined) updates.minQuantity = minQuantity;
      if (maxUsesPerCustomer !== undefined || minQuantity !== undefined || maxUses !== undefined) {
        const extError = validateExtensions({
          maxUsesPerCustomer, minQuantity, maxUses,
        });
        if (extError) {
          return { status: 400, body: { error: extError } };
        }
      }

      if (Object.keys(updates).length === 0) {
        return { status: 400, body: { error: "No valid fields to update" } };
      }

      const [updated] = await tx
        .update(discountCodes)
        .set(updates as any)
        .where(and(eq(discountCodes.id, id), eq(discountCodes.sellerId, sellerId)))
        .returning();

      if (!updated) {
        return { status: 404, body: { error: "Discount code not found" } };
      }

      return { status: 200, body: decorate(updated) };
    });
    res.status(result.status).json(result.body);
  } catch (err) {
    req.log.error({ err, discountCodeId: req.params.id }, "Failed to update discount code");
    res.status(500).json({ error: "Something went wrong. Try again." });
  }
});

// GET /:id/uses — redemption ledger for one code (for the seller's list view)
router.get("/:id/uses", async (req, res) => {
  try {
    const sellerId = (req as any).clerkUserId as string;
    const { id } = req.params;
    const [owned] = await db
      .select({ id: discountCodes.id })
      .from(discountCodes)
      .where(and(eq(discountCodes.id, id), eq(discountCodes.sellerId, sellerId)))
      .limit(1);
    if (!owned) {
      res.status(404).json({ error: "Discount code not found" });
      return;
    }
    // Opt-in ?limit=&offset=; no params = same bare array, capped generously
    // (a popular code's ledger previously came back whole on every open).
    const page = parseListPage(req.query, { defaultLimit: 500, maxLimit: 500 });
    const fetched = await db
      .select({ use: discountCodeUses, displayName: users.displayName, name: users.name, username: users.username })
      .from(discountCodeUses)
      .leftJoin(users, eq(users.clerkId, discountCodeUses.customerKey))
      .where(eq(discountCodeUses.discountCodeId, id))
      .orderBy(desc(discountCodeUses.usedAt), desc(discountCodeUses.id))
      .limit(page.limit + 1)
      .offset(page.offset);
    const rows = finishListPage(res, page, fetched);
    // Same row shape as before, plus who redeemed it (buyer's name, or the guest's email).
    res.json(rows.map((r) => ({
      ...r.use,
      customerName: r.displayName || (r.username ? `@${r.username}` : null)
        || (r.use.customerKey.startsWith("guest:") ? r.use.customerKey.slice("guest:".length) : null),
    })));
  } catch (err) {
    req.log.error({ err, discountCodeId: req.params.id }, "Failed to list discount code uses");
    res.status(500).json({ error: "Something went wrong. Try again." });
  }
});

// DELETE /:id — delete a code (only if ownerId matches sellerId)
router.delete("/:id", requirePermission("marketing"), validateInput({ params: discountIdParams }), async (req, res) => {
  try {
    const sellerId = (req as any).clerkUserId as string;
    const { id } = req.params;

    const deleted = await db.transaction(async (tx) => {
      const [current] = await tx.select().from(discountCodes)
        .where(and(eq(discountCodes.id, id), eq(discountCodes.sellerId, sellerId))).for("update");
      if (!current) return null;
      const [use] = await tx.select({ id: discountCodeUses.id }).from(discountCodeUses)
        .where(eq(discountCodeUses.discountCodeId, id)).limit(1);
      if (current.usesCount > 0 || use) {
        throw Object.assign(new Error("This code has been used, so it can't be deleted. Pause it instead."), { status: 400 });
      }
      const [removed] = await tx.delete(discountCodes).where(eq(discountCodes.id, id)).returning();
      return removed;
    });

    if (!deleted) {
      res.status(404).json({ error: "Discount code not found" });
      return;
    }

    res.json({ success: true });
  } catch (err) {
    req.log.error({ err, discountCodeId: req.params.id }, "Failed to delete discount code");
    if ((err as { status?: number }).status === 400) {
      res.status(400).json({ error: (err as Error).message });
      return;
    }
    res.status(500).json({ error: "Something went wrong. Try again." });
  }
});

export default router;

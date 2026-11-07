import { publicErrorMessage } from "../lib/apiError";
import { formatMoney } from "../lib/formatMoney";
/**
 * Buyer-facing authenticated endpoints.
 * Mounted at /api/buyer — all routes require Clerk auth.
 */
import { sellerScopeRefusesDestination } from "../lib/sellerAccountScope";
import { returnWindowForOrder } from "../lib/returnEligibility";
import { checkoutAutomaticTax, loadSellerTaxSwitches, shippingProductData } from "../lib/sellerTaxSwitches";
import { Router } from "express";
import {
  db, checkoutSessions, orders, orderItems, productVariants, products, users, shippingRates, buyerAddresses,
  drops, shippingZones, shippingZoneWeightTiers,
} from "@workspace/db";
import { eq, and, or, desc, sql, isNull, inArray } from "drizzle-orm";
import { finishListPage, parseListPage } from "../lib/pagination";
import { requireAuth } from "../middlewares/requireAuth";
import {
  requireStripe,
  ensureStripeCustomer,
  mapStripeError,
} from "../lib/stripe";
import { resolveSellerPlatformFeeBps } from "../lib/planPerks";
import { buildBuyerDelivery, deliveryColumns, loadBuyerDelivery } from "../lib/delivery/buyerView";
import { recordDelivery } from "../lib/delivery/deliveryState";
import { CheckoutPlanError, paymentIntentMoney, resolveChargePlan, type ChargePlan } from "../lib/money/checkoutPlan";
import { capApplicationFee, checkoutFeeBasis } from "../lib/money/loyaltyFunding";
import {
  HOSTED_CHECKOUT_SESSION_TTL_MS, HOSTED_STOCK_RESERVATION_TTL_MS, SOLD_OUT_CODE,
  StockReservationError, releaseStockReservation, reserveStock, soldOutResponse,
} from "../lib/money/stockReservation";
import { resolveShippingForDestination, type ShippingZoneRow, type ShippingZoneWeightTierRow } from "../lib/shippingZones";
import { flatRateShipping } from "../lib/defaultShipping";
import { resolveWithLiveRates } from "../lib/intl/liveShippingRates";
import { DUTIES_UNAVAILABLE_RESPONSE, DutiesUnavailableError, dutiesLineItem, hostedCheckoutDuties } from "../lib/intl/duties";
import { refundOrder, RefundError } from "../lib/money/refunds";
import { notifyBuyerOrderCancelled, notifySellerOrderCancelledByBuyer } from "../lib/orderNotifications";
import { withItemProductIds } from "../lib/orderItemProducts";
import { loadOrderListThumbs, withItemImages } from "../lib/orderItemImages";
import { resolveReorder } from "../lib/reorderResolver";
import {
  bindLoyaltyRedemptionToCheckout,
  LoyaltyRedemptionError,
  releaseLoyaltyRedemption,
  reserveLoyaltyRedemption,
  reversePurchasePointsOnce,
} from "./loyalty";
import {
  bindThreadCashRedemptionToCheckout,
  getThreadCashConfig,
  isFeatureEnabled,
  releaseThreadCashRedemption,
  reserveThreadCashRedemption,
  ThreadCashError,
} from "../lib/threadCash/wallet";
import { releaseThreadCashFromAbandonedCheckout } from "../lib/threadCash/checkoutRelease";
import { getSellerVacationStatus } from "../lib/sellerAvailability";
import { loadSellerCheckoutSettings, stripeCheckoutLocale } from "../lib/sellerCheckoutSettings";
import { validateDiscountCode, DiscountValidationError, reserveDiscountCapacity } from "../lib/discounts";
import { productsBeyondSellerPlan, SELLER_PLAN_LIMIT_CODE, SELLER_PLAN_LIMIT_MESSAGE } from "../lib/planGate";
import { logger } from "../lib/logger";
import { addressPlacesApiKey, classifyPlacesFailure } from "../lib/addressLookup";
import { z } from "@workspace/api-zod";
import { requestPrimitives, validateRequest } from "../middlewares/validateRequest";
import {
  BUYER_CANCELLABLE_ORDER_STATUSES,
  buyerCancelDeadline,
  buyerCancellationEligibility,
} from "../lib/buyerCancellationPolicy";
import { consumeBuyerAddressListFailure } from "./release-test-control";
import { AuctionError, recordAuctionCheckout, resolveAuctionLinePrice } from "../lib/liveAuctions";
import { effectiveUnitPrice } from "../lib/pricing/salesRuntime";
import { BundlePricingError, linesAfterBundles } from "../lib/money/bundlePricing";
import { priceGroupBundles } from "../lib/money/bundleLoader";
import { CHECKOUT_PAUSED_ERROR, isThreadCashPaused } from "../lib/threadCash/killSwitch";
import { emptyMysteryBoxVariants } from "../lib/mysteryBox";
import { giftColumns, giftResponse, giftSchema, moderateGift } from "../lib/giftOptions";
import { recordLiveCheckout } from "../lib/livePurchases";

import { liveStreamIdFromItems, resolveLiveAttribution } from "../lib/liveAttribution";
import { sellerNameSql } from "../lib/sellerName";
const router = Router();
router.use(requireAuth);

const addressBodySchema = z.object({
  label: requestPrimitives.shortText.optional(),
  recipientName: requestPrimitives.shortText,
  street: requestPrimitives.shortText,
  line2: z.string().trim().max(160).nullable().optional(),
  city: requestPrimitives.shortText,
  state: requestPrimitives.shortText.or(z.string().trim().length(0)),
  postalCode: z.string().trim().min(2).max(20),
  country: z.string().trim().length(2).default("US"),
  phone: z.string().trim().min(7).max(32).nullable().optional(),
  isDefault: z.boolean().optional(),
}).passthrough();
const addressPatchSchema = addressBodySchema.partial();
const uuidParamsSchema = z.object({ id: requestPrimitives.uuid });
const checkoutItemSchema = z.object({
  id: requestPrimitives.id.optional(),
  /** The bundle the buyer added this line with (priced server-side, lib/money/bundlePricing.ts). */
  bundleId: requestPrimitives.uuid.nullable().optional(),
  variantId: requestPrimitives.uuid,
  productId: requestPrimitives.uuid,
  quantity: z.coerce.number().int().min(1).max(100),
  price: z.number().nonnegative().optional(),
  // What the app sends (integer cents); `price` (dollars) is the legacy field.
  priceCents: z.number().int().nonnegative().optional(),
}).passthrough();
// Stripe's minimum charge for a USD card payment. Thread Cash is a discount,
// never a full payment method: applying it can never bring the card charge
// below this floor (see reserveThreadCashRedemption's minRemainderCents).
const STRIPE_MIN_CARD_CHARGE_CENTS = 50;
const checkoutBodySchema = z.object({
  items: z.array(checkoutItemSchema).min(1).max(100),
  successUrl: requestPrimitives.url,
  cancelUrl: requestPrimitives.url,
  contactEmail: requestPrimitives.email,
  contactPhone: z.string().trim().regex(/^[0-9+(). -]{7,32}$/),
  shippingAddress: addressBodySchema.omit({ label: true, isDefault: true }),
  clientIdempotencyKey: z.string().trim().min(8).max(160).optional(),
  dropId: requestPrimitives.uuid.nullable().optional(),
  loyaltyToken: z.string().trim().min(1).max(512).optional(),
  threadCashToken: z.string().trim().min(1).max(512).optional(),
  discountCode: z.string().trim().min(1).max(64).optional(),
  /** Live stream this purchase was made from (lib/liveAttribution.ts validates it; a bad id is ignored). */
  liveStreamId: z.string().trim().max(64).nullable().optional(),
  gift: giftSchema.optional(),
}).passthrough();
const addressSuggestionQuerySchema = z.object({
  q: z.string().trim().min(3).max(160),
  country: z.string().trim().length(2).default("US"),
});
const addressSuggestionParamsSchema = z.object({
  placeId: z.string().trim().min(1).max(500),
});
const cartValidationBodySchema = z.object({
  items: z.array(checkoutItemSchema).min(1).max(100),
  discountCodes: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
  liveStreamId: requestPrimitives.uuid.nullable().optional(),
}).passthrough();

type AddressInput = {
  label?: unknown; recipientName?: unknown; street?: unknown; line2?: unknown;
  city?: unknown; state?: unknown; postalCode?: unknown; country?: unknown; phone?: unknown;
};

const cleanAddressText = (value: unknown, field: string, required = true): string | null => {
  if (value == null && !required) return null;
  if (typeof value !== "string") throw Object.assign(new Error(`${field} must be a string`), { status: 400 });
  const cleaned = value.trim().replace(/\s+/g, " ");
  if (required && !cleaned) throw Object.assign(new Error(`${field} is required`), { status: 400 });
  if (cleaned.length > 160) throw Object.assign(new Error(`${field} is too long`), { status: 400 });
  return cleaned || null;
};

function normalizeAddress(input: AddressInput) {
  const countryRaw = cleanAddressText(input.country ?? "US", "country")!;
  const country = countryRaw.toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) throw Object.assign(new Error("country must be an ISO 3166-1 alpha-2 code"), { status: 400 });
  const postalCode = cleanAddressText(input.postalCode, "postalCode")!.toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9 -]{1,15}$/.test(postalCode)) {
    throw Object.assign(new Error("postalCode is invalid"), { status: 400 });
  }
  const phone = cleanAddressText(input.phone, "phone", false);
  if (phone && !/^[0-9+(). -]{7,32}$/.test(phone)) {
    throw Object.assign(new Error("phone is invalid"), { status: 400 });
  }
  return {
    label: cleanAddressText(input.label ?? "Shipping", "label")!,
    recipientName: cleanAddressText(input.recipientName, "recipientName")!,
    street: cleanAddressText(input.street, "street")!,
    line2: cleanAddressText(input.line2, "line2", false),
    city: cleanAddressText(input.city, "city")!,
    state: cleanAddressText(input.state, "state", ["US", "CA", "AU"].includes(country)) ?? "",
    postalCode, country, phone,
  };
}

async function lockBuyerAddressBook(tx: any, buyerId: string) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${buyerId}))`);
}

// ─── Address book ────────────────────────────────────────────────────────────
router.get("/addresses", async (req, res) => {
  const buyerId = (req as any).clerkUserId as string;
  if (await consumeBuyerAddressListFailure(buyerId)) {
    res.status(503).json({ error: "Release-check one-shot address failure" });
    return;
  }
  const rows = await db.select().from(buyerAddresses)
    .where(eq(buyerAddresses.buyerId, buyerId))
    .orderBy(desc(buyerAddresses.isDefault), desc(buyerAddresses.updatedAt));
  res.json(rows);
});

router.get(
  "/address-suggestions",
  validateRequest({ query: addressSuggestionQuerySchema }),
  async (req, res) => {
    // GOOGLE_MAPS_API_KEY or GOOGLE_PLACES_API_KEY (lib/addressLookup.ts).
    const apiKey = addressPlacesApiKey();
    if (!apiKey) {
      res.status(503).json({ error: "Address suggestions are not configured", code: "PLACES_NOT_CONFIGURED" });
      return;
    }
    try {
      const response = await fetch("https://places.googleapis.com/v1/places:autocomplete", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": apiKey,
          "X-Goog-FieldMask": "suggestions.placePrediction.placeId,suggestions.placePrediction.text.text",
        },
        body: JSON.stringify({
          input: String(req.query.q),
          includedRegionCodes: [String(req.query.country ?? "US").toLowerCase()],
        }),
      });
      if (!response.ok) {
        const failure = classifyPlacesFailure(response.status, await response.json().catch(() => null));
        logger.error({ googleStatus: response.status, detail: failure.detail, code: failure.code }, "Google Places autocomplete rejected the request");
        res.status(failure.status).json({ error: "Address suggestions are temporarily unavailable", code: failure.code });
        return;
      }
      const body = await response.json() as any;
      const suggestions = Array.isArray(body?.suggestions)
        ? body.suggestions.flatMap((item: any) => {
            const prediction = item?.placePrediction;
            const placeId = typeof prediction?.placeId === "string" ? prediction.placeId : "";
            const label = typeof prediction?.text?.text === "string" ? prediction.text.text : "";
            return placeId && label ? [{ placeId, label }] : [];
          }).slice(0, 5)
        : [];
      res.json(suggestions);
    } catch (error) {
      logger.error({ err: error }, "address autocomplete failed");
      res.status(502).json({ error: "Address suggestions are temporarily unavailable" });
    }
  },
);

router.get(
  "/address-suggestions/:placeId",
  validateRequest({ params: addressSuggestionParamsSchema }),
  async (req, res) => {
    // GOOGLE_MAPS_API_KEY or GOOGLE_PLACES_API_KEY (lib/addressLookup.ts).
    const apiKey = addressPlacesApiKey();
    if (!apiKey) {
      res.status(503).json({ error: "Address suggestions are not configured", code: "PLACES_NOT_CONFIGURED" });
      return;
    }
    try {
      const response = await fetch(
        `https://places.googleapis.com/v1/places/${encodeURIComponent(String(req.params.placeId))}`,
        {
          headers: {
            "X-Goog-Api-Key": apiKey,
            "X-Goog-FieldMask": "addressComponents,formattedAddress",
          },
        },
      );
      if (!response.ok) {
        const failure = classifyPlacesFailure(response.status, await response.json().catch(() => null));
        logger.error({ googleStatus: response.status, detail: failure.detail, code: failure.code }, "Google Places details rejected the request");
        res.status(failure.status).json({ error: "Could not load that address", code: failure.code });
        return;
      }
      const body = await response.json() as any;
      const components = Array.isArray(body?.addressComponents) ? body.addressComponents : [];
      const getComponent = (types: string[], short = false) => {
        const component = components.find((entry: any) =>
          Array.isArray(entry?.types) && types.some(type => entry.types.includes(type)),
        );
        return String(short ? component?.shortText ?? "" : component?.longText ?? "").trim();
      };
      const streetNumber = getComponent(["street_number"]);
      const route = getComponent(["route"]);
      const line1 = [streetNumber, route].filter(Boolean).join(" ").trim();
      const city = getComponent(["locality", "postal_town", "sublocality_level_1"]);
      const state = getComponent(["administrative_area_level_1"], true);
      const postalCode = [
        getComponent(["postal_code"]),
        getComponent(["postal_code_suffix"]),
      ].filter(Boolean).join("-");
      const country = getComponent(["country"], true).toUpperCase();
      if (!line1 || !city || !state || !postalCode || !country) {
        res.status(422).json({ error: "Select a complete deliverable street address" });
        return;
      }
      res.json({ line1, city, state, postalCode, country });
    } catch (error) {
      logger.error({ err: error }, "address suggestion resolution failed");
      res.status(502).json({ error: "Could not load that address" });
    }
  },
);

router.post("/addresses", validateRequest({ body: addressBodySchema }), async (req, res) => {
  try {
    const buyerId = (req as any).clerkUserId as string;
    const address = normalizeAddress(req.body ?? {});
    const requestedDefault = req.body?.isDefault === true;
    const created = await db.transaction(async (tx) => {
      await lockBuyerAddressBook(tx, buyerId);
      const [currentDefault] = await tx.select({ id: buyerAddresses.id }).from(buyerAddresses)
        .where(and(eq(buyerAddresses.buyerId, buyerId), eq(buyerAddresses.isDefault, true))).limit(1);
      const isDefault = requestedDefault || !currentDefault;
      if (isDefault) await tx.update(buyerAddresses).set({ isDefault: false, updatedAt: new Date() })
        .where(and(eq(buyerAddresses.buyerId, buyerId), eq(buyerAddresses.isDefault, true)));
      const [row] = await tx.insert(buyerAddresses).values({ buyerId, ...address, isDefault }).returning();
      return row;
    });
    res.status(201).json(created);
  } catch (err: any) {
    res.status(err.status ?? 500).json({ error: publicErrorMessage(err.status ?? 500, err) });
  }
});

router.patch(
  "/addresses/:id",
  validateRequest({ params: uuidParamsSchema, body: addressPatchSchema }),
  async (req, res) => {
  try {
    const buyerId = (req as any).clerkUserId as string;
    const addressId = req.params.id as string;
    const updated = await db.transaction(async (tx) => {
      await lockBuyerAddressBook(tx, buyerId);
      const [existing] = await tx.select().from(buyerAddresses)
        .where(and(eq(buyerAddresses.id, addressId), eq(buyerAddresses.buyerId, buyerId))).limit(1);
      if (!existing) throw Object.assign(new Error("Address not found"), { status: 404 });
      // Body values are allowed only for address fields; buyerId is deliberately ignored.
      const address = normalizeAddress({ ...existing, ...(req.body ?? {}) });
      const requestedDefault = req.body?.isDefault;
      if (requestedDefault === true) await tx.update(buyerAddresses).set({ isDefault: false, updatedAt: new Date() })
        .where(and(eq(buyerAddresses.buyerId, buyerId), eq(buyerAddresses.isDefault, true)));
      const [row] = await tx.update(buyerAddresses).set({
        ...address, ...(typeof requestedDefault === "boolean" ? { isDefault: requestedDefault } : {}),
        updatedAt: new Date(),
      }).where(and(eq(buyerAddresses.id, existing.id), eq(buyerAddresses.buyerId, buyerId))).returning();
      // Never leave an owner with addresses but no default.
      if (existing.isDefault && requestedDefault === false) {
        const [replacement] = await tx.select({ id: buyerAddresses.id }).from(buyerAddresses)
          .where(eq(buyerAddresses.buyerId, buyerId)).orderBy(desc(buyerAddresses.updatedAt)).limit(1);
        if (replacement) await tx.update(buyerAddresses).set({ isDefault: true, updatedAt: new Date() })
          .where(eq(buyerAddresses.id, replacement.id));
      }
      return row;
    });
    res.json(updated);
  } catch (err: any) {
    res.status(err.status ?? 500).json({ error: publicErrorMessage(err.status ?? 500, err) });
  }
  },
);

router.post("/addresses/:id/default", validateRequest({ params: uuidParamsSchema }), async (req, res) => {
  const buyerId = (req as any).clerkUserId as string;
  const addressId = req.params.id as string;
  const result = await db.transaction(async (tx) => {
    await lockBuyerAddressBook(tx, buyerId);
    const [target] = await tx.select({ id: buyerAddresses.id }).from(buyerAddresses)
      .where(and(eq(buyerAddresses.id, addressId), eq(buyerAddresses.buyerId, buyerId))).limit(1);
    if (!target) return null;
    await tx.update(buyerAddresses).set({ isDefault: false, updatedAt: new Date() })
      .where(and(eq(buyerAddresses.buyerId, buyerId), eq(buyerAddresses.isDefault, true)));
    const [row] = await tx.update(buyerAddresses).set({ isDefault: true, updatedAt: new Date() })
      .where(and(eq(buyerAddresses.id, target.id), eq(buyerAddresses.buyerId, buyerId))).returning();
    return row;
  });
  if (!result) {
    res.status(404).json({ error: "Address not found" });
    return;
  }
  res.json(result);
});

router.delete("/addresses/:id", validateRequest({ params: uuidParamsSchema }), async (req, res) => {
  const buyerId = (req as any).clerkUserId as string;
  const addressId = req.params.id as string;
  const deleted = await db.transaction(async (tx) => {
    await lockBuyerAddressBook(tx, buyerId);
    const [target] = await tx.select().from(buyerAddresses)
      .where(and(eq(buyerAddresses.id, addressId), eq(buyerAddresses.buyerId, buyerId))).limit(1);
    if (!target) return null;
    await tx.delete(buyerAddresses).where(and(eq(buyerAddresses.id, target.id), eq(buyerAddresses.buyerId, buyerId)));
    if (target.isDefault) {
      const [replacement] = await tx.select({ id: buyerAddresses.id }).from(buyerAddresses)
        .where(eq(buyerAddresses.buyerId, buyerId)).orderBy(desc(buyerAddresses.updatedAt)).limit(1);
      if (replacement) await tx.update(buyerAddresses).set({ isDefault: true, updatedAt: new Date() })
        .where(eq(buyerAddresses.id, replacement.id));
    }
    return target;
  });
  if (!deleted) {
    res.status(404).json({ error: "Address not found" });
    return;
  }
  res.status(204).end();
});

// ─── Startup migration — add tracking_status + estimated_delivery to orders ───
(async () => {
  try {
    await db.execute(sql`
      ALTER TABLE orders
        ADD COLUMN IF NOT EXISTS tracking_status    TEXT,
        ADD COLUMN IF NOT EXISTS estimated_delivery TEXT
    `);
  } catch (err) {
    logger.error({ err }, "Failed to apply buyer orders migration");
  }
})();

/**
 * Re-check every buyer cart line against the current catalogue before the UI
 * enters checkout. The Checkout Session endpoint repeats these checks as the
 * final payment boundary; this route exists to return human-readable fixes
 * before the buyer reaches Stripe.
 */
router.post("/cart/validate", validateRequest({ body: cartValidationBodySchema }), async (req, res) => {
  const buyerId = (req as any).clerkUserId as string;
  const items = req.body?.items;
  const discountCodeValues = Array.isArray(req.body?.discountCodes) ? req.body.discountCodes : [];
  if (!Array.isArray(items) || items.length === 0) {
    res.status(400).json({ error: "items required" });
    return;
  }

  const issues: Array<{
    itemId: string; productName: string;
    type: "unavailable" | "price_changed" | "inventory_changed";
    message: string; oldValue?: number; newValue?: number; canContinue: boolean; code?: "MYSTERY_BOX_EMPTY";
  }> = [];
  const sellerIds = new Set<string>();
  let subtotalCents = 0;
  const lines: Array<{ productId: string; priceCents: number; quantity: number }> = [];
  // Per seller: the priced lines, for bundle savings below.
  const bundleLinesBySeller = new Map<string, Array<{ variantId: string; productId: string; quantity: number; priceCents: number; bundleId: string | null }>>();

  for (const item of items) {
    const [row] = await db
      .select({
        variantId: productVariants.id,
        priceCents: productVariants.priceCents,
        stock: productVariants.stock,
        productName: products.name,
        productStatus: products.status,
        sellerId: products.ownerId,
      })
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(and(eq(productVariants.id, item.variantId), eq(products.id, item.productId), isNull(products.deletedAt)))
      .limit(1);

    const itemId = String(item.id ?? item.variantId);
    if (!row || row.productStatus !== "active") {
      issues.push({
        itemId, productName: row?.productName ?? "This item", type: "unavailable",
        message: `${row?.productName ?? "This item"} is no longer available.`,
        canContinue: false,
      });
      continue;
    }
    // Automatic sale price (lib/pricing/sales.ts) is what the buyer is charged.
    row.priceCents = (await effectiveUnitPrice({ productId: item.productId, sellerId: row.sellerId, priceCents: row.priceCents })).priceCents;
    // Live auction: the winner's line is the winning price; a held piece can't be bought.
    try {
      const auctionLine = await resolveAuctionLinePrice({
        buyerId, productId: item.productId, variantId: item.variantId, quantity: Number(item.quantity),
        auctionId: typeof item.auctionId === "string" ? item.auctionId : null,
      });
      if (auctionLine) row.priceCents = auctionLine.priceCents;
    } catch (err) {
      if (!(err instanceof AuctionError)) throw err;
      issues.push({ itemId, productName: row.productName, type: "unavailable", message: err.message, canContinue: false });
      continue;
    }
    sellerIds.add(row.sellerId);
    const quantity = Number(item.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || row.stock < quantity) {
      issues.push({
        itemId, productName: row.productName, type: "inventory_changed",
        message: row.stock > 0
          ? `Only ${row.stock} of ${row.productName} remain.`
          : `${row.productName} is now out of stock.`,
        oldValue: quantity, newValue: row.stock, canContinue: false,
      });
    } else if ((await emptyMysteryBoxVariants(db, [row.variantId])).length > 0) {
      issues.push({
        itemId, productName: row.productName, type: "unavailable", code: "MYSTERY_BOX_EMPTY",
        message: `${row.productName} is sold out.`, canContinue: false,
      });
    }
    const currentPrice = row.priceCents / 100;
    // Compare in integer cents. The app sends `priceCents`; before this read
    // it, a changed price was never flagged in the cart (only at payment).
    const seenCents = typeof item.priceCents === "number"
      ? item.priceCents
      : typeof item.price === "number" ? Math.round(item.price * 100) : null;
    if (seenCents !== null && seenCents !== row.priceCents) {
      issues.push({
        itemId, productName: row.productName, type: "price_changed",
        message: `${row.productName} is now ${formatMoney(currentPrice * 100)}.`,
        oldValue: seenCents / 100, newValue: currentPrice, canContinue: false,
      });
    }
    subtotalCents += row.priceCents * quantity;
    lines.push({ productId: item.productId, priceCents: row.priceCents, quantity });
    const sellerLines = bundleLinesBySeller.get(row.sellerId) ?? [];
    sellerLines.push({
      variantId: row.variantId, productId: item.productId, quantity, priceCents: row.priceCents,
      bundleId: typeof item.bundleId === "string" ? item.bundleId : null,
    });
    bundleLinesBySeller.set(row.sellerId, sellerLines);
  }
  // Bundle savings exactly as checkout will apply them (same helper).
  const bundles: Array<{ sellerId: string; bundleId: string; name: string; sets: number; discountCents: number }> = [];
  let bundleDiscountCents = 0;
  let singleSellerLineDiscounts: number[] | null = null;
  for (const [sellerId, sellerLines] of bundleLinesBySeller) {
    try {
      const pricing = await priceGroupBundles({ sellerId, lines: sellerLines });
      bundleDiscountCents += pricing.bundleDiscountCents;
      for (const b of pricing.applied) {
        bundles.push({ sellerId, bundleId: b.bundleId, name: b.name, sets: b.sets, discountCents: b.discountCents });
      }
      if (bundleLinesBySeller.size === 1) singleSellerLineDiscounts = pricing.lineDiscountCents;
    } catch (err) {
      if (!(err instanceof BundlePricingError)) throw err;
      issues.push({
        itemId: `bundle:${String((err.details as any).bundleId ?? "")}`,
        productName: "Bundle", type: "unavailable", message: err.message, canContinue: false,
      });
    }
  }
  for (const sellerId of sellerIds) {
    const vacation = await getSellerVacationStatus(sellerId);
    if (vacation.active) {
      issues.push({
        itemId: `seller:${sellerId}`,
        productName: "Seller availability",
        type: "unavailable",
        message: vacation.message,
        canContinue: false,
      });
    }
  }
  // Drop launch lock (same server-clock rule checkout enforces): tell the
  // buyer in the cart, not only after they reach payment.
  // (The launch checks run per product's drop, so one pass covers every seller.)
  if (lines.length > 0 && sellerIds.size > 0) {
    try {
      await resolveChargePlan({ productIds: lines.map((line) => line.productId), sellerId: [...sellerIds][0], buyerId });
    } catch (err) {
      if (err instanceof CheckoutPlanError && ["DROP_NOT_ACTIVE", "DROP_NOT_LIVE", "DROP_ENDED"].includes(err.code)) {
        issues.push({
          itemId: "drop", productName: "Drop", type: "unavailable", message: err.message, canContinue: false,
        });
      }
    }
  }
  if (issues.length === 0 && sellerIds.size === 1) {
    const sellerId = [...sellerIds][0];
    for (const codeValue of discountCodeValues) {
      const code = String(codeValue ?? "").trim();
      if (!code) continue;
      try {
        await validateDiscountCode({
          sellerId, code, customerKey: buyerId, cartSubtotalCents: subtotalCents - bundleDiscountCents,
          lines: singleSellerLineDiscounts ? linesAfterBundles(lines, singleSellerLineDiscounts) : lines,
          liveStreamId: typeof req.body?.liveStreamId === "string" ? req.body.liveStreamId : null,
        });
      } catch (err) {
        const message = err instanceof DiscountValidationError
          ? err.message
          : `${code} is no longer valid for this order. Remove it to continue.`;
        issues.push({
          itemId: "discount", productName: "Discount code", type: "unavailable",
          message, canContinue: false,
        });
      }
    }
  }
  res.json({ isValid: issues.length === 0, issues, bundleDiscountCents, bundles });
});

// ─── Checkout ─────────────────────────────────────────────────────────────────

/**
 * POST /api/buyer/checkout/session
 * Body: { items: [{ variantId, productId, quantity }], successUrl, cancelUrl, contactEmail, loyaltyToken? }
 * Returns: { sessionId, url }
 *
 * INVARIANTS:
 *  1. Duplicate variantIds are rejected — client must deduplicate/merge quantities.
 *  2. All items must belong to the same seller (single Connect destination).
 *  3. Seller MUST have an active Stripe Connect account.
 *  4. Cart is persisted server-side in checkout_sessions; only the record UUID
 *     is passed to Stripe, avoiding the 50-key metadata limit.
 */
router.post("/checkout/session", validateRequest({ body: checkoutBodySchema }), async (req, res) => {
  let loyaltyReservation: { buyerId: string; token: string; reservationId: string } | null = null;
  let threadCashReservation: { buyerId: string; token: string; reservationId: string } | null = null;
  let checkoutRecordId: string | null = null;
  let checkoutIdempotencyKey: string | null = null;
  let stripeCreationStarted = false;
  let stripeSessionCreated = false;
  try {
    const stripe = requireStripe();
    const buyerId = (req as any).clerkUserId as string;
    const {
      items, successUrl, cancelUrl, contactEmail, contactPhone, shippingAddress,
      clientIdempotencyKey, dropId, loyaltyToken, threadCashToken, discountCode, liveStreamId,
    } = req.body;
    const giftCheck = moderateGift(req.body.gift);
    if (!giftCheck.ok) {
      res.status(422).json({ error: giftCheck.reason, code: "CONTENT_REJECTED" });
      return;
    }

    // ── Thread Cash ─────────────────────────────────────────────────────
    // Platform-funded reward credit: a DISCOUNT on a card purchase, never a
    // full payment method. Gated behind the same flag the /redeem endpoint
    // uses; see docs/payments/thread-cash-checkout-todo.md for the full plan
    // (kept in sync with the implementation below).
    const normalizedThreadCashToken =
      typeof threadCashToken === "string" && threadCashToken.trim()
        ? threadCashToken.trim().toUpperCase()
        : null;
    if (normalizedThreadCashToken && (await isThreadCashPaused("checkout"))) {
      res.status(403).json(CHECKOUT_PAUSED_ERROR);
      return;
    }
    if (normalizedThreadCashToken && !(await isFeatureEnabled("threadCashCheckoutDiscount"))) {
      res.status(403).json({
        error: "Using Thread Cash at checkout isn't available yet.",
        code: "THREAD_CASH_CHECKOUT_DISABLED",
      });
      return;
    }

    if (!Array.isArray(items) || items.length === 0) {
      res.status(400).json({ error: "items required" });
      return;
    }
    if (!successUrl || !cancelUrl) {
      res.status(400).json({ error: "successUrl and cancelUrl required" });
      return;
    }
    const normalizedContactEmail =
      typeof contactEmail === "string" ? contactEmail.trim() : "";
    if (
      !normalizedContactEmail ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedContactEmail)
    ) {
      res.status(400).json({ error: "A valid contactEmail is required" });
      return;
    }
    const normalizedContactPhone =
      typeof contactPhone === "string" ? contactPhone.trim() : "";
    if (!/^[0-9+(). -]{7,32}$/.test(normalizedContactPhone)) {
      res.status(400).json({ error: "A valid contactPhone is required" });
      return;
    }

    // ── Reject duplicate variantIds up front ──────────────────────────────
    const seenVariants = new Set<string>();
    for (const item of items) {
      if (seenVariants.has(item.variantId)) {
        res.status(400).json({
          error: `Duplicate variantId ${item.variantId}. Merge quantities before checkout.`,
        });
        return;
      }
      seenVariants.add(item.variantId);
    }

    // ── Resolve server-side prices ────────────────────────────────────────
    const lineItems: any[] = [];
    const cartItems: Array<{
      variantId: string;
      productName: string;
      variantLabel: string;
      quantity: number;
      priceCents: number;
      bundleId?: string;
    }> = [];
    const sellerIds = new Set<string>();
    const discountLines: Array<{ productId: string; priceCents: number; quantity: number }> = [];
    // Tracked separately (not persisted on the checkout-session row) so it
    // can feed weight-tiered shipping zones without changing the shape of
    // the stored cart item snapshot.
    let cartWeightGrams = 0;
    const auctionCheckoutIds: string[] = [];

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const qty = parseInt(item.quantity, 10);
      if (!Number.isInteger(qty) || qty < 1) {
        res.status(400).json({ error: `Item ${i}: quantity must be >= 1` });
        return;
      }

      const [row] = await db
        .select({
          variantId: productVariants.id,
          priceCents: productVariants.priceCents,
          stock: productVariants.stock,
          size: productVariants.size,
          color: productVariants.color,
          productName: products.name,
          productImages: products.images,
          sellerId: products.ownerId,
          productStatus: products.status,
          weightGrams: productVariants.weightGrams,
        })
        .from(productVariants)
        .innerJoin(products, eq(productVariants.productId, products.id))
        .where(
          and(
            eq(productVariants.id, item.variantId),
            eq(products.id, item.productId),
            isNull(products.deletedAt),
          ),
        )
        .limit(1);

      if (!row) {
        res.status(404).json({ error: `Variant ${item.variantId} not found` });
        return;
      }
      if (row.productStatus !== "active") {
        res.status(400).json({ error: `${row.productName} is no longer available` });
        return;
      }
      if (row.stock < qty) {
        res.status(409).json({
          error: `${row.productName} just sold out`,
          code: SOLD_OUT_CODE,
          variantId: row.variantId,
          productName: row.productName,
        });
        return;
      }
      if ((await emptyMysteryBoxVariants(db, [row.variantId])).length > 0) {
        res.status(409).json({ error: `${row.productName} is sold out.`, code: "MYSTERY_BOX_EMPTY", variantId: row.variantId });
        return;
      }

      row.priceCents = (await effectiveUnitPrice({ productId: item.productId, sellerId: row.sellerId, priceCents: row.priceCents })).priceCents;
      // Live auction: the winner pays the winning price (never a client price);
      // a piece that's in an auction or held for its winner can't be bought.
      try {
        const auctionLine = await resolveAuctionLinePrice({
          buyerId, productId: item.productId, variantId: item.variantId, quantity: qty,
          auctionId: typeof item.auctionId === "string" ? item.auctionId : null,
        });
        if (auctionLine) {
          row.priceCents = auctionLine.priceCents;
          auctionCheckoutIds.push(auctionLine.auctionId);
        }
      } catch (err) {
        if (err instanceof AuctionError) {
          res.status(err.status).json({ error: publicErrorMessage(err.status, err), code: err.code });
          return;
        }
        throw err;
      }
      sellerIds.add(row.sellerId);
      if (sellerIds.size > 1) {
        res.status(400).json({
          error:
            "All items must belong to the same seller. Split multi-seller carts into separate checkout sessions.",
        });
        return;
      }

      const variantLabel = [row.size, row.color].filter(Boolean).join(" / ");
      lineItems.push({
        price_data: {
          currency: "usd",
          unit_amount: row.priceCents,
          tax_behavior: "exclusive",
          product_data: {
            name: row.productName,
            ...(variantLabel && { description: variantLabel }),
            ...(Array.isArray(row.productImages) && row.productImages.length > 0
              ? { images: [(row.productImages as string[])[0]] }
              : {}),
          },
        },
        quantity: qty,
      });

      cartItems.push({
        variantId: row.variantId,
        productName: row.productName,
        variantLabel,
        quantity: qty,
        priceCents: row.priceCents,
      });
      discountLines.push({ productId: item.productId, priceCents: row.priceCents, quantity: qty });
      cartWeightGrams += (row.weightGrams ?? 0) * qty;
    }

    // ── Verify seller has an active Connect account ───────────────────────
    const sellerId = [...sellerIds][0];
    const [seller] = await db
      .select({
        stripeAccountId: users.stripeAccountId,
        stripeAccountStatus: users.stripeAccountStatus,
      })
      .from(users)
      .where(eq(users.clerkId, sellerId))
      .limit(1);

    const vacation = await getSellerVacationStatus(sellerId);
    if (vacation.active) {
      res.status(409).json({
        error: vacation.message,
        code: "SELLER_ON_VACATION",
        vacationUntil: vacation.until?.toISOString() ?? null,
      });
      return;
    }
    if ((await productsBeyondSellerPlan(sellerId, items.map((item: { productId: string }) => item.productId))).length > 0) {
      res.status(409).json({ error: SELLER_PLAN_LIMIT_MESSAGE, code: SELLER_PLAN_LIMIT_CODE });
      return;
    }

    if (!seller?.stripeAccountId) {
      res.status(400).json({
        error: "This seller has not set up a payment account yet. Please try again later.",
      });
      return;
    }
    if (seller.stripeAccountStatus !== "active") {
      res.status(400).json({
        error:
          seller.stripeAccountStatus === "restricted"
            ? "Seller payment account is restricted. Please try again later."
            : "Seller payment account is not yet active. Please try again later.",
      });
      return;
    }

    // The server decides whether this is a held preorder or an in-stock
    // order from the products themselves; a client dropId is only checked.
    let chargePlan: ChargePlan;
    try {
      chargePlan = await resolveChargePlan({
        productIds: items.map((item: { productId: string }) => item.productId),
        sellerId,
        buyerId,
        clientDropId: typeof dropId === "string" && dropId.trim() ? dropId.trim() : null,
      });
    } catch (planError) {
      if (planError instanceof CheckoutPlanError) {
        res.status(planError.status).json({ error: publicErrorMessage(planError.status, planError), code: planError.code });
        return;
      }
      throw planError;
    }

    // Held preorder charges land on Brandthread's own balance and are only
    // paid to the seller later, from the drop's held pool — the platform
    // top-up mechanism used for in-stock destination charges
    // (lib/threadCash/checkoutTopup.ts) doesn't apply there. Keep Thread
    // Cash to in-stock checkouts for now rather than under-fund a preorder.
    if (chargePlan.chargeModel === "held" && normalizedThreadCashToken) {
      res.status(400).json({
        error: "Thread Cash can't be applied to a preorder yet.",
        code: "THREAD_CASH_PREORDER_NOT_SUPPORTED",
      });
      return;
    }

    const hasKey = !!clientIdempotencyKey && typeof clientIdempotencyKey === "string";
    checkoutIdempotencyKey = hasKey ? clientIdempotencyKey : null;

    // Validated shipping DTO (set once, used below)
    const normalizedShipping = normalizeAddress(shippingAddress);
    const validatedShipping = {
      name: normalizedShipping.recipientName,
      street: normalizedShipping.street,
      line2: normalizedShipping.line2,
      city: normalizedShipping.city,
      state: normalizedShipping.state,
      zip: normalizedShipping.postalCode,
      country: normalizedShipping.country,
      phone: normalizedContactPhone,
    };

    // ── Server-side idempotency (when client supplies a key) ──────────────
    //
    // Design:
    //  1. Check DB for an existing record with this key.
    //     • Open Stripe session → return it immediately (safe reuse).
    //     • Paid Stripe session (order exists or Stripe says paid) → return it
    //       so the client can proceed to verify/poll without re-charging.
    //     • Expired/cancelled Stripe session → return 410 so the client can
    //       restart checkout with a new key (new checkout session → new idempKey).
    //     • DB record exists but stripeSessionId is null → Stripe creation never
    //       completed; treat the same as expired: return 410.
    //     • No DB record → proceed to create one.
    //  2. Persist the cart row before creating a Stripe session and put its ID
    //     in Stripe metadata. A paid session can therefore always be recovered
    //     by the webhook even if the later session-ID update is interrupted.
    //  3. If Stripe creation itself fails, remove that pending row so the buyer
    //     can retry with the same idempotency key.

    if (hasKey) {
      const [existingCS] = await db
        .select({
          id:              checkoutSessions.id,
          stripeSessionId: checkoutSessions.stripeSessionId,
          loyaltyToken:    checkoutSessions.loyaltyToken,
          threadCashToken: checkoutSessions.threadCashToken,
        })
        .from(checkoutSessions)
        .where(eq(checkoutSessions.clientIdempotencyKey, clientIdempotencyKey))
        .limit(1);

      if (existingCS) {
        if (!existingCS.stripeSessionId) {
          // Stripe may have accepted the request just before a process/network
          // interruption. Find its durable csRef before deciding the pending
          // row can be safely released.
          let startingAfter: string | undefined;
          let recovered: any;
          do {
            const page = await stripe.checkout.sessions.list({
              limit: 100,
              ...(startingAfter ? { starting_after: startingAfter } : {}),
            });
            recovered = page.data.find(session => session.metadata?.["csRef"] === existingCS.id);
            startingAfter = page.has_more ? page.data.at(-1)?.id : undefined;
          } while (!recovered && startingAfter);
          if (recovered) {
            await db
              .update(checkoutSessions)
              .set({ stripeSessionId: recovered.id })
              .where(eq(checkoutSessions.id, existingCS.id));
            res.json({ sessionId: recovered.id, url: recovered.url });
            return;
          }
          // Preserve ambiguous requests and their reward reservation. A lost
          // Stripe response must never turn a live discounted payment into an
          // unrecoverable order.
          res.status(409).json({
            error: "Your checkout is still being reconciled. Please try again shortly.",
            code: "SESSION_PENDING",
          });
          return;
        }

        // Retrieve the Stripe session to get current status and URL
        let existingStripeSession: any;
        try {
          existingStripeSession = await stripe.checkout.sessions.retrieve(existingCS.stripeSessionId);
        } catch {
          // Stripe retrieve failed — treat as expired to allow a clean retry
          res.status(410).json({
            error: "Could not retrieve your checkout session. Please retry.",
            code: "SESSION_RETRIEVE_FAILED",
          });
          return;
        }

        if (existingStripeSession.status === "open") {
          // Safe to return immediately — buyer hasn't paid yet
          res.json({ sessionId: existingCS.stripeSessionId, url: existingStripeSession.url });
          return;
        }

        if (
          existingStripeSession.payment_status === "paid" ||
          existingStripeSession.status === "complete"
        ) {
          // Already paid — let client proceed to verifySession (webhook may be delayed)
          res.json({
            sessionId: existingCS.stripeSessionId,
            url: existingStripeSession.url ?? "",
          });
          return;
        }

        // Expired or cancelled — buyer must restart checkout with a new key.
        // Its stock hold goes back now rather than waiting for the sweep.
        await db.transaction((tx) => releaseStockReservation(tx, existingCS.id));
        if (existingCS.loyaltyToken) {
          await db.transaction((tx) => releaseLoyaltyRedemption(
            tx,
            buyerId,
            existingCS.loyaltyToken!,
            existingCS.id,
          ));
        }
        if (existingCS.threadCashToken) {
          await releaseThreadCashRedemption(db, buyerId, existingCS.threadCashToken, existingCS.id);
        }
        res.status(410).json({
          error: "Your checkout session expired. Please review your cart and try again.",
          code: "SESSION_EXPIRED",
        });
        return;
      }
    }

    // Use one Stripe Customer per authenticated buyer so Checkout can show
    // cards saved from earlier purchases and attach the next card for reuse.
    const stripeCustomerId = await ensureStripeCustomer(
      stripe,
      buyerId,
      normalizedContactEmail || undefined,
      validatedShipping,
      normalizedContactPhone,
    );

    // ── Fees (lib/money/fees.ts) ──────────────────────────────────────────
    // In-stock: application fee = 5% of merchandise + shipping + Stripe processing
    // estimate, withheld by Stripe. Held preorders: the exact split is made
    // from Stripe's real fee when the payment is confirmed.
    const subtotalCents = cartItems.reduce(
      (sum, item) => sum + item.priceCents * item.quantity,
      0,
    );
    // ── Bundles (lib/money/bundlePricing.ts): the bundle price comes off
    // first; the promo code then applies to what is left. Folded into the
    // one combined Stripe coupon below, so Stripe Tax taxes the discounted
    // amount and the charged total matches the server's.
    let bundlePricing: Awaited<ReturnType<typeof priceGroupBundles>>;
    try {
      bundlePricing = await priceGroupBundles({
        sellerId,
        lines: cartItems.map((item, index) => ({
          variantId: item.variantId,
          productId: items[index].productId,
          quantity: item.quantity,
          priceCents: item.priceCents,
          bundleId: typeof items[index].bundleId === "string" ? items[index].bundleId : null,
        })),
      });
    } catch (bundleError) {
      if (bundleError instanceof BundlePricingError) {
        res.status(400).json({ error: bundleError.message, code: bundleError.code, ...bundleError.details });
        return;
      }
      throw bundleError;
    }
    cartItems.forEach((item, index) => {
      const bundleId = bundlePricing.lineBundleId[index];
      if (bundleId) item.bundleId = bundleId;
    });
    const bundleDiscountCents = bundlePricing.bundleDiscountCents;
    const afterBundlesCents = subtotalCents - bundleDiscountCents;
    // Prefer the seller's worldwide shipping zones; fall back to the legacy
    // single flat-rate row when they have no zones configured yet. This only
    // decides the shipping line item amount below — Stripe payment-intent
    // construction and the seller's payout amount are unaffected by which
    // path priced it.
    // Account reach "United States only" (lib/sellerAccountScope.ts).
    if (await sellerScopeRefusesDestination(sellerId, validatedShipping.country)) {
      res.status(400).json({ error: "This seller does not ship to the selected destination" });
      return;
    }
    const sellerZoneRows = await db.select().from(shippingZones)
      .where(and(eq(shippingZones.sellerId, sellerId), eq(shippingZones.active, true)));
    let shippingCents = 0;
    let shippingLineName = "Shipping";
    let zoneDutiesHandling: string | null = null; // intl #109
    let sellerHomeCountry = "US";
    if (sellerZoneRows.length > 0) {
      const [sellerHome] = await db.select({ country: users.sellerShipFromCountry }).from(users)
        .where(eq(users.clerkId, sellerId)).limit(1);
      const weightTierRows: ShippingZoneWeightTierRow[] = [];
      for (const z of sellerZoneRows) {
        if (z.pricingModel !== "weight_tiered") continue;
        const rows = await db.select().from(shippingZoneWeightTiers).where(eq(shippingZoneWeightTiers.zoneId, z.id));
        weightTierRows.push(...rows);
      }
      // Intl #108: live carrier quote for a 'calculated' zone when SHIPPO_LIVE_RATES_ENABLED (flat rate otherwise).
      const resolved = await resolveWithLiveRates(resolveShippingForDestination({
        zones: sellerZoneRows as unknown as ShippingZoneRow[],
        weightTiers: weightTierRows,
        destinationCountry: validatedShipping.country,
        sellerHomeCountry: sellerHome?.country ?? "US",
        subtotalCents: afterBundlesCents,
        weightGrams: cartWeightGrams,
      }), {
        sellerId: sellerId, zones: sellerZoneRows as unknown as ShippingZoneRow[], shipFromCountry: sellerHome?.country ?? "US",
        destination: { country: validatedShipping.country, postalCode: validatedShipping.zip, city: validatedShipping.city, state: validatedShipping.state, street: validatedShipping.street },
        weightGrams: cartWeightGrams, subtotalCents: subtotalCents,
      });
      if (resolved.unavailable) {
        res.status(400).json({ error: "This seller does not ship to the selected destination" });
        return;
      }
      shippingCents = resolved.shippingCents;
      shippingLineName = resolved.zoneName ? `Shipping (${resolved.zoneName})` : "Shipping";
      zoneDutiesHandling = resolved.dutiesHandling;
      sellerHomeCountry = sellerHome?.country ?? "US";
    } else {
      const [configuredShippingRate] = await db
        .select()
        .from(shippingRates)
        .where(and(eq(shippingRates.sellerId, sellerId), eq(shippingRates.active, true)))
        .limit(1);
      // No rate configured → the standard rate (lib/defaultShipping.ts), not free.
      ({ cents: shippingCents, name: shippingLineName } = flatRateShipping(configuredShippingRate, afterBundlesCents));
    }
    // Taxes & duties switches: on unless the seller explicitly turned them off.
    const taxSwitches = await loadSellerTaxSwitches(sellerId);
    if (shippingCents > 0) {
      lineItems.push({
        price_data: {
          currency: "usd",
          unit_amount: shippingCents,
          tax_behavior: "exclusive",
          product_data: shippingProductData(shippingLineName, taxSwitches),
        },
        quantity: 1,
      });
    }
    // ── Intl #109: DDP duties as their own line (0 unless
    // DUTIES_AT_CHECKOUT_ENABLED and the seller's zone is DDP). This route
    // also serves the in-app fallbacks (preorder, loyalty, Thread Cash), so
    // none of them can charge a DDP order without duties.
    let dutiesQuote: { dutiesCents: number; quoteId: string | null } = { dutiesCents: 0, quoteId: null };
    try {
      dutiesQuote = await hostedCheckoutDuties({
        dutiesHandling: zoneDutiesHandling, shipFromCountry: sellerHomeCountry,
        destination: validatedShipping, items: cartItems, shippingCents,
      });
    } catch (err) {
      if (err instanceof DutiesUnavailableError) {
        res.status(409).json(DUTIES_UNAVAILABLE_RESPONSE);
        return;
      }
      throw err;
    }
    if (dutiesQuote.dutiesCents > 0) lineItems.push(dutiesLineItem(dutiesQuote.dutiesCents));
    // ── Discount code (validated fresh at charge time — never trusts the
    // client's earlier /cart/validate check) ──────────────────────────────
    let discountApplication: Awaited<ReturnType<typeof validateDiscountCode>> | null = null;
    if (typeof discountCode === "string" && discountCode.trim()) {
      try {
        discountApplication = await validateDiscountCode({
          sellerId,
          code: discountCode,
          customerKey: buyerId,
          cartSubtotalCents: afterBundlesCents,
          lines: linesAfterBundles(discountLines, bundlePricing.lineDiscountCents),
          liveStreamId: typeof liveStreamId === "string" ? liveStreamId : null,
        });
      } catch (err) {
        if (err instanceof DiscountValidationError) {
          res.status(400).json({ error: err.message, code: err.code, ...err.details });
          return;
        }
        throw err;
      }
    }
    const discountShippingCents = discountApplication?.freeShipping ? 0 : shippingCents;
    const discountCodeAmountCents = discountApplication
      ? Math.min(discountApplication.appliedAmountCents + (shippingCents - discountShippingCents), afterBundlesCents + shippingCents)
      : 0;

    // Already net of bundle savings, so loyalty, Thread Cash and the fee
    // basis below all start from what the buyer pays for the bundle.
    const totalBeforeLoyaltyDiscountCents = afterBundlesCents + shippingCents;
    const normalizedLoyaltyToken =
      typeof loyaltyToken === "string" && loyaltyToken.trim()
        ? loyaltyToken.trim().toUpperCase()
        : null;
    let loyaltyRedemption: { token: string; discountCents: number } | null = null;

    if (normalizedLoyaltyToken) {
      const reservationId = `checkout:${crypto.randomUUID()}`;
      // Points must leave a balance after the seller's discount code too:
      // both go into one Stripe coupon, and a coupon larger than the order
      // would record (and top the seller up for) points that were never
      // actually taken off the charge.
      const reserved = await reserveLoyaltyRedemption(
        buyerId,
        normalizedLoyaltyToken,
        reservationId,
        totalBeforeLoyaltyDiscountCents - discountCodeAmountCents,
      );
      loyaltyReservation = { buyerId, token: reserved.token, reservationId };
      loyaltyRedemption = {
        token: reserved.token,
        discountCents: reserved.discountCents,
      };
    }

    // Discounts before Thread Cash (loyalty points + the seller's discount
    // code). Only the discount code is seller-funded and reduces the fee basis:
    // loyalty points are Brandthread's own program (BT-066) and, like Thread
    // Cash, never shrink the fee basis or the seller's payout.
    const combinedDiscountCents = (loyaltyRedemption?.discountCents ?? 0) + discountCodeAmountCents;

    // ── Thread Cash reservation ────────────────────────────────────────────
    // Attaches the buyer's already-redeemed Thread Cash token (see POST
    // /api/thread-cash/redeem) to this one checkout attempt. The amount was
    // fixed when the buyer redeemed it; this only verifies it is still valid,
    // unused, and leaves the card charge at or above Stripe's minimum.
    let threadCashRedemption: { token: string; discountCents: number } | null = null;
    if (normalizedThreadCashToken) {
      const config = await getThreadCashConfig();
      const remainingAfterOtherDiscounts = Math.max(0, totalBeforeLoyaltyDiscountCents - combinedDiscountCents);
      try {
        const reservationId = `checkout:${crypto.randomUUID()}`;
        const reserve = () => reserveThreadCashRedemption(
          buyerId,
          normalizedThreadCashToken,
          reservationId,
          config.maxRedemptionPerOrderCents != null
            ? Math.min(remainingAfterOtherDiscounts, config.maxRedemptionPerOrderCents + STRIPE_MIN_CARD_CHARGE_CENTS)
            : remainingAfterOtherDiscounts,
          STRIPE_MIN_CARD_CHARGE_CENTS,
        );
        let reserved: Awaited<ReturnType<typeof reserve>>;
        try {
          reserved = await reserve();
        } catch (reserveError) {
          // Item 109: the buyer changed their order after closing Stripe's
          // page, so this is a new checkout and the token is still held by
          // the abandoned, unpaid one. Expire that one and release the token
          // (never a paid one: see checkoutRelease.ts), then reserve again.
          if (!(reserveError instanceof ThreadCashError) || reserveError.code !== "THREAD_CASH_TOKEN_RESERVED") throw reserveError;
          await releaseThreadCashFromAbandonedCheckout(stripe, buyerId, normalizedThreadCashToken);
          reserved = await reserve();
        }
        threadCashReservation = { buyerId, token: reserved.token, reservationId };
        threadCashRedemption = { token: reserved.token, discountCents: reserved.discountCents };
      } catch (err) {
        if (err instanceof ThreadCashError) {
          res.status(err.status).json({ error: publicErrorMessage(err.status, err), code: err.code });
          return;
        }
        throw err;
      }
    }
    // What the buyer's Stripe charge is discounted by (loyalty + discount
    // code + Thread Cash). Only the discount code feeds the fee basis below —
    // Thread Cash and loyalty points must never shrink the platform fee or the
    // seller's payout, since Brandthread (not the seller) funds them. The gap
    // this creates is topped up by supplemental Stripe transfers
    // (lib/threadCash/checkoutTopup.ts, lib/money/loyaltyTopup.ts) — see
    // docs/payments/thread-cash-checkout-todo.md.
    const stripeChargeDiscountCents = combinedDiscountCents + (threadCashRedemption?.discountCents ?? 0) + bundleDiscountCents;

    // Persist the checkout before Stripe is contacted. Its ID is included in
    // the initial Stripe metadata, so a paid session is always reconstructable
    // by the webhook even if the later session-ID write is interrupted.
    const platformFeeBps = await resolveSellerPlatformFeeBps(sellerId);
    const money = paymentIntentMoney({
      plan: chargePlan,
      sellerStripeAccountId: seller.stripeAccountId,
      ...checkoutFeeBasis({
        subtotalCents: afterBundlesCents,
        totalBeforeDiscountsCents: totalBeforeLoyaltyDiscountCents,
        sellerDiscountCents: discountCodeAmountCents,
      }),
      shippingCents,
      platformFeeBps,
    });
    capApplicationFee(money.paymentIntentData, subtotalCents + shippingCents - stripeChargeDiscountCents);
    // Bought from a live (the stream id, or a cart line's live source):
    // kept only if the stream is this seller's (or they co-hosted it) and
    // is live or just ended — otherwise silently dropped.
    const sourceLiveStreamId = await resolveLiveAttribution(
      liveStreamId ?? liveStreamIdFromItems(items), sellerId,
    );
    const insertValues = {
      buyerId,
      sellerId,
      items: cartItems,
      stripeTaxLiability: taxSwitches.liability ?? "seller",
      chargeModel: money.chargeModel,
      dropId: chargePlan.dropId,
      platformFeeCents: money.platformFeeCents,
      platformFeeBps,
      processingFeeEstimateCents: money.processingFeeEstimateCents,
      ...(loyaltyRedemption ? {
        loyaltyToken: loyaltyRedemption.token,
        loyaltyDiscountCents: loyaltyRedemption.discountCents,
      } : {}),
      ...(discountApplication ? {
        discountCodeId: discountApplication.discount.id,
        discountCodeAmountCents: discountCodeAmountCents,
      } : {}),
      ...(threadCashRedemption ? {
        threadCashToken: threadCashRedemption.token,
        threadCashDiscountCents: threadCashRedemption.discountCents,
      } : {}),
      ...(bundleDiscountCents > 0 ? {
        bundleDiscountCents,
        bundleLines: bundlePricing.applied,
      } : {}),
      ...(validatedShipping ? { shippingAddress: validatedShipping } : {}),
      ...(hasKey ? { clientIdempotencyKey } : {}),
      ...(sourceLiveStreamId ? { sourceLiveStreamId } : {}),
      ...giftColumns(req.body.gift),
      ...(dutiesQuote.dutiesCents > 0 ? { dutiesCents: dutiesQuote.dutiesCents, dutiesQuoteId: dutiesQuote.quoteId } : {}),
    };
    // ── Claim the stock before Stripe can take a payment for it ──────────
    // The checkout row and its stock hold commit together. Two buyers racing
    // for the last unit serialize on the variant row (lib/stockReservation.ts
    // `reserveStockAtomic`): the second gets SOLD_OUT here, before any Stripe
    // session exists, so it can never be charged. The hold is committed by
    // the paid webhook, released by checkout.session.expired, or swept once
    // it outlives the session (lib/money/cartTransfers.ts).
    const claimedAt = new Date();
    let checkoutRecord: { id: string } | undefined;
    try {
      checkoutRecord = await db.transaction(async (tx) => {
        // A capped code is held for this checkout atomically with its row.
        if (discountApplication) {
          await reserveDiscountCapacity(tx, { discountCodeId: discountApplication.discount.id, customerKey: buyerId });
        }
        const [row] = await tx
          .insert(checkoutSessions)
          .values(insertValues)
          .returning({ id: checkoutSessions.id });
        for (const auctionId of auctionCheckoutIds) await recordAuctionCheckout(row.id, auctionId, buyerId, tx);
        await reserveStock(tx, row.id, cartItems.map((item) => ({
          variantId: item.variantId, quantity: item.quantity, productName: item.productName,
        })), { now: claimedAt, ttlMs: HOSTED_STOCK_RESERVATION_TTL_MS });
        return row;
      });
    } catch (insertError: any) {
      // Another identical request won the unique idempotency key while this one
      // was preparing checkout. Wait briefly for its Stripe session and reuse it.
      if (hasKey && insertError?.code === "23505") {
        if (loyaltyReservation) {
          await db.transaction((tx) => releaseLoyaltyRedemption(
            tx,
            loyaltyReservation!.buyerId,
            loyaltyReservation!.token,
            loyaltyReservation!.reservationId,
          ));
          loyaltyReservation = null;
        }
        if (threadCashReservation) {
          await releaseThreadCashRedemption(
            db,
            threadCashReservation.buyerId,
            threadCashReservation.token,
            threadCashReservation.reservationId,
          );
          threadCashReservation = null;
        }
        for (let attempt = 0; attempt < 30; attempt++) {
          const [winner] = await db
            .select({ stripeSessionId: checkoutSessions.stripeSessionId })
            .from(checkoutSessions)
            .where(eq(checkoutSessions.clientIdempotencyKey, clientIdempotencyKey))
            .limit(1);
          if (winner?.stripeSessionId) {
            const winnerSession = await stripe.checkout.sessions.retrieve(winner.stripeSessionId);
            res.json({ sessionId: winner.stripeSessionId, url: winnerSession.url });
            return;
          }
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        res.status(409).json({ error: "Checkout is still being prepared. Please try again." });
        return;
      }
      throw insertError;
    }
    if (!checkoutRecord) throw new Error("Could not create checkout record");
    const csId = checkoutRecord.id;
    checkoutRecordId = csId;
    await recordLiveCheckout({
      checkoutSessionId: csId, streamId: typeof liveStreamId === "string" ? liveStreamId : null, buyerId, sellerId,
    });

    if (loyaltyReservation) {
      await bindLoyaltyRedemptionToCheckout(
        loyaltyReservation.buyerId,
        loyaltyReservation.token,
        loyaltyReservation.reservationId,
        csId,
      );
      loyaltyReservation.reservationId = csId;
    }
    // Live auction win: the paid order closes the auction (lib/liveAuctions.ts).
    if (threadCashReservation) {
      await bindThreadCashRedemptionToCheckout(
        threadCashReservation.buyerId,
        threadCashReservation.token,
        threadCashReservation.reservationId,
        csId,
      );
      threadCashReservation.reservationId = csId;
    }

    // Loyalty points, a seller discount code, and Thread Cash are all
    // represented as ONE combined Stripe once-off coupon — Checkout Sessions
    // only accept a single `discounts` entry in payment mode. This keeps tax
    // and the buyer-facing Stripe total authoritative, unlike rewriting
    // individual line-item prices. (Thread Cash discounts the buyer's charge
    // here but never the fee basis above — see `stripeChargeDiscountCents`.)
    let combinedCouponId: string | undefined;
    if (stripeChargeDiscountCents > 0) {
      const nameParts = [
        ...bundlePricing.applied.map((bundle) => `Bundle: ${bundle.name}`),
        loyaltyRedemption ? "Brandthread rewards" : null,
        discountApplication ? discountApplication.discount.code : null,
        threadCashRedemption ? "Thread Cash" : null,
      ].filter((part): part is string => Boolean(part));
      const coupon = await stripe.coupons.create({
        amount_off: stripeChargeDiscountCents,
        currency: "usd",
        duration: "once",
        max_redemptions: 1,
        name: nameParts.join(" + ").slice(0, 40), // Stripe caps coupon names at 40 characters
      });
      combinedCouponId = coupon.id;
    }

    const validDropId = chargePlan.dropId;
    // Seller Checkout settings: the hosted page's language follows the store
    // language, and a "Guest checkout only" store never saves the card.
    const storeCheckout = (await loadSellerCheckoutSettings([sellerId])).get(sellerId);

    // ── Create Stripe Session after durable cart persistence ─────────────────
    // Held preorders use separate charges and transfers: the charge lands on
    // Brandthread's balance and each order is transferred to the seller when
    // it ships (lib/money/escrow.ts). In-stock orders use destination charges.
    stripeCreationStarted = true;
    const session = await stripe.checkout.sessions.create(
      {
        mode: "payment",
        line_items: lineItems,
        // Closes before the stock hold lapses, so a released unit can't be paid for.
        expires_at: Math.floor((claimedAt.valueOf() + HOSTED_CHECKOUT_SESSION_TTL_MS) / 1000),
        // Stripe remains the final authority for tax. This replaces the old
        // client-side state-rate table and keeps the charged tax aligned with
        // the seller's Stripe Tax configuration.
        automatic_tax: checkoutAutomaticTax(taxSwitches, seller.stripeAccountId),
        shipping_address_collection: {
          allowed_countries: [validatedShipping?.country ?? "US"],
        },
        customer_update: { shipping: "auto" },
        ...(combinedCouponId ? { discounts: [{ coupon: combinedCouponId }] } : {}),
        success_url: successUrl,
        cancel_url: cancelUrl,
        customer: stripeCustomerId,
        client_reference_id: buyerId,
        metadata: {
          csRef: csId,
          ...(validDropId ? { dropId: validDropId } : {}),
        },
        payment_intent_data: {
          ...money.paymentIntentData,
          metadata: {
            ...(money.paymentIntentData.metadata as Record<string, string>),
            buyerId,
            ...(validDropId ? { dropId: validDropId } : {}),
          },
          // Save the payment method to the buyer's Customer for future
          // off-session Checkout payments (not for "Guest checkout only" stores).
          ...(storeCheckout?.checkoutMode === "guest_only" ? {} : { setup_future_usage: "off_session" as const }),
        },
        ...(storeCheckout ? { locale: stripeCheckoutLocale(storeCheckout.storeLanguage) } : {}),
      },
      hasKey ? { idempotencyKey: `cs_${clientIdempotencyKey}` } : {},
    );
    stripeSessionCreated = true;

    await db
      .update(checkoutSessions)
      .set({ stripeSessionId: session.id })
      .where(eq(checkoutSessions.id, csId));

    res.json({ sessionId: session.id, url: session.url });
  } catch (err: any) {
    // A Stripe creation failure must not strand the token in a reservation. Once
    // Stripe has returned a session we deliberately retain it: that session is a
    // live discounted payment path and may still complete.
    if (!stripeCreationStarted) {
      try {
        await db.transaction(async (tx) => {
          if (loyaltyReservation) {
            await releaseLoyaltyRedemption(
              tx,
              loyaltyReservation.buyerId,
              loyaltyReservation.token,
              loyaltyReservation.reservationId,
            );
          }
          if (threadCashReservation) {
            await releaseThreadCashRedemption(
              tx,
              threadCashReservation.buyerId,
              threadCashReservation.token,
              threadCashReservation.reservationId,
            );
          }
          if (checkoutRecordId) {
            await tx.delete(checkoutSessions).where(eq(checkoutSessions.id, checkoutRecordId));
          }
        });
      } catch (releaseErr) {
        req.log.error({ err: releaseErr }, "Failed to clean up checkout reservation");
      }
    }
    // A concurrent request with the same checkout key may encounter the
    // winner's loyalty reservation before its Stripe session is persisted.
    // Reuse that session once available instead of surfacing a token conflict.
    if (
      err instanceof LoyaltyRedemptionError &&
      err.code === "LOYALTY_TOKEN_RESERVED" &&
      checkoutIdempotencyKey
    ) {
      try {
        const stripe = requireStripe();
        for (let attempt = 0; attempt < 30; attempt++) {
          const [winner] = await db
            .select({ stripeSessionId: checkoutSessions.stripeSessionId })
            .from(checkoutSessions)
            .where(eq(checkoutSessions.clientIdempotencyKey, checkoutIdempotencyKey))
            .limit(1);
          if (winner?.stripeSessionId) {
            const winnerSession = await stripe.checkout.sessions.retrieve(winner.stripeSessionId);
            res.json({ sessionId: winner.stripeSessionId, url: winnerSession.url });
            return;
          }
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      } catch (recoveryError) {
        req.log.error({ err: recoveryError }, "Failed to recover concurrent checkout request");
      }
    }
    if (err instanceof LoyaltyRedemptionError) {
      res.status(err.status).json({ error: publicErrorMessage(err.status, err), code: err.code });
      return;
    }
    if (err instanceof DiscountValidationError) {
      res.status(400).json({ error: err.message, code: err.code, ...err.details });
      return;
    }
    if (err instanceof StockReservationError) {
      res.status(409).json(soldOutResponse(err));
      return;
    }
    // Stripe card errors (e.g. card_declined) → 402 with a buyer-friendly message.
    // Raw Stripe strings must never reach the buyer UI.
    const isStripeCardError =
      err.type === "StripeCardError" ||
      err.code === "card_declined" ||
      err.decline_code != null;
    if (isStripeCardError) {
      res.status(402).json({
        error: mapStripeError(err),
        code: err.decline_code ?? err.code ?? "card_declined",
      });
      return;
    }
    const status = err.status ?? 500;
    if (status < 500) {
      res.status(status).json({ error: err.message });
    } else {
      req.log.error({ err }, "Failed to create checkout session");
      res.status(500).json({ error: "Failed to create checkout session" });
    }
  }
});

/**
 * GET /api/buyer/checkout/session/:sessionId
 * Verify payment status after Stripe redirects back.
 * Returns: { status, paymentStatus, orderId?, orderNumber? }
 */
router.get("/checkout/session/:sessionId", async (req, res) => {
  try {
    const stripe = requireStripe();
    const buyerId = (req as any).clerkUserId as string;
    const session = await stripe.checkout.sessions.retrieve(req.params.sessionId);

    if (session.client_reference_id !== buyerId) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    // Webhook may be slightly delayed — order may not exist yet
    const [order] = await db
      .select({ id: orders.id, orderNumber: orders.orderNumber, status: orders.status })
      .from(orders)
      .where(eq(orders.stripeCheckoutSessionId, req.params.sessionId))
      .limit(1);

    // If payment was not completed, try to surface a buyer-friendly decline reason
    // by inspecting the PaymentIntent's last_payment_error.
    let declineReason: string | null = null;
    const paymentIntentId = typeof session.payment_intent === "string"
      ? session.payment_intent
      : (session.payment_intent as { id?: string } | null | undefined)?.id;
    if (session.payment_status !== "paid" && paymentIntentId) {
      try {
        const pi = await stripe.paymentIntents.retrieve(
          paymentIntentId,
        );
        if (pi.last_payment_error) {
          declineReason = mapStripeError(pi.last_payment_error as any);
        }
      } catch {
        // Non-fatal — best-effort only; the buyer still sees the generic message
      }
    }

    res.json({
      status:        session.status,
      paymentStatus: session.payment_status,
      amountTotal:   session.amount_total ?? null,  // Stripe's authoritative charged amount in cents
      orderId:       order?.id ?? null,
      orderNumber:   order?.orderNumber ?? null,
      declineReason,
    });
  } catch (err: any) {
    const status = err.status ?? 500;
    if (status < 500) {
      res.status(status).json({ error: err.message });
    } else {
      req.log.error({ err }, "Failed to retrieve checkout session");
      res.status(500).json({ error: "Failed to retrieve session" });
    }
  }
});

// ─── Buyer Orders ─────────────────────────────────────────────────────────────

router.get("/orders", async (req, res) => {
  try {
    const buyerId = (req as any).clerkUserId as string;
    // Opt-in ?limit=&offset=; without params the app keeps getting a bare
    // array of the buyer's orders, newest first, capped generously.
    const page = parseListPage(req.query, { defaultLimit: 500, maxLimit: 500 });
    const fetched = await db
      .select({
        id:                      orders.id,
        orderNumber:             orders.orderNumber,
        ownerId:                 orders.ownerId,
        sellerDisplayName:       sellerNameSql,
        status:                  orders.status,
        totalCents:              orders.totalCents,
        subtotalCents:           orders.subtotalCents,
        shippingCents:           orders.shippingCents,
        trackingNumber:          orders.trackingNumber,
        carrier:                 orders.carrier,
        trackingStatus:          orders.trackingStatus,
        estimatedDelivery:       orders.estimatedDelivery,
        shippedAt:               orders.shippedAt,
        paidAt:                  orders.paidAt,
        shippingAddress:         orders.shippingAddress,
        stripePaymentIntentId:   orders.stripePaymentIntentId,
        taxCents:                orders.taxCents,
        dutiesCents:             orders.dutiesCents, // intl #109 (0 unless a DDP duties line was charged)
        discountAmountCents:     orders.discountAmountCents,
        threadCashAppliedCents:  orders.threadCashAppliedCents,
        cancellationReason:      orders.cancellationReason,
        createdAt:               orders.createdAt,
        // The seller's brand mark, same source as the buyer brand rails
        // (profile photo, then avatar). The order card falls back to it when
        // a line item has no photo.
        sellerProfileImageUrl:   users.profileImageUrl,
        sellerAvatarUrl:         users.avatarUrl,
        ...deliveryColumns,
      })
      .from(orders)
      .leftJoin(users, eq(users.clerkId, orders.ownerId))
      .where(eq(orders.buyerId, buyerId))
      .orderBy(desc(orders.createdAt), desc(orders.id))
      .limit(page.limit + 1)
      .offset(page.offset);
    const rows = finishListPage(res, page, fetched);
    // Item 55: every line (so "+N more" stays right) with a product
    // thumbnail on the first few, for the list card's thumbnail row.
    const thumbs = await loadOrderListThumbs(rows.map((row) => row.id));
    // The list carries the timeline and guarantee but not the scan history
    // (events are loaded with the order detail).
    res.json(rows.map(({ sellerProfileImageUrl, sellerAvatarUrl, ...row }) => ({
      ...row,
      sellerLogoUrl: sellerProfileImageUrl ?? sellerAvatarUrl ?? null,
      delivery: buildBuyerDelivery(row),
      items: thumbs.get(row.id)?.items ?? [],
      thumbnailUrl: thumbs.get(row.id)?.thumbnailUrl ?? null,
    })));
  } catch (err) {
    req.log.error({ err }, "Failed to fetch buyer orders");
    res.status(500).json({ error: "Failed to fetch orders" });
  }
});

router.get("/orders/:id", validateRequest({ params: uuidParamsSchema }), async (req, res) => {
  try {
    const buyerId = (req as any).clerkUserId as string;
    const [row] = await db
      .select({
        id:                      orders.id,
        orderNumber:             orders.orderNumber,
        ownerId:                 orders.ownerId,
        sellerDisplayName:       sellerNameSql,
        status:                  orders.status,
        totalCents:              orders.totalCents,
        subtotalCents:           orders.subtotalCents,
        shippingCents:           orders.shippingCents,
        trackingNumber:          orders.trackingNumber,
        carrier:                 orders.carrier,
        trackingStatus:          orders.trackingStatus,
        estimatedDelivery:       orders.estimatedDelivery,
        shippedAt:               orders.shippedAt,
        paidAt:                  orders.paidAt,
        shippingAddress:         orders.shippingAddress,
        stripePaymentIntentId:   orders.stripePaymentIntentId,
        taxCents:                orders.taxCents,
        dutiesCents:             orders.dutiesCents, // intl #109 (0 unless a DDP duties line was charged)
        discountAmountCents:     orders.discountAmountCents,
        threadCashAppliedCents:  orders.threadCashAppliedCents,
        cancellationReason:      orders.cancellationReason,
        cancellationNotes:       orders.cancellationNotes,
        createdAt:               orders.createdAt,
        sellerReturnPolicy:      users.returnPolicy,
        sellerCancelWindowHours: users.buyerCancelWindowHours,
        isGift:                  orders.isGift,
        giftTo:                  orders.giftTo,
        giftFrom:                orders.giftFrom,
        giftMessage:             orders.giftMessage,
        ...deliveryColumns,
      })
      .from(orders)
      .leftJoin(users, eq(users.clerkId, orders.ownerId))
      .where(and(eq(orders.id, req.params.id as string), eq(orders.buyerId, buyerId)))
      .limit(1);

    if (!row) {
      res.status(404).json({ error: "Order not found" });
      return;
    }

    const items = await withItemImages(await db
      .select()
      .from(orderItems)
      .where(eq(orderItems.orderId, row.id)));

    // Cancellation details are customer-visible only when the order is
    // cancelled and has a reason. Keep the notes behind the same boundary so
    // a private/internal note cannot be returned on its own.
    const isCustomerVisible =
      row.status === "cancelled" && Boolean(row.cancellationReason);
    res.json({
      ...row,
      cancellationReason: isCustomerVisible ? row.cancellationReason : null,
      cancellationNotes: isCustomerVisible ? row.cancellationNotes : null,
      isCustomerVisible,
      // When the buyer's self-cancel closes (seller-set window, else the
      // 21-day default); null once the order can't be cancelled by status.
      returnWindow: returnWindowForOrder(row, row.sellerReturnPolicy),
      buyerCancelDeadline: buyerCancelDeadline(row.status, row.createdAt, row.sellerCancelWindowHours),
      items,
      ...giftResponse(row),
      delivery: await loadBuyerDelivery(row.id, row),
    });
  } catch (err) {
    req.log.error({ err, orderId: req.params.id }, "Failed to fetch buyer order");
    res.status(500).json({ error: "Failed to fetch order" });
  }
});

// ─── Buyer Reorder ───────────────────────────────────────────────────────────
/**
 * POST /api/buyer/orders/:id/reorder
 * Re-resolves every line of one of the buyer's own past orders against the
 * CURRENT catalogue (price, stock, variant, product status). Read-only: the
 * client adds the `addable` lines to the cart itself. See lib/reorderResolver.
 */
router.post("/orders/:id/reorder", validateRequest({ params: uuidParamsSchema }), async (req, res) => {
  const id = req.params.id as string;
  try {
    const buyerId = (req as any).clerkUserId as string;
    const [order] = await db
      .select({ id: orders.id, ownerId: orders.ownerId })
      .from(orders)
      .where(and(eq(orders.id, id), eq(orders.buyerId, buyerId)))
      .limit(1);
    if (!order) {
      res.status(404).json({ error: "Order not found" });
      return;
    }

    const items = await withItemProductIds(await db
      .select()
      .from(orderItems)
      .where(eq(orderItems.orderId, order.id)));

    const productIds = new Set(items.map((i) => i.productId).filter((p): p is string => !!p));
    // Lines whose variant was deleted have no product id: look the product up
    // by title within the same seller so the line can still be re-matched.
    const orphanNames = [...new Set(items.filter((i) => !i.productId).map((i) => i.productName))];
    const filters = [];
    if (productIds.size > 0) filters.push(inArray(products.id, [...productIds]));
    if (orphanNames.length > 0) filters.push(and(eq(products.ownerId, order.ownerId), inArray(products.name, orphanNames)));
    const productFilter = filters.length > 0 ? or(...filters) : sql`false`;
    const productRows = await db
      .select({
        id: products.id, name: products.name, status: products.status,
        deletedAt: products.deletedAt, isPreOrder: products.isPreOrder,
      })
      .from(products)
      .where(productFilter);
    const variantRows = productRows.length > 0
      ? await db
          .select({
            id: productVariants.id, productId: productVariants.productId, size: productVariants.size,
            color: productVariants.color, sku: productVariants.sku,
            priceCents: productVariants.priceCents, stock: productVariants.stock,
          })
          .from(productVariants)
          .where(inArray(productVariants.productId, productRows.map((p) => p.id)))
      : [];

    const catalog = productRows.map((p) => ({
      ...p,
      variants: variantRows.filter((v) => v.productId === p.id),
    }));
    const result = resolveReorder(
      items.map((i) => ({
        variantId: i.variantId,
        productName: i.productName,
        variantLabel: i.variantLabel,
        quantity: i.quantity,
        priceCents: i.priceCents,
      })),
      catalog,
    );
    res.json(result);
  } catch (err) {
    req.log.error({ err, orderId: id }, "Failed to resolve reorder");
    res.status(500).json({ error: "Failed to prepare reorder" });
  }
});

// ─── Buyer confirms receipt ──────────────────────────────────────────────────
/**
 * POST /api/buyer/orders/:id/confirm-receipt
 * "I received it": delivery confirmed by the buyer (the other way an order
 * becomes delivered is the carrier). Ends the delivery guarantee for the
 * order and starts the seller's payout clock. Idempotent.
 */
router.post("/orders/:id/confirm-receipt", validateRequest({ params: uuidParamsSchema }), async (req, res) => {
  try {
    const buyerId = (req as any).clerkUserId as string;
    const [order] = await db.select().from(orders)
      .where(and(eq(orders.id, req.params.id as string), eq(orders.buyerId, buyerId))).limit(1);
    if (!order) { res.status(404).json({ error: "Order not found" }); return; }
    if (order.status === "cancelled" || order.status === "refund_pending") {
      res.status(409).json({ error: "This order was cancelled or refunded.", code: "ALREADY_REFUNDED" }); return;
    }
    const shipped = order.status === "shipped" || order.status === "delivered"
      || ["accepted", "in_transit", "out_for_delivery", "exception"].includes(order.trackingStatus ?? "");
    if (!shipped) {
      res.status(409).json({ error: "This order hasn't shipped yet.", code: "NOT_SHIPPED" }); return;
    }
    await recordDelivery({ orderId: order.id, source: "buyer" });
    const [fresh] = await db.select().from(orders).where(eq(orders.id, order.id)).limit(1);
    res.json({ delivery: await loadBuyerDelivery(order.id, fresh) });
  } catch (err) {
    req.log.error({ err, orderId: req.params.id }, "Failed to confirm receipt");
    res.status(500).json({ error: "Failed to confirm receipt" });
  }
});

// ─── Buyer Order Cancellation ────────────────────────────────────────────────
/**
 * POST /api/buyer/orders/:id/cancel
 * A buyer may cancel their own order through day 21 while it is still
 * pre-shipment. A preorder can only be cancelled while its drop is still
 * collecting orders (once the bulk order is being made, its money is spent).
 *
 * The refund runs through lib/money/refunds.ts: the order is parked in
 * refund_pending, Stripe refunds the buyer (and, for in-stock orders, pulls
 * the seller's share back), and only then is the order cancelled. We never
 * mark an order cancelled without a confirmed refund.
 */
router.post("/orders/:id/cancel", validateRequest({ params: uuidParamsSchema }), async (req, res) => {
  const id = req.params.id as string;
  try {
    const buyerId = (req as any).clerkUserId as string;
    const [order] = await db.select({
      id: orders.id,
      status: orders.status,
      orderNumber: orders.orderNumber,
      stripePaymentIntentId: orders.stripePaymentIntentId,
      refundedCents: orders.refundedCents,
    }).from(orders)
      .where(and(eq(orders.id, id), eq(orders.buyerId, buyerId)))
      .limit(1);
    if (!order) {
      res.status(404).json({ error: "Order not found", detail: "Order not found" });
      return;
    }
    if (order.status === "cancelled") {
      res.json({ cancelled: true, refunded: Boolean(order.stripePaymentIntentId), orderNumber: order.orderNumber });
      return;
    }

    const result = await refundOrder({
      orderId: id,
      reason: "buyer_cancelled",
      initiatedBy: buyerId,
      idempotencyKey: `buyer-cancel/${id}`,
      cancelOrder: {
        reason: "buyer_requested",
        notes: "Cancelled by buyer within the cancellation window.",
        restock: true,
      },
      precondition: async (locked, tx) => {
        if (locked.buyer_id !== buyerId) throw new RefundError("Order not found", 404, "ORDER_NOT_FOUND");
        const [seller] = await tx.select({ windowHours: users.buyerCancelWindowHours })
          .from(users).where(eq(users.clerkId, locked.owner_id)).limit(1);
        const eligibility = buyerCancellationEligibility(locked.status, locked.created_at, Date.now(), seller?.windowHours);
        if (eligibility.reason === "shipped_or_ineligible") {
          throw new RefundError(`Only pre-shipment orders can be cancelled. Current status: ${locked.status}.`, 409, "NOT_CANCELLABLE");
        }
        if (eligibility.reason === "window_expired") {
          throw new RefundError(
            seller?.windowHours
              ? "The seller's cancellation window for this order has closed. Contact the seller to request a cancellation."
              : "Orders can only be cancelled through day 21 after placement. Contact the seller to request a cancellation.",
            409, "WINDOW_EXPIRED",
          );
        }
        if (locked.charge_model === "held" && locked.drop_id) {
          const [drop] = await tx.select({ escrowState: drops.escrowState })
            .from(drops).where(eq(drops.id, locked.drop_id)).limit(1);
          if (drop?.escrowState !== "collecting") {
            throw new RefundError(
              "This preorder is already in production, so it can't be cancelled. Contact the seller for help.",
              409, "PREORDER_IN_PRODUCTION",
            );
          }
        }
      },
      onSucceeded: async (tx, { order: locked, refundId }) => {
        await reversePurchasePointsOnce({
          buyerId,
          orderId: id,
          referenceId: `${id}:refund:${refundId}`,
          requestedPoints: Math.floor(locked.total_cents / 100),
          note: `Purchase reward reversed after cancellation of order ${locked.order_number}`,
        }, tx);
      },
    });

    // Both sides get an Activity row for the same event, once (a retried
    // cancel reuses the idempotency key and comes back `duplicate`).
    if (!result.duplicate) {
      const [cancelled] = await db.select({ ownerId: orders.ownerId })
        .from(orders).where(eq(orders.id, id)).limit(1);
      void notifyBuyerOrderCancelled({
        buyerId, orderId: id, orderNumber: order.orderNumber,
        refundedCents: result.amountCents, reason: "buyer_cancelled",
      });
      if (cancelled?.ownerId) {
        void notifySellerOrderCancelledByBuyer({
          sellerId: cancelled.ownerId, buyerId, orderId: id,
          orderNumber: order.orderNumber, refundedCents: result.amountCents,
        });
      }
    }

    res.json({ cancelled: true, refunded: result.amountCents > 0, orderNumber: order.orderNumber });
  } catch (err: any) {
    if (err instanceof RefundError) {
      if (err.status === 404) {
        res.status(404).json({ error: "Order not found", detail: err.message });
        return;
      }
      if (err.status < 500) {
        res.status(err.status).json({ error: err.status >= 500 ? publicErrorMessage(err.status, err) : "Order cannot be cancelled", ...(err.status < 500 ? { detail: err.message } : {}), code: err.code });
        return;
      }
      req.log.error({ err, orderId: id }, "Refund failed for buyer cancellation");
      res.status(502).json({
        error: "Refund could not be processed. Please contact support to cancel this order.",
        code: err.code,
      });
      return;
    }
    req.log.error({ err, orderId: id }, "Failed to cancel buyer order");
    res.status(500).json({ error: "Failed to cancel order" });
  }
});

// ─── Seller Payment Status ────────────────────────────────────────────────────

/**
 * GET /api/buyer/seller-payment-status/:sellerId
 * Check whether a seller's Stripe Connect account is ready to accept payments.
 * Returns { ready: boolean, reason?: string }
 */
router.get("/seller-payment-status/:sellerId", async (req, res) => {
  try {
    const { sellerId } = req.params;

    const [seller] = await db
      .select({
        stripeAccountId:     users.stripeAccountId,
        stripeAccountStatus: users.stripeAccountStatus,
      })
      .from(users)
      .where(eq(users.clerkId, sellerId))
      .limit(1);

    if (!seller) {
      res.json({ ready: false, reason: "This seller's account could not be found." });
      return;
    }

    if (!seller.stripeAccountId) {
      res.json({ ready: false, reason: "This seller hasn't set up a payment account yet." });
      return;
    }

    if (seller.stripeAccountStatus !== "active") {
      const reason =
        seller.stripeAccountStatus === "restricted"
          ? "This seller's payment account is currently restricted."
          : "This seller's payment account isn't active yet.";
      res.json({ ready: false, reason });
      return;
    }

    res.json({ ready: true });
  } catch (err) {
    req.log.error({ err, sellerId: req.params.sellerId }, "Failed to verify seller payment status");
    res.status(500).json({ ready: false, reason: "Could not verify seller payment status." });
  }
});

export default router;

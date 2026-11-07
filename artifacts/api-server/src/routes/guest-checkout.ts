import { publicErrorMessage } from "../lib/apiError";
/**
 * Guest checkout deliberately has no Clerk middleware.  Its opaque access
 * token is an authorization capability for post-redirect status only; the DB
 * stores a SHA-256 digest, never the capability itself.
 */
import { sellerScopeRefusesDestination } from "../lib/sellerAccountScope";
import { loadSellerTaxSwitches, shippingProductData } from "../lib/sellerTaxSwitches";
import { effectiveUnitPrice } from "../lib/pricing/salesRuntime";
import { Router } from "express";
import crypto from "node:crypto";
import {
  db, checkoutSessions, orders, productVariants, products, users, shippingRates,
  shippingZones, shippingZoneWeightTiers,
} from "@workspace/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { mapStripeError, requireStripe } from "../lib/stripe";
import { resolveSellerPlatformFeeBps } from "../lib/planPerks";
import { CheckoutPlanError, paymentIntentMoney, resolveChargePlan, type ChargePlan } from "../lib/money/checkoutPlan";
import {
  HOSTED_CHECKOUT_SESSION_TTL_MS, HOSTED_STOCK_RESERVATION_TTL_MS, SOLD_OUT_CODE,
  StockReservationError, reserveStock, soldOutResponse,
} from "../lib/money/stockReservation";
import { getSellerVacationStatus } from "../lib/sellerAvailability";
import { loadSellerCheckoutSettings, stripeCheckoutLocale } from "../lib/sellerCheckoutSettings";
import { productsBeyondSellerPlan, SELLER_PLAN_LIMIT_CODE, SELLER_PLAN_LIMIT_MESSAGE } from "../lib/planGate";
import { resolveShippingForDestination, type ShippingZoneRow, type ShippingZoneWeightTierRow } from "../lib/shippingZones";
import { resolveWithLiveRates } from "../lib/intl/liveShippingRates";
import { DUTIES_UNAVAILABLE_RESPONSE, DutiesUnavailableError, dutiesLineItem, hostedCheckoutDuties } from "../lib/intl/duties";
import { z } from "@workspace/api-zod";
import { requestPrimitives, validateRequest } from "../middlewares/validateRequest";
import { recordCheckoutAttribution } from "../lib/growth/attribution";
import { BundlePricingError, linesAfterBundles } from "../lib/money/bundlePricing";
import { priceGroupBundles } from "../lib/money/bundleLoader";
import { DiscountValidationError, validateDiscountCode } from "../lib/discounts";
import {
  buildGuestCheckoutSessionParams, guestCustomerParams, guestDiscountCents,
} from "../lib/money/guestCheckoutSession";
import { giftColumns, giftSchema, moderateGift } from "../lib/giftOptions";
import { flatRateShipping } from "../lib/defaultShipping";

const router = Router();
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** SHA-256 of a guest access token: the only form the database keeps. */
export const tokenHash = (token: string) => crypto.createHash("sha256").update(token).digest("hex");
const guestTokenSecret = process.env.SESSION_SECRET;
const shippingAddressSchema = z.object({
  name: requestPrimitives.shortText.optional(),
  recipientName: requestPrimitives.shortText.optional(),
  street: requestPrimitives.shortText,
  line2: z.string().trim().max(160).nullable().optional(),
  city: requestPrimitives.shortText,
  state: requestPrimitives.shortText,
  zip: z.string().trim().min(2).max(20).optional(),
  postalCode: z.string().trim().min(2).max(20).optional(),
  country: z.string().trim().length(2).default("US"),
  phone: z.string().trim().regex(/^[0-9+(). -]{7,32}$/),
}).refine((value) => Boolean(value.name ?? value.recipientName), {
  message: "A recipient name is required",
  path: ["name"],
}).refine((value) => Boolean(value.zip ?? value.postalCode), {
  message: "A postal code is required",
  path: ["zip"],
});
const guestCheckoutSchema = z.object({
  items: z.array(z.object({
    productId: requestPrimitives.uuid,
    variantId: requestPrimitives.uuid,
    quantity: z.coerce.number().int().min(1).max(100),
    /** The bundle the buyer added this line with (priced server-side). */
    bundleId: requestPrimitives.uuid.nullable().optional(),
  })).min(1).max(100),
  successUrl: requestPrimitives.url,
  cancelUrl: requestPrimitives.url,
  contactEmail: requestPrimitives.email,
  contactPhone: z.string().trim().regex(/^[0-9+(). -]{7,32}$/),
  shippingAddress: shippingAddressSchema,
  clientIdempotencyKey: z.string().trim().min(8).max(160),
  dropId: requestPrimitives.uuid.nullable().optional(),
  /** This seller's discount code (BT-255), validated fresh here like the signed-in flow. */
  discountCode: z.string().trim().min(1).max(64).optional(),
  /** Live the guest is shopping from (live-only codes). */
  liveStreamId: z.string().uuid().nullable().optional(),
  // "embedded": Stripe's payment form mounts on the page that asked (the
  // store's own checkout page). Default "hosted" redirects to Stripe.
  uiMode: z.enum(["hosted", "embedded"]).optional(),
  gift: giftSchema.optional(),
}).passthrough();
const guestVerifyParamsSchema = z.object({ sessionId: requestPrimitives.id });
const guestVerifyBodySchema = z.object({
  guestAccessToken: z.string().min(32).max(512),
});

/**
 * The guest's capability for one checkout: HMAC(SESSION_SECRET, id). Also
 * used by the in-app guest payment (routes/checkout-intent.ts), keyed on
 * that cart's first checkout row.
 */
export function guestAccessToken(checkoutId: string): string {
  if (!guestTokenSecret) {
    throw Object.assign(new Error("Guest checkout is temporarily unavailable"), { status: 503 });
  }
  return crypto
    .createHmac("sha256", guestTokenSecret)
    .update(`guest-checkout:${checkoutId}`)
    .digest("base64url");
}

function text(value: unknown, field: string, required = true, max = 160): string | null {
  if (value == null && !required) return null;
  if (typeof value !== "string") throw Object.assign(new Error(`${field} must be a string`), { status: 400 });
  const valueClean = value.trim().replace(/\s+/g, " ");
  if (required && !valueClean) throw Object.assign(new Error(`${field} is required`), { status: 400 });
  if (valueClean.length > max) throw Object.assign(new Error(`${field} is too long`), { status: 400 });
  return valueClean || null;
}

function shipping(raw: any) {
  if (!raw || typeof raw !== "object") throw Object.assign(new Error("shippingAddress is required"), { status: 400 });
  const country = text(raw.country ?? "US", "shippingAddress.country", true, 2)!.toUpperCase();
  const zip = text(raw.zip ?? raw.postalCode, "shippingAddress.zip", true, 20)!.toUpperCase();
  if (!/^[A-Z]{2}$/.test(country) || !/^[A-Z0-9][A-Z0-9 -]{1,15}$/.test(zip)) {
    throw Object.assign(new Error("shippingAddress country or postal code is invalid"), { status: 400 });
  }
  return {
    name: text(raw.name ?? raw.recipientName, "shippingAddress.name", true)!,
    street: text(raw.street, "shippingAddress.street", true)!,
    line2: text(raw.line2, "shippingAddress.line2", false),
    city: text(raw.city, "shippingAddress.city", true)!,
    state: text(raw.state, "shippingAddress.state", true)!,
    zip, country,
    phone: text(raw.phone, "shippingAddress.phone", true, 32)!,
  };
}

router.post("/session", validateRequest({ body: guestCheckoutSchema }), async (req, res) => {
  let checkoutId: string | null = null;
  let stripeStarted = false;
  try {
    const stripe = requireStripe();
    const {
      items, successUrl, cancelUrl, contactEmail, contactPhone, shippingAddress, clientIdempotencyKey, dropId,
      discountCode, liveStreamId,
    } = req.body ?? {};
    const embedded = req.body?.uiMode === "embedded";
    const giftCheck = moderateGift(req.body?.gift);
    if (!giftCheck.ok) return res.status(422).json({ error: giftCheck.reason, code: "CONTENT_REJECTED" });
    const email = typeof contactEmail === "string" ? contactEmail.trim().toLowerCase() : "";
    if (!emailPattern.test(email)) return res.status(400).json({ error: "A valid contactEmail is required" });
    const phone = typeof contactPhone === "string" ? contactPhone.trim() : "";
    if (!/^[0-9+(). -]{7,32}$/.test(phone)) return res.status(400).json({ error: "A valid contactPhone is required" });
    if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: "items required" });
    if (typeof successUrl !== "string" || typeof cancelUrl !== "string" || !successUrl || !cancelUrl) {
      return res.status(400).json({ error: "successUrl and cancelUrl required" });
    }
    const shippingAddressValue = shipping(shippingAddress);
    const seen = new Set<string>();
    const cartItems: any[] = [];
    const lineItems: any[] = [];
    const discountLines: Array<{ productId: string; priceCents: number; quantity: number }> = [];
    let sellerId = "";
    // Tracked separately (not persisted on the checkout-session row) so it
    // can feed weight-tiered shipping zones without changing the shape of
    // the stored cart item snapshot.
    let cartWeightGrams = 0;

    // Batch-fetch every variant+product pair in one round trip instead of one
    // query per cart line (was: 1 query per item, O(N) round trips; now: 1
    // query total, O(1)). Pairing with the caller-declared productId is still
    // enforced in-memory below so a variantId cannot be claimed under the
    // wrong product.
    const requestedVariantIds = [...new Set(
      items.map((item: { variantId?: unknown }) => item?.variantId).filter((id): id is string => typeof id === "string"),
    )];
    const variantRows = requestedVariantIds.length > 0
      ? await db.select({
          variantId: productVariants.id, productId: productVariants.productId,
          priceCents: productVariants.priceCents, stock: productVariants.stock,
          size: productVariants.size, color: productVariants.color, productName: products.name,
          images: products.images, sellerId: products.ownerId, status: products.status,
          weightGrams: productVariants.weightGrams,
        }).from(productVariants).innerJoin(products, eq(products.id, productVariants.productId))
          .where(and(inArray(productVariants.id, requestedVariantIds), isNull(products.deletedAt)))
      : [];
    const variantById = new Map(variantRows.map((row) => [row.variantId, row]));

    for (let i = 0; i < items.length; i++) {
      const item = items[i] ?? {};
      if (typeof item.variantId !== "string" || seen.has(item.variantId)) {
        return res.status(400).json({ error: "Duplicate or invalid variantId" });
      }
      seen.add(item.variantId);
      const quantity = Number(item.quantity);
      if (!Number.isInteger(quantity) || quantity < 1) return res.status(400).json({ error: `Item ${i}: quantity must be >= 1` });
      const variant = variantById.get(item.variantId);
      if (!variant || variant.productId !== item.productId) return res.status(404).json({ error: `Variant ${item.variantId} not found` });
      if (variant.status !== "active") return res.status(400).json({ error: `${variant.productName} is unavailable or out of stock` });
      if (variant.stock < quantity) {
        return res.status(409).json({
          error: `${variant.productName} just sold out`, code: SOLD_OUT_CODE, variantId: variant.variantId, productName: variant.productName,
        });
      }
      if (sellerId && sellerId !== variant.sellerId) return res.status(400).json({ error: "All items must belong to the same seller" });
      sellerId = variant.sellerId;
      variant.priceCents = (await effectiveUnitPrice({ productId: variant.productId, sellerId: variant.sellerId, priceCents: variant.priceCents })).priceCents;
      const variantLabel = [variant.size, variant.color].filter(Boolean).join(" / ");
      cartItems.push({ variantId: variant.variantId, productName: variant.productName, variantLabel, quantity, priceCents: variant.priceCents });
      discountLines.push({ productId: variant.productId, priceCents: variant.priceCents, quantity });
      cartWeightGrams += (variant.weightGrams ?? 0) * quantity;
      lineItems.push({ price_data: { currency: "usd", unit_amount: variant.priceCents, tax_behavior: "exclusive", product_data: {
        name: variant.productName, ...(variantLabel ? { description: variantLabel } : {}),
        ...(Array.isArray(variant.images) && variant.images[0] ? { images: [variant.images[0]] } : {}),
      } }, quantity });
    }
    const [seller] = await db.select({ stripeAccountId: users.stripeAccountId, stripeAccountStatus: users.stripeAccountStatus })
      .from(users).where(eq(users.clerkId, sellerId)).limit(1);
    const vacation = await getSellerVacationStatus(sellerId);
    if (vacation.active) {
      return res.status(409).json({
        error: vacation.message,
        code: "SELLER_ON_VACATION",
        vacationUntil: vacation.until?.toISOString() ?? null,
      });
    }
    if ((await productsBeyondSellerPlan(sellerId, items.map((item: { productId: string }) => item.productId))).length > 0) {
      return res.status(409).json({ error: SELLER_PLAN_LIMIT_MESSAGE, code: SELLER_PLAN_LIMIT_CODE });
    }
    if (!seller?.stripeAccountId || seller.stripeAccountStatus !== "active") {
      return res.status(400).json({ error: "Seller payment account is not active. Please try again later." });
    }
    // The seller's Checkout settings: "Accounts required" turns guest checkout off.
    const checkoutSettings = (await loadSellerCheckoutSettings([sellerId])).get(sellerId);
    if (checkoutSettings?.checkoutMode === "accounts_required") {
      return res.status(403).json({
        error: "This shop asks buyers to sign in to check out. Sign in or create an account to continue.",
        code: "ACCOUNT_REQUIRED",
      });
    }
    let chargePlan: ChargePlan;
    try {
      chargePlan = await resolveChargePlan({
        productIds: items.map((item: { productId: string }) => item.productId),
        sellerId,
        clientDropId: typeof dropId === "string" && dropId.trim() ? dropId.trim() : null,
      });
    } catch (planError) {
      if (planError instanceof CheckoutPlanError) {
        return res.status(planError.status).json({ error: publicErrorMessage(planError.status, planError), code: planError.code });
      }
      throw planError;
    }
    const key = typeof clientIdempotencyKey === "string" && clientIdempotencyKey.trim() ? clientIdempotencyKey.trim() : null;
    if (key) {
      const [existing] = await db.select().from(checkoutSessions).where(eq(checkoutSessions.clientIdempotencyKey, key)).limit(1);
      if (existing) {
        // Never let a key from an authenticated checkout reveal its session.
        if (existing.buyerId || existing.guestEmail !== email || !existing.stripeSessionId) return res.status(409).json({ error: "Checkout idempotency key cannot be reused" });
        const accessToken = guestAccessToken(existing.id);
        if (tokenHash(accessToken) !== existing.guestAccessTokenHash) {
          return res.status(409).json({ error: "Checkout idempotency key cannot be reused" });
        }
        const stripeSession = await stripe.checkout.sessions.retrieve(existing.stripeSessionId);
        return res.json({
          sessionId: existing.stripeSessionId, url: stripeSession.url, guestAccessToken: accessToken,
          ...(stripeSession.client_secret ? { clientSecret: stripeSession.client_secret } : {}),
        });
      }
    }
    const subtotalCents = cartItems.reduce((n, item) => n + item.priceCents * item.quantity, 0);
    // Bundles (lib/money/bundlePricing.ts) — the same savings a signed-in
    // buyer gets, applied as a Stripe coupon so tax is on the discounted amount.
    let bundlePricing: Awaited<ReturnType<typeof priceGroupBundles>>;
    try {
      bundlePricing = await priceGroupBundles({
        sellerId,
        lines: cartItems.map((item, index) => ({
          variantId: item.variantId, productId: items[index].productId, quantity: item.quantity,
          priceCents: item.priceCents, bundleId: typeof items[index].bundleId === "string" ? items[index].bundleId : null,
        })),
      });
    } catch (bundleError) {
      if (bundleError instanceof BundlePricingError) {
        return res.status(400).json({ error: bundleError.message, code: bundleError.code });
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
    // single flat-rate row (shippingRates) when they have no zones configured
    // yet, so existing sellers keep working unchanged. This only decides the
    // shipping line item amount — Stripe payment-intent construction and the
    // seller's payout amount below are unaffected by which path priced it.
    // Account reach "United States only" (lib/sellerAccountScope.ts).
    if (await sellerScopeRefusesDestination(sellerId, shippingAddressValue.country)) {
      return res.status(400).json({ error: "This seller does not ship to the selected destination" });
    }
    const zoneRows = await db.select().from(shippingZones)
      .where(and(eq(shippingZones.sellerId, sellerId), eq(shippingZones.active, true)));
    let shippingCents = 0;
    let shippingLineName = "Shipping";
    let zoneDutiesHandling: string | null = null; // intl #109
    let sellerHomeCountry = "US";
    if (zoneRows.length > 0) {
      const [sellerRow] = await db.select({ country: users.sellerShipFromCountry }).from(users).where(eq(users.clerkId, sellerId)).limit(1);
      const weightTierRows: ShippingZoneWeightTierRow[] = [];
      for (const z of zoneRows) {
        if (z.pricingModel !== "weight_tiered") continue;
        const rows = await db.select().from(shippingZoneWeightTiers).where(eq(shippingZoneWeightTiers.zoneId, z.id));
        weightTierRows.push(...rows);
      }
      // Intl #108: live carrier quote for a 'calculated' zone when SHIPPO_LIVE_RATES_ENABLED (flat rate otherwise).
      const resolved = await resolveWithLiveRates(resolveShippingForDestination({
        zones: zoneRows as unknown as ShippingZoneRow[],
        weightTiers: weightTierRows,
        destinationCountry: shippingAddressValue.country,
        sellerHomeCountry: sellerRow?.country ?? "US",
        subtotalCents: afterBundlesCents,
        weightGrams: cartWeightGrams,
      }), {
        sellerId: sellerId, zones: zoneRows as unknown as ShippingZoneRow[], shipFromCountry: sellerRow?.country ?? "US",
        destination: { country: shippingAddressValue.country, postalCode: shippingAddressValue.zip, city: shippingAddressValue.city, state: shippingAddressValue.state, street: shippingAddressValue.street },
        weightGrams: cartWeightGrams, subtotalCents: subtotalCents,
      });
      if (resolved.unavailable) {
        return res.status(400).json({ error: "This seller does not ship to the selected destination" });
      }
      shippingCents = resolved.shippingCents;
      shippingLineName = resolved.zoneName ? `Shipping (${resolved.zoneName})` : "Shipping";
      zoneDutiesHandling = resolved.dutiesHandling;
      sellerHomeCountry = sellerRow?.country ?? "US";
    } else {
      const [rate] = await db.select().from(shippingRates).where(and(eq(shippingRates.sellerId, sellerId), eq(shippingRates.active, true))).limit(1);
      // No rate configured → the standard rate (lib/defaultShipping.ts), not
      // free — same as the signed-in checkout, so a guest order never leaves
      // the seller paying the label.
      ({ cents: shippingCents, name: shippingLineName } = flatRateShipping(rate, afterBundlesCents));
    }
    // Taxes & duties switches: on unless the seller explicitly turned them off.
    const taxSwitches = await loadSellerTaxSwitches(sellerId);
    if (shippingCents) lineItems.push({ price_data: {
      currency: "usd",
      unit_amount: shippingCents,
      tax_behavior: "exclusive",
      product_data: shippingProductData(shippingLineName, taxSwitches),
    }, quantity: 1 });
    // ── Discount code (BT-255): validated fresh, with the same rules and the
    // same per-customer key ("guest:<email>") the order webhook records. Like
    // the signed-in flow (routes/buyer.ts, lib/money/cartCheckout.ts) it sees
    // the cart after bundle savings, so a code never discounts money the
    // bundle already took off.
    let discountApplication: Awaited<ReturnType<typeof validateDiscountCode>> | null = null;
    if (typeof discountCode === "string" && discountCode.trim()) {
      try {
        discountApplication = await validateDiscountCode({
          sellerId,
          code: discountCode,
          customerKey: `guest:${email}`,
          cartSubtotalCents: afterBundlesCents,
          lines: linesAfterBundles(discountLines, bundlePricing.lineDiscountCents),
          liveStreamId: typeof liveStreamId === "string" ? liveStreamId : null,
        });
      } catch (err) {
        if (err instanceof DiscountValidationError) {
          return void res.status(400).json({ error: err.message, code: err.code, ...err.details });
        }
        throw err;
      }
    }
    const discountCodeAmountCents = discountApplication
      ? guestDiscountCents({
        appliedAmountCents: discountApplication.appliedAmountCents,
        freeShipping: discountApplication.freeShipping,
        subtotalCents: afterBundlesCents,
        shippingCents,
      })
      : 0;

    // Intl #109: DDP duties as their own line (0 unless DUTIES_AT_CHECKOUT_ENABLED and the zone is DDP).
    let dutiesQuote: { dutiesCents: number; quoteId: string | null } = { dutiesCents: 0, quoteId: null };
    try {
      dutiesQuote = await hostedCheckoutDuties({
        dutiesHandling: zoneDutiesHandling, shipFromCountry: sellerHomeCountry,
        destination: shippingAddressValue, items: cartItems, shippingCents,
      });
    } catch (err) {
      if (err instanceof DutiesUnavailableError) return void res.status(409).json(DUTIES_UNAVAILABLE_RESPONSE);
      throw err;
    }
    if (dutiesQuote.dutiesCents > 0) lineItems.push(dutiesLineItem(dutiesQuote.dutiesCents));
    const platformFeeBps = await resolveSellerPlatformFeeBps(sellerId);
    // A seller's discount code lowers the fee basis, as on the signed-in flow.
    const money = paymentIntentMoney({
      plan: chargePlan,
      sellerStripeAccountId: seller.stripeAccountId,
      merchandiseCents: Math.max(0, afterBundlesCents - discountCodeAmountCents),
      shippingCents,
      preTaxTotalCents: Math.max(0, afterBundlesCents + shippingCents - discountCodeAmountCents),
      platformFeeBps,
    });
    const checkoutIdValue = crypto.randomUUID();
    const accessToken = guestAccessToken(checkoutIdValue);
    // Claim the stock with the checkout row, before Stripe can charge for it —
    // see the matching block in routes/buyer.ts.
    const claimedAt = new Date();
    let checkout: { id: string };
    try {
      checkout = await db.transaction(async (tx) => {
        const [row] = await tx.insert(checkoutSessions).values({
        id: checkoutIdValue,
        buyerId: null, guestEmail: email, guestAccessTokenHash: tokenHash(accessToken), sellerId, items: cartItems,
        stripeTaxLiability: taxSwitches.liability ?? "seller",
        shippingAddress: shippingAddressValue, ...(key ? { clientIdempotencyKey: key } : {}),
        chargeModel: money.chargeModel,
        dropId: chargePlan.dropId,
        platformFeeCents: money.platformFeeCents,
        platformFeeBps,
        processingFeeEstimateCents: money.processingFeeEstimateCents,
        ...(bundleDiscountCents > 0 ? { bundleDiscountCents, bundleLines: bundlePricing.applied } : {}),
        ...(discountApplication ? {
          discountCodeId: discountApplication.discount.id,
          discountCodeAmountCents,
        } : {}),
        ...giftColumns(req.body.gift),
        ...(dutiesQuote.dutiesCents > 0 ? { dutiesCents: dutiesQuote.dutiesCents, dutiesQuoteId: dutiesQuote.quoteId } : {}),
        }).returning({ id: checkoutSessions.id });
        await reserveStock(tx, row.id, cartItems.map((item) => ({
          variantId: item.variantId, quantity: item.quantity, productName: item.productName,
        })), { now: claimedAt, ttlMs: HOSTED_STOCK_RESERVATION_TTL_MS });
        return row;
      });
    } catch (error: any) {
      // A concurrent duplicate request lost the DB uniqueness race. Reuse only
      // its own guest checkout, never an authenticated row sharing a key.
      if (key && error?.code === "23505") {
        const [winner] = await db.select().from(checkoutSessions)
          .where(eq(checkoutSessions.clientIdempotencyKey, key)).limit(1);
        if (winner && !winner.buyerId && winner.guestEmail === email && winner.stripeSessionId) {
          const winnerAccessToken = guestAccessToken(winner.id);
          if (tokenHash(winnerAccessToken) !== winner.guestAccessTokenHash) {
            return void res.status(409).json({ error: "Checkout idempotency key cannot be reused" });
          }
          const stripeSession = await stripe.checkout.sessions.retrieve(winner.stripeSessionId);
          return void res.json({
            sessionId: winner.stripeSessionId,
            url: stripeSession.url,
            guestAccessToken: winnerAccessToken,
            ...(stripeSession.client_secret ? { clientSecret: stripeSession.client_secret } : {}),
          });
        }
        return void res.status(409).json({ error: "Checkout is still being prepared. Please try again." });
      }
      throw error;
    }
    checkoutId = checkout.id;
    // BT-256: the address was collected in the app and validated above, so
    // the Stripe page doesn't ask for it again. It rides on a Customer (tax
    // and prefill) and on the PaymentIntent (lib/money/guestCheckoutSession.ts).
    const customer = await stripe.customers.create(
      guestCustomerParams({ email, phone, shipping: shippingAddressValue, checkoutId: checkout.id }),
      { idempotencyKey: `guest_cust_${checkout.id}` },
    );
    let couponId: string | null = null;
    if (discountCodeAmountCents + bundleDiscountCents > 0) {
      const coupon = await stripe.coupons.create({
        amount_off: discountCodeAmountCents + bundleDiscountCents,
        currency: "usd",
        duration: "once",
        max_redemptions: 1,
        name: discountApplication?.discount.code ?? "Bundle savings",
      }, { idempotencyKey: `guest_coupon_${checkout.id}` });
      couponId = coupon.id;
    }
    stripeStarted = true;
    const session = await stripe.checkout.sessions.create({
      ...buildGuestCheckoutSessionParams({
      lineItems,
      sellerStripeAccountId: seller.stripeAccountId,
      shipping: shippingAddressValue,
      successUrl,
      cancelUrl,
      email,
      customerId: customer.id,
      checkoutId: checkout.id,
      dropId: chargePlan.dropId ?? null,
      couponId,
      uiMode: embedded ? "embedded" : "hosted",
      paymentIntentData: money.paymentIntentData,
      taxSwitches,
      }),
      expires_at: Math.floor((claimedAt.valueOf() + HOSTED_CHECKOUT_SESSION_TTL_MS) / 1000),
    }, key ? { idempotencyKey: `guest_cs_${key}` } : {});
    await db.update(checkoutSessions).set({ stripeSessionId: session.id }).where(eq(checkoutSessions.id, checkout.id));
    // Additive growth attribution (tracked link / UTM); best effort, never blocks checkout.
    await recordCheckoutAttribution({
      checkoutSessionId: checkout.id, stripeSessionId: session.id, sellerId, attribution: req.body?.attribution,
    });
    // This is the sole response containing this token. It is not logged or stored raw.
    return void res.status(201).json({
      sessionId: session.id, url: session.url, guestAccessToken: accessToken,
      ...(session.client_secret ? { clientSecret: session.client_secret } : {}),
    });
  } catch (error: any) {
    if (!stripeStarted && checkoutId) await db.delete(checkoutSessions).where(eq(checkoutSessions.id, checkoutId));
    if (error instanceof StockReservationError) return res.status(409).json(soldOutResponse(error));
    if (error.type === "StripeCardError" || error.code === "card_declined") return res.status(402).json({ error: mapStripeError(error) });
    return void res.status(error.status ?? 500).json({ error: publicErrorMessage(error.status ?? 500, error) });
  }
});

router.post(
  "/session/:sessionId/verify",
  validateRequest({ params: guestVerifyParamsSchema, body: guestVerifyBodySchema }),
  async (req, res) => {
  const sessionId = req.params.sessionId as string;
  const supplied = req.body?.guestAccessToken;
  if (typeof supplied !== "string" || supplied.length < 32) return res.status(401).json({ error: "Guest checkout access token required" });
  const [checkout] = await db.select().from(checkoutSessions).where(and(
    eq(checkoutSessions.stripeSessionId, sessionId),
    eq(checkoutSessions.guestAccessTokenHash, tokenHash(supplied)),
  )).limit(1);
  if (!checkout || checkout.buyerId) return res.status(404).json({ error: "Checkout session not found" });
  const session = await requireStripe().checkout.sessions.retrieve(sessionId);
  const [order] = await db.select({ id: orders.id, orderNumber: orders.orderNumber, status: orders.status })
    .from(orders).where(eq(orders.stripeCheckoutSessionId, sessionId)).limit(1);
  return void res.json({
    status: session.status,
    paymentStatus: session.payment_status,
    amountTotal: session.amount_total ?? null,
    orderId: order?.id ?? null,
    orderNumber: order?.orderNumber ?? null,
    orderStatus: order?.status ?? null,
  });
  },
);

export default router;
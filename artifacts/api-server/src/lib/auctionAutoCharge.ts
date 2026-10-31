/**
 * A saved-card attempt is a normal cart payment, not a separate order pipeline.
 * Persist the priced checkout + stock hold, then an unconfirmed intent, BEFORE
 * confirming. Provider retries reuse the exact amount and idempotency keys.
 */
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { checkoutSessions, db, stockReservations } from "@workspace/db";
import { requireStripe } from "./stripe";
import { CART_CHECKOUT_KIND, calculateGroupTax, MIN_CARD_CHARGE_CENTS, priceCartGroup } from "./money/cartCheckout";
import { reserveStock, releaseStockReservation } from "./money/stockReservation";
import { firstOrderDiscountForGroup, isFirstOrderDiscountEligible, reserveFirstOrderDiscount } from "./firstOrderDiscount";
import type { AuctionPaymentSnapshot } from "./liveAuctionEligibility";

export async function attemptAuctionCharge(auction: Record<string, any>, offer: Record<string, any>, cancelOnly = false): Promise<"paid" | "pending" | "checkout_required"> {
  const stripe = requireStripe();
  const bids = await db.execute(sql`
    SELECT payment_snapshot FROM live_auction_bids
    WHERE auction_id = ${auction.id}::uuid AND bidder_id = ${offer.bidder_id}
    ORDER BY amount_cents DESC, created_at ASC LIMIT 1
  `);
  const snapshot = (bids.rows[0] as any)?.payment_snapshot as AuctionPaymentSnapshot | null;
  if (!snapshot || snapshot.consentVersion !== "auction-autopay-v1") {
    if (offer.auto_checkout_id) throw new Error("Cannot recover an existing auction payment without its snapshot");
    return "checkout_required"; // Pre-upgrade bids never imply charging consent.
  }
  let checkoutId = offer.auto_checkout_id as string | null;
  if (cancelOnly && !checkoutId) return "checkout_required";
  if (!checkoutId) {
    const group = await priceCartGroup({
      buyerId: offer.bidder_id, customerKey: offer.bidder_id, shipping: snapshot.shipping,
      automaticAuctionPayment: true,
      items: [{ productId: auction.product_id, variantId: auction.variant_id, quantity: 1, auctionId: auction.id }],
    });
    const tax = await calculateGroupTax(stripe, group, snapshot.shipping);
    const firstOrderDiscountCents = group.chargePlan.chargeModel === "destination"
      && await isFirstOrderDiscountEligible(offer.bidder_id, true)
      ? firstOrderDiscountForGroup(group.subtotalCents - group.bundleDiscountCents - group.discountCents) : 0;
    const { groupChargeTotalCents } = await import("./money/cartCheckout");
    const totalCents = groupChargeTotalCents({ ...group, taxCents: tax.taxCents }) - firstOrderDiscountCents;
    if (!Number.isSafeInteger(totalCents) || totalCents < MIN_CARD_CHARGE_CENTS) return "checkout_required";
    checkoutId = randomUUID();
    const id = checkoutId;
    await db.transaction(async tx => {
      await tx.insert(checkoutSessions).values({
        id, buyerId: offer.bidder_id, sellerId: group.sellerId,
        items: group.items,
        shippingAddress: snapshot.shipping,
        sourceLiveStreamId: auction.stream_id,
        clientIdempotencyKey: `auction-auto/${auction.id}/${offer.offer_number}`,
        chargeModel: group.chargePlan.chargeModel === "held" ? "held" : "transfer",
        dropId: group.chargePlan.chargeModel === "held" ? group.chargePlan.dropId : null,
        platformFeeCents: group.platformFeeCents, platformFeeBps: group.platformFeeBps,
        processingFeeEstimateCents: group.processingFeeEstimateCents,
        bundleDiscountCents: group.bundleDiscountCents, bundleLines: group.bundleLines,
        firstOrderDiscountCents, amountTotalCents: totalCents, shippingCents: group.shippingCents,
        taxCents: tax.taxCents, stripeTaxCalculationId: tax.calculationId,
        stripeTaxLiability: tax.taxLiability ?? "seller",
        dutiesCents: group.dutiesCents, dutiesQuoteId: group.dutiesQuoteId,
      });
      if (firstOrderDiscountCents && !await reserveFirstOrderDiscount(tx, {
        buyerId: offer.bidder_id, checkoutSessionId: id, amountCents: firstOrderDiscountCents,
      })) throw new Error("First-order discount is already held by another payment");
      await reserveStock(tx, id, group.items, { ttlMs: 30 * 60 * 1000 });
      await tx.execute(sql`
        INSERT INTO live_auction_checkouts (checkout_session_id, auction_id, buyer_id)
        VALUES (${id}::uuid, ${auction.id}::uuid, ${offer.bidder_id})
      `);
      await tx.execute(sql`
        UPDATE live_auction_offers SET auto_checkout_id = ${id}::uuid
        WHERE auction_id = ${auction.id}::uuid AND bidder_id = ${offer.bidder_id}
      `);
    });
  }
  const [row] = await db.select().from(checkoutSessions).where(eq(checkoutSessions.id, checkoutId));
  if (!row) throw new Error("Missing durable automatic auction checkout");
  // Do not reprice retries: the durable row fixes all money and tax decisions.
  let intent = row.stripePaymentIntentId ? await stripe.paymentIntents.retrieve(row.stripePaymentIntentId) : null;
  if (!intent) {
    try {
      intent = await stripe.paymentIntents.create({
      amount: row.amountTotalCents!, currency: "usd", customer: snapshot.customerId,
      payment_method: snapshot.paymentMethodId, payment_method_types: ["card"],
      receipt_email: snapshot.email,
      shipping: {
        name: snapshot.shipping.name, phone: snapshot.shipping.phone,
        address: { line1: snapshot.shipping.street, line2: snapshot.shipping.line2 ?? undefined,
          city: snapshot.shipping.city, state: snapshot.shipping.state, postal_code: snapshot.shipping.zip, country: snapshot.shipping.country },
      },
      transfer_group: `cart_${row.id}`, description: "Brandthread live auction",
      metadata: { kind: CART_CHECKOUT_KIND, buyerId: offer.bidder_id, auctionId: auction.id },
      }, { idempotencyKey: `auction-auto-create/${row.id}` });
    } catch (err: any) {
      // A definite provider rejection created no charge. Only those outcomes
      // can release stock and offer checkout; network/5xx errors stay pending.
      if ([400, 402, 404].includes(err?.statusCode)
        && !["StripeIdempotencyError", "idempotency_error"].includes(err?.type)
        && err?.code !== "idempotency_key_in_use") {
        await db.transaction(async tx => {
          await releaseStockReservation(tx, row.id);
          await tx.execute(sql`DELETE FROM live_auction_checkouts WHERE checkout_session_id = ${row.id}::uuid`);
          await tx.execute(sql`DELETE FROM checkout_sessions WHERE id = ${row.id}::uuid`);
          await tx.execute(sql`UPDATE live_auction_offers SET auto_checkout_id = NULL
            WHERE auction_id = ${auction.id}::uuid AND bidder_id = ${offer.bidder_id}`);
        });
        return "checkout_required";
      }
      throw err;
    }
    await db.transaction(async tx => {
      await tx.update(checkoutSessions).set({ stripePaymentIntentId: intent!.id, stripeSessionId: `${intent!.id}:${row.id}` })
        .where(eq(checkoutSessions.id, row.id));
      await tx.update(stockReservations).set({ stripePaymentIntentId: intent!.id })
        .where(eq(stockReservations.checkoutSessionId, row.id));
    });
  }
  if (!cancelOnly && (intent.status === "requires_confirmation" || intent.status === "requires_payment_method")) {
    try {
      intent = await stripe.paymentIntents.confirm(intent.id, { off_session: true },
        { idempotencyKey: `auction-auto-confirm/${row.id}` });
    } catch {
      // Network errors are ambiguous. Retrieve, never assume "not charged".
      intent = await stripe.paymentIntents.retrieve(intent.id);
    }
  }
  if (intent.status === "succeeded") return "paid";
  if (intent.status === "processing" || intent.status === "requires_capture") return "pending";
  if (intent.status !== "canceled") {
    // Authentication-required and declined attempts must be cancelled before
    // normal checkout may create another intent for the same piece.
    intent = await stripe.paymentIntents.cancel(intent.id);
    if (intent.status !== "canceled") return "pending";
  }
  await db.transaction(async tx => {
    await releaseStockReservation(tx, row.id);
  });
  return "checkout_required";
}

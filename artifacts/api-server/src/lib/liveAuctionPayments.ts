import { formatMoney } from "./formatMoney";
/**
 * Durable winner/runner-up lifecycle. A PostgreSQL session advisory lock
 * serializes workers across replicas. Auction-row locks fence checkout claims.
 * Never release a piece while a provider outcome remains unknown.
 */
import { db, pool } from "@workspace/db";
import { sql } from "drizzle-orm";
import { requireStripe } from "./stripe";
import { logger } from "./logger";
import { attemptAuctionCharge } from "./auctionAutoCharge";
import { releaseStockReservation } from "./money/stockReservation";
import { PAY_WINDOW_HOURS } from "./liveAuctionRules";
import { isBlockedEitherWay } from "./safety";
import { loadRestriction } from "./liveModerationState";
import { broadcastToRoom } from "../ws/liveHub";
import { publishNotification } from "../routes/notifications-feed";

type Row = Record<string, any>;

async function setPaymentStatus(id: string, bidder: string, status: string): Promise<void> {
  await db.transaction(async tx => {
    await tx.execute(sql`UPDATE live_auctions SET payment_status = ${status} WHERE id = ${id}::uuid AND winner_user_id = ${bidder}`);
    await tx.execute(sql`UPDATE live_auction_offers SET status = ${status} WHERE auction_id = ${id}::uuid AND bidder_id = ${bidder}`);
  });
}

/** Check/cancel every old checkout before moving the piece to another buyer. */
export async function closeAuctionCheckouts(a: Row): Promise<"paid" | "pending" | "cancelled"> {
  const stripe = requireStripe();
  const rows = await db.execute(sql`
    SELECT cs.* FROM live_auction_checkouts c JOIN checkout_sessions cs ON cs.id = c.checkout_session_id
    WHERE c.auction_id = ${a.id}::uuid AND c.buyer_id = ${a.winner_user_id}
  `);
  for (const cs of rows.rows as Row[]) {
    let intentId = cs.stripe_payment_intent_id as string | null;
    if (!cs.stripe_payment_intent_id && !cs.stripe_session_id) {
      // A crashed checkout may have reached Stripe but not persisted the ID.
      // Failing closed is safer than selling/charging the item twice.
      return "pending";
    }
    if (String(cs.stripe_session_id ?? "").startsWith("cs_")) {
      let session = await stripe.checkout.sessions.retrieve(cs.stripe_session_id);
      if (session.payment_status === "paid") return "paid";
      if (session.status === "open") {
        try { session = await stripe.checkout.sessions.expire(session.id); }
        catch {
          session = await stripe.checkout.sessions.retrieve(session.id);
          if (session.payment_status === "paid") return "paid";
        }
      }
      if (session.payment_status === "paid") return "paid";
      // "complete" describes Checkout UI, not settlement. Async payment can
      // still be processing, or can have failed after the customer left.
      if (session.status !== "expired" && session.status !== "complete") return "pending";
      intentId = typeof session.payment_intent === "string"
        ? session.payment_intent : session.payment_intent?.id ?? intentId;
      if (session.status === "complete" && !intentId) return "pending";
    }
    if (intentId) {
      let intent = await stripe.paymentIntents.retrieve(intentId);
      if (intent.status === "succeeded") return "paid";
      if (intent.status === "processing") return "pending";
      if (intent.status !== "canceled") {
        try { intent = await stripe.paymentIntents.cancel(intent.id); }
        catch {
          intent = await stripe.paymentIntents.retrieve(intent.id);
          if (intent.status === "succeeded") return "paid";
          if (intent.status !== "canceled") return "pending";
        }
      }
    }
    await db.transaction(tx => releaseStockReservation(tx, String(cs.id)));
  }
  return "cancelled";
}

async function expireAndOfferNext(a: Row, now: Date): Promise<void> {
  // Claim first. Any in-flight checkout transaction either committed its link
  // before this row lock, or sees charging and rolls back its reservation.
  const claimed = await db.execute(sql`
    UPDATE live_auctions SET payment_status = 'charging'
    WHERE id = ${a.id}::uuid AND winner_order_id IS NULL AND payment_status <> 'paid'
    RETURNING *
  `);
  if (!claimed.rows.length) return;
  const offers = await db.execute(sql`SELECT * FROM live_auction_offers WHERE auction_id = ${a.id}::uuid AND bidder_id = ${a.winner_user_id}`);
  const offer = offers.rows[0] as Row;
  if (offer?.auto_checkout_id && Number(a.offer_number) === 0) {
    // Recover a create whose response was lost before its ID was saved, using
    // the original idempotency key. Never confirm a new charge after deadline.
    const recovered = await attemptAuctionCharge(a, offer, true);
    if (recovered === "paid") { await setPaymentStatus(a.id, a.winner_user_id, "paid"); return; }
    if (recovered === "pending") return;
  }
  const outcome = await closeAuctionCheckouts(a);
  if (outcome === "paid") { await setPaymentStatus(a.id, a.winner_user_id, "paid"); return; }
  if (outcome === "pending") return;
  const candidates = await db.execute(sql`
    SELECT b.bidder_id, max(b.amount_cents)::integer AS amount_cents
    FROM live_auction_bids b
    WHERE b.auction_id = ${a.id}::uuid AND b.bidder_id <> ${a.winner_user_id}
      AND NOT EXISTS (SELECT 1 FROM live_auction_offers o WHERE o.auction_id = b.auction_id AND o.bidder_id = b.bidder_id)
      AND NOT EXISTS (SELECT 1 FROM live_auction_offers o WHERE o.bidder_id = b.bidder_id
        AND o.status = 'expired'
        AND o.expired_at > ${now.toISOString()}::timestamptz - interval '30 days')
    GROUP BY b.bidder_id ORDER BY amount_cents DESC, min(b.created_at) ASC, b.bidder_id ASC
  `);
  let next: Row | undefined;
  for (const candidate of candidates.rows as Row[]) {
    if (await isBlockedEitherWay(candidate.bidder_id, a.seller_id)) continue;
    if (await loadRestriction(a.stream_id, candidate.bidder_id) === "ban") continue;
    next = candidate;
    break;
  }
  const payBy = new Date(now.getTime() + PAY_WINDOW_HOURS * 3600_000);
  await db.transaction(async tx => {
    await tx.execute(sql`SELECT id FROM live_auctions WHERE id = ${a.id}::uuid FOR UPDATE`);
    await tx.execute(sql`
      UPDATE live_auction_offers SET status = 'expired', expired_at = ${new Date(a.pay_by).toISOString()}::timestamptz
      WHERE auction_id = ${a.id}::uuid AND bidder_id = ${a.winner_user_id} AND status <> 'paid'
    `);
    if (next) {
      await tx.execute(sql`
        INSERT INTO live_auction_offers (auction_id, bidder_id, amount_cents, offer_number, status, pay_by)
        VALUES (${a.id}::uuid, ${next.bidder_id}, ${next.amount_cents}, ${Number(a.offer_number) + 1},
          'checkout_required', ${payBy.toISOString()}::timestamptz)
      `);
      await tx.execute(sql`
        UPDATE live_auctions SET winner_user_id = ${next.bidder_id}, leader_user_id = ${next.bidder_id},
          current_bid_cents = ${next.amount_cents}, offer_number = offer_number + 1,
          pay_by = ${payBy.toISOString()}::timestamptz, payment_status = 'checkout_required', settled_at = ${now.toISOString()}::timestamptz
        WHERE id = ${a.id}::uuid
      `);
    } else {
      await tx.execute(sql`
        UPDATE live_auctions SET status = 'unsold', winner_user_id = NULL, leader_user_id = NULL,
          pay_by = NULL, payment_status = 'checkout_required', settled_at = ${now.toISOString()}::timestamptz
        WHERE id = ${a.id}::uuid
      `);
    }
  });
}

async function notifyOffer(a: Row): Promise<void> {
  const result = await db.execute(sql`
    SELECT * FROM live_auction_offers WHERE auction_id = ${a.id}::uuid AND bidder_id = ${a.winner_user_id}
      AND notified_at IS NULL AND status IN ('paid', 'checkout_required')
  `);
  if (!result.rows.length) return;
  const paid = a.payment_status === "paid";
  await publishNotification({
    userId: a.winner_user_id, category: "order", type: paid ? "auction_paid" : "auction_payment_due",
    title: paid ? "Auction payment received" : Number(a.offer_number) ? "Your auction offer" : "Complete your auction payment",
    body: paid ? `${a.product_name}: your saved-card payment succeeded.`
      : `${a.product_name} is offered at ${formatMoney(Number(a.current_bid_cents))} plus shipping and tax. Pay by ${new Date(a.pay_by).toISOString()}.`,
    targetId: a.stream_id, targetType: "live", targetImageUrl: a.image_uri,
  });
  await db.execute(sql`
    UPDATE live_auction_offers SET notified_at = now() WHERE auction_id = ${a.id}::uuid AND bidder_id = ${a.winner_user_id}
  `);
}

export async function processAuctionPayments(now = new Date(), streamId?: string): Promise<void> {
  const due = await db.execute(sql`
    SELECT id FROM live_auctions WHERE status = 'sold' AND winner_order_id IS NULL
      AND (payment_status IN ('pending', 'charging') OR (payment_status <> 'paid' AND pay_by <= ${now.toISOString()}::timestamptz)
        OR EXISTS (SELECT 1 FROM live_auction_offers o WHERE o.auction_id = live_auctions.id AND o.notified_at IS NULL))
      ${streamId ? sql`AND stream_id = ${streamId}::uuid` : sql``}
    ORDER BY pay_by LIMIT 100
  `);
  for (const row of due.rows as Row[]) {
    const connection = await pool.connect();
    const lockKey = `live-auction-payment/${row.id}`;
    let locked = false;
    try {
      locked = (await connection.query("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked", [lockKey])).rows[0]?.locked === true;
      if (!locked) continue;
      const found = await db.execute(sql`SELECT * FROM live_auctions WHERE id = ${row.id}::uuid`);
      let a = found.rows[0] as Row;
      if (!a || a.status !== "sold" || a.winner_order_id) continue;
      // Legacy winners receive normal checkout, never retroactive auto-charge.
      await db.execute(sql`
        INSERT INTO live_auction_offers (auction_id, bidder_id, amount_cents, offer_number, status, pay_by)
        VALUES (${a.id}::uuid, ${a.winner_user_id}, ${a.current_bid_cents}, ${a.offer_number}, ${a.payment_status}, ${a.pay_by}::timestamptz)
        ON CONFLICT DO NOTHING
      `);
      if (a.payment_status !== "paid" && new Date(a.pay_by).getTime() <= now.getTime()) {
        await expireAndOfferNext(a, now);
      } else if (Number(a.offer_number) === 0 && ["pending", "charging"].includes(a.payment_status)) {
        await setPaymentStatus(a.id, a.winner_user_id, "charging");
        const offers = await db.execute(sql`SELECT * FROM live_auction_offers WHERE auction_id = ${a.id}::uuid AND bidder_id = ${a.winner_user_id}`);
        try {
          const status = await attemptAuctionCharge(a, offers.rows[0] as Row);
          await setPaymentStatus(a.id, a.winner_user_id, status === "pending" ? "charging" : status);
        } catch (err) {
          // Pricing failures before a durable attempt exists are safe to send
          // to checkout (e.g. Tax needs hosted checkout). Unknown money isn't.
          const persisted = await db.execute(sql`SELECT auto_checkout_id FROM live_auction_offers WHERE auction_id = ${a.id}::uuid AND bidder_id = ${a.winner_user_id}`);
          if (!(persisted.rows[0] as Row)?.auto_checkout_id) await setPaymentStatus(a.id, a.winner_user_id, "checkout_required");
          logger.warn({ err, auctionId: a.id }, "Automatic auction payment needs recovery");
        }
      }
      a = (await db.execute(sql`SELECT * FROM live_auctions WHERE id = ${row.id}::uuid`)).rows[0] as Row;
      if (a.status === "sold") await notifyOffer(a);
      // Clients re-fetch personalized paid/payable state; no payment details
      // are broadcast to the room.
      broadcastToRoom(a.stream_id, { type: "auction_payment_updated" });
    } catch (err) {
      logger.error({ err, auctionId: row.id }, "Auction payment lifecycle failed");
    } finally {
      try {
        if (locked) await connection.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [lockKey]);
      } finally {
        connection.release();
      }
    }
  }
}

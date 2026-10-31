import { eq, sql } from "drizzle-orm";
import { db, iapPromotionPurchases, notificationsFeed, users } from "@workspace/db";
import { parsePromoProductId } from "./iapPromotions";
import { promotionTransaction } from "./promotionTransaction";

/** Three distinct refunded purchases flag the seller, not an automatic ban. */
export const PROMOTION_REFUND_REVIEW_THRESHOLD = 3;

export async function refundPromotionPurchase(input: {
  appUserId: string; transactionId: string; productId: string; reason: string;
  eventId: string; now?: Date;
}) {
  const parsed = parsePromoProductId(input.productId);
  if (!parsed || !input.transactionId) throw new Error("Invalid promotion refund");
  const now = input.now ?? new Date();
  return promotionTransaction(async tx => {
    // A refund can precede the purchase webhook/verify. Keep a permanent
    // tombstone so late delivery can NEVER grant or expose this as credit.
    await tx.insert(iapPromotionPurchases).values({
      transactionId: input.transactionId, appUserId: input.appUserId,
      productId: input.productId, kind: parsed.kind, amountCents: parsed.amountCents,
      source: "webhook",
    }).onConflictDoNothing();
    const [purchase] = await tx.select().from(iapPromotionPurchases)
      .where(eq(iapPromotionPurchases.transactionId, input.transactionId)).limit(1);
    // Compare the purchased product, not today's catalogue price: a price
    // change must not prevent a refund of an older valid transaction.
    if (purchase.kind !== parsed.kind || purchase.productId.split(":")[0] !== input.productId.split(":")[0]) {
      throw new Error("Promotion refund product does not match the recorded transaction");
    }
    if (purchase.refundedAt) return { status: "already_refunded" as const };

    let sellerId = purchase.ownerId ?? purchase.appUserId;
    if (purchase.targetId) {
      const table = sql.identifier({
        boost: "boosts", ad_campaign: "ad_campaigns", featured_slot: "featured_slots",
      }[parsed.kind]);
      const target = await tx.execute(sql`
        SELECT seller_id FROM ${table} WHERE id = ${purchase.targetId}::uuid FOR UPDATE`);
      const owner = (target.rows as Array<{ seller_id: string }>)[0];
      if (owner) {
        sellerId = owner.seller_id;
        await tx.execute(sql`
          UPDATE ${table} SET
            status = CASE WHEN status IN ('completed','rejected','expired') THEN status ELSE 'cancelled' END,
            ends_at = LEAST(ends_at, ${now}), refund_status = 'store_refunded', refunded_at = ${now}
          WHERE id = ${purchase.targetId}::uuid`);
        if (parsed.kind === "ad_campaign") {
          await tx.execute(sql`UPDATE ad_campaigns SET refunded_cents = ${purchase.amountCents},
            updated_at = ${now} WHERE id = ${purchase.targetId}::uuid`);
        }
      }
    }
    await tx.update(iapPromotionPurchases).set({
      ownerId: sellerId, refundedAt: now, refundReason: input.reason, refundEventId: input.eventId,
    }).where(eq(iapPromotionPurchases.id, purchase.id));
    // Count transactions, never webhook deliveries. Attribute a team-funded
    // promotion to the target's store owner, not just its purchasing teammate.
    const countResult = await tx.execute(sql`SELECT count(*)::int AS n FROM iap_promotion_purchases
      WHERE coalesce(owner_id, app_user_id) = ${sellerId} AND refunded_at IS NOT NULL`);
    const refundCount = Number((countResult.rows as Array<{ n: number }>)[0].n);
    if (refundCount === PROMOTION_REFUND_REVIEW_THRESHOLD) {
      const admins = await tx.select({ id: users.clerkId }).from(users).where(eq(users.role, "admin"));
      if (admins.length) await tx.insert(notificationsFeed).values(admins.map(admin => ({
        userId: admin.id, category: "system", type: "promotion_refund_review",
        title: "Repeated promotion refunds need review",
        body: `Seller ${sellerId} has ${refundCount} refunded store promotion purchases. Review their promotion refund history.`,
      })));
    }
    return { status: "refunded" as const, sellerId, refundCount,
      reviewRequired: refundCount >= PROMOTION_REFUND_REVIEW_THRESHOLD };
  });
}

/** Admin queue derived from immutable refund records, not a resettable counter. */
export async function listPromotionRefundReviews() {
  const result = await db.execute(sql`SELECT coalesce(owner_id, app_user_id) AS "sellerId",
      count(*)::int AS "refundCount", sum(amount_cents)::text AS "refundedCreditCents",
      max(refunded_at) AS "lastRefundAt", true AS "reviewRequired"
    FROM iap_promotion_purchases WHERE refunded_at IS NOT NULL
    GROUP BY coalesce(owner_id, app_user_id)
    HAVING count(*) >= ${PROMOTION_REFUND_REVIEW_THRESHOLD}
    ORDER BY max(refunded_at) DESC LIMIT 100`);
  return (result.rows as Array<Record<string, unknown>>).map(row => ({
    ...row, refundedCreditCents: Number(row.refundedCreditCents),
  }));
}

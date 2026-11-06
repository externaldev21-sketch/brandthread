import { db, checkoutSessions, orders, users } from "@workspace/db";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { stripe } from "../stripe";
import { logger } from "../logger";

/** Persist success only after Stripe acknowledges it. Its idempotency key
 * makes a webhook/sweep race, or a crash before the update, safe to retry. */
export async function recordCartTaxTransaction(group: typeof checkoutSessions.$inferSelect): Promise<void> {
  if (!group.stripeTaxCalculationId || group.stripeTaxRecordedAt) return;
  if (!stripe) throw new Error("Stripe is not configured for tax transaction recording");
  const [order] = await db.select({ id: orders.id }).from(orders)
    .where(eq(orders.stripeCheckoutSessionId, group.stripeSessionId!)).limit(1);
  const [seller] = await db.select({ stripeAccountId: users.stripeAccountId })
    .from(users).where(eq(users.clerkId, group.sellerId)).limit(1);
  if (!order || (group.stripeTaxLiability !== "platform" && !seller?.stripeAccountId)) {
    throw new Error("Tax transaction is waiting for its order or connected account");
  }
  await stripe.tax.transactions.createFromCalculation(
    { calculation: group.stripeTaxCalculationId, reference: order.id },
    {
      ...(group.stripeTaxLiability === "platform" ? {} : { stripeAccount: seller!.stripeAccountId! }),
      idempotencyKey: `tax-transaction/${order.id}`,
    },
  );
  await db.update(checkoutSessions).set({ stripeTaxRecordedAt: new Date() }).where(eq(checkoutSessions.id, group.id));
}

/** The existing money sweep picks up any paid calculation without an ACK.
 * One failed record never prevents other payments or retries from progressing. */
export async function sweepCartTaxTransactions(): Promise<number> {
  const due = await db.select().from(checkoutSessions).where(and(
    isNotNull(checkoutSessions.stripeTaxCalculationId), isNull(checkoutSessions.stripeTaxRecordedAt),
    sql`EXISTS (SELECT 1 FROM orders o WHERE o.stripe_checkout_session_id = ${checkoutSessions.stripeSessionId})`,
  )).orderBy(checkoutSessions.createdAt).limit(100);
  let recorded = 0;
  for (const group of due) {
    try {
      await recordCartTaxTransaction(group);
      recorded++;
    } catch (err) {
      logger.error({ err, checkoutSessionId: group.id }, "Stripe Tax recording deferred to the next money sweep");
    }
  }
  return recorded;
}

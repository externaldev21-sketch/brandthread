/**
 * Thread Cash is platform-funded: when a buyer pays partly with it, the
 * seller must still receive their normal payout for the FULL item price,
 * exactly as if the buyer had paid entirely by card. `routes/buyer.ts`
 * already keeps the platform fee / processing-fee basis computed on the
 * full (pre-Thread-Cash) price — see `stripeChargeDiscountCents` there — so
 * `recordOrderPaid` (lib/money/escrow.ts) settles the seller's share of the
 * buyer's ACTUAL (discounted) Stripe charge correctly. What is missing is
 * the gap between that reduced charge and the full price: this module tops
 * the seller up for exactly that gap with a supplemental Stripe Transfer,
 * funded from Brandthread's own balance and recorded as a platform expense
 * in the ledger.
 *
 * When it runs (topupDue):
 *  - destination charges: right away (the seller was paid at checkout);
 *  - "transfer" (in-app checkout, hold-until-delivered) and "held"
 *    (preorder) charges: only once the order's own payout has gone out
 *    (funds_state "released"), so the top-up never pays a seller ahead of
 *    the order. settleTransferOrder and executeOrderRelease call this right
 *    after they pay the seller. It is a separate transfer with no
 *    source_transaction: the cart's card charge is smaller than the
 *    seller's full share by exactly this amount.
 *
 * Idempotent and safe to call on every webhook delivery for an order,
 * including retries of an already-processed one: it does nothing once
 * `orders.stripe_thread_cash_transfer_id` is set.
 */
import type Stripe from "stripe";
import { eq, sql } from "drizzle-orm";
import { db, orders, users, threadCashEntries } from "@workspace/db";
import { logger } from "../logger";
import { postLedgerTransaction } from "../money/ledger";
import { claimCreditOperation, finishCreditOperation, failCreditPayoutIfDefinitive } from "../money/creditOperations";

type StripeLike = Pick<Stripe, "transfers">;

/** Whether an order's Thread Cash top-up should go out now (see the header). */
export function topupDue(order: {
  chargeModel: string | null;
  fundsState: string | null;
  threadCashAppliedCents: number | null;
  stripeThreadCashTransferId: string | null;
}): boolean {
  if (!order.threadCashAppliedCents || order.threadCashAppliedCents < 1) return false;
  if (order.stripeThreadCashTransferId) return false; // already topped up
  if (order.chargeModel === "destination") return true;
  if (order.chargeModel === "transfer" || order.chargeModel === "held") return order.fundsState === "released";
  return false;
}

export async function applyThreadCashSellerTopup(
  stripeClient: StripeLike | null,
  orderId: string,
): Promise<void> {
  const [order] = await db.select({
    id: orders.id,
    ownerId: orders.ownerId,
    chargeModel: orders.chargeModel,
    fundsState: orders.fundsState,
    threadCashAppliedCents: orders.threadCashAppliedCents,
    stripeThreadCashTransferId: orders.stripeThreadCashTransferId,
  }).from(orders).where(eq(orders.id, orderId)).limit(1);

  if (!order) return;
  if (order.stripeThreadCashTransferId) {
    await finishCreditOperation(db, `thread-cash-topup/${orderId}`);
    return;
  }
  if (!topupDue(order)) return;
  if (!stripeClient) {
    logger.error({ orderId }, "Thread Cash seller top-up could not run: Stripe not configured");
    return;
  }

  const [seller] = await db.select({ stripeAccountId: users.stripeAccountId })
    .from(users).where(eq(users.clerkId, order.ownerId)).limit(1);
  if (!seller?.stripeAccountId) {
    logger.error({ orderId }, "Thread Cash seller top-up could not run: seller has no Stripe account");
    return;
  }
  const snapshot = await claimCreditOperation(orderId, `thread-cash-topup/${orderId}`, "thread_cash_payout", async tx => {
    const returned = await tx.select({ amountCents: threadCashEntries.amountCents }).from(threadCashEntries)
      .where(sql`${threadCashEntries.usedOrderId} = ${orderId}
        AND ${threadCashEntries.source} = 'refund_credit'
        AND ${threadCashEntries.referenceId} LIKE ${`refund:${orderId}%`}`);
    const amount = Math.max(0, order.threadCashAppliedCents! - returned.reduce((sum, r) => sum + r.amountCents, 0));
    return amount ? { amount, destination: seller.stripeAccountId! } : null;
  });
  if (!snapshot) return;

  let transfer: Stripe.Transfer;
  try {
    transfer = await stripeClient.transfers.create({
      amount: snapshot.amount,
      currency: "usd",
      destination: snapshot.destination,
      metadata: { orderId, kind: "thread_cash_seller_topup" },
    }, { idempotencyKey: snapshot.providerKey });
  } catch (err) {
    await failCreditPayoutIfDefinitive(`thread-cash-topup/${orderId}`, err);
    logger.error({ err, orderId }, "Thread Cash seller top-up transfer failed; will retry on next webhook delivery");
    return;
  }

  await db.transaction(async (tx) => {
    const [claimed] = await tx.update(orders)
      .set({ stripeThreadCashTransferId: transfer.id, updatedAt: new Date() })
      .where(sql`${orders.id} = ${orderId} AND ${orders.stripeThreadCashTransferId} IS NULL`)
      .returning({ id: orders.id });
    if (!claimed) return; // another delivery already recorded it

    await postLedgerTransaction(tx, {
      idempotencyKey: `thread-cash-redeemed/${orderId}`,
      kind: "thread_cash_seller_topup",
      sellerId: order.ownerId,
      orderId,
      stripeObjectId: transfer.id,
      memo: "Platform-funded top-up so the seller receives the full item price",
      postings: [
        { account: "thread_cash_seller_topup", amountCents: -snapshot.amount },
        { account: "seller_paid_out", partyId: order.ownerId, amountCents: snapshot.amount },
      ],
    });
    await finishCreditOperation(tx, `thread-cash-topup/${orderId}`);
  });
}

/**
 * Retries top-ups that should have gone out but didn't (Stripe down, seller
 * account not ready). A hold-mode order is released by a sweep days after
 * payment, long after any webhook redelivery could retry its top-up.
 * Idempotent: applyThreadCashSellerTopup no-ops once the transfer is recorded.
 */
export async function sweepThreadCashSellerTopups(
  stripeClient: StripeLike | null,
  options: { now?: Date; limit?: number } = {},
): Promise<number> {
  const since = new Date((options.now ?? new Date()).getTime() - 60 * 86_400_000);
  const due = await db.select({ id: orders.id }).from(orders).where(sql`
    ${orders.threadCashAppliedCents} > 0
    AND ${orders.stripeThreadCashTransferId} IS NULL
    AND ${orders.status} NOT IN ('cancelled', 'refunded', 'refund_pending')
    AND ${orders.paidAt} >= ${since}
    AND (${orders.chargeModel} = 'destination'
      OR (${orders.chargeModel} IN ('transfer', 'held') AND ${orders.fundsState} = 'released'))
  `).limit(options.limit ?? 100);
  for (const { id } of due) await applyThreadCashSellerTopup(stripeClient, id);
  return due.length;
}

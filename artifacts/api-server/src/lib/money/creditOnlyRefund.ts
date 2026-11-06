import type Stripe from "stripe";
import { and, eq, sql } from "drizzle-orm";
import { db, orderRefunds, threadCashEntries, giftCardTransactions, ledgerTransactions, creditOperations } from "@workspace/db";
import { settledRedemptions, refundForOrder } from "../giftCards/service";
import { purchasedRedemptions } from "../giftCards/payout";
import { refundThreadCashSpend } from "../threadCash/wallet";
import { claimCreditOperation, finishCreditOperation } from "./creditOperations";
import { postLedgerTransaction, type DbExecutor, type LedgerPosting } from "./ledger";
import { RefundError, type LockedOrder } from "./refunds";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Refund = typeof orderRefunds.$inferSelect;

/** Actual settled tenders, never a claimed discount or an unspent card hold. */
export async function creditOnlyFunding(tx: DbExecutor, orderId: string, buyerId: string | null) {
  const redemptions = buyerId ? await tx.select({ amountCents: threadCashEntries.amountCents }).from(threadCashEntries)
    .where(and(eq(threadCashEntries.buyerId, buyerId), eq(threadCashEntries.usedOrderId, orderId), eq(threadCashEntries.source, "redemption"))) : [];
  const threadCash = redemptions.reduce((sum, r) => sum + Math.max(0, -r.amountCents), 0);
  const gifts = await settledRedemptions(tx, orderId);
  return { threadCash, gifts, total: threadCash + gifts.reduce((sum, r) => sum + r.amountCents, 0) };
}

/** Original Thread Cash restoration entries only, not a card-to-credit refund. */
export async function returnedThreadCash(tx: DbExecutor, orderId: string): Promise<number> {
  const entries = await tx.select({ amount: threadCashEntries.amountCents }).from(threadCashEntries)
    .where(sql`${threadCashEntries.usedOrderId} = ${orderId} AND ${threadCashEntries.source} = 'refund_credit'
      AND ${threadCashEntries.referenceId} LIKE ${`refund:${orderId}%`}`);
  return entries.reduce((sum, r) => sum + r.amount, 0);
}

export async function settleCreditOnlyRefund(input: {
  order: LockedOrder; refund: Refund; stripe: Pick<Stripe, "transfers"> | null;
  lock: (tx: Tx) => Promise<LockedOrder | undefined>;
  finish: (tx: Tx, order: LockedOrder) => Promise<void>;
}): Promise<{ refund: Refund; duplicate: boolean }> {
  const { order, refund, stripe } = input;
  const key = `credit-refund/${refund.id}`;
  const snapshot = await claimCreditOperation(order.id, key, "refund", async tx => {
    const funding = await creditOnlyFunding(tx, order.id, order.buyer_id);
    // Partial refunds restore Thread Cash first, then the original gift cards.
    // A full refund necessarily restores every original funding source.
    const threadCash = Math.min(refund.amountCents, Math.max(0, funding.threadCash - await returnedThreadCash(tx, order.id)));
    const giftAmount = refund.amountCents - threadCash;
    const giftAvailable = (await settledRedemptions(tx, order.id, true)).reduce((sum, r) => sum + r.amountCents, 0);
    if (giftAmount > giftAvailable) throw new RefundError("Nothing remains to refund from the original balances.", 409, "NOT_REFUNDABLE");
    return { threadCash, giftAmount };
  });
  if (!snapshot) throw new RefundError("Another credit refund or payout is being completed. Try again shortly.", 409, "REFUND_IN_PROGRESS");

  return db.transaction(async tx => {
    const locked = await input.lock(tx);
    if (!locked) throw new RefundError("Order not found", 404, "ORDER_NOT_FOUND");
    const [current] = await tx.select().from(orderRefunds).where(eq(orderRefunds.id, refund.id)).limit(1);
    if (current.state === "succeeded") return { refund: current, duplicate: true };
    if (current.state !== "processing") throw new RefundError("This refund is not processing.", 409, "REFUND_NOT_PROCESSING");
    if (snapshot.threadCash > 0) {
      if (!locked.buyer_id) throw new RefundError("The original credit owner is missing.", 409, "NOT_REFUNDABLE");
      await refundThreadCashSpend(tx, locked.buyer_id, order.id, snapshot.threadCash, refund.id);
      if (locked.stripe_thread_cash_transfer_id) {
        if (!stripe) throw new RefundError("Payments are unavailable right now.", 503, "STRIPE_NOT_CONFIGURED");
        await stripe.transfers.createReversal(locked.stripe_thread_cash_transfer_id, { amount: snapshot.threadCash },
          { idempotencyKey: `${key}/thread-cash-reversal` });
        await postLedgerTransaction(tx, {
          idempotencyKey: `${key}/thread-cash`, kind: "thread_cash_topup_refund", sellerId: locked.owner_id, orderId: order.id,
          postings: [
            { account: "seller_paid_out", partyId: locked.owner_id, amountCents: -snapshot.threadCash },
            { account: "thread_cash_seller_topup", amountCents: snapshot.threadCash },
          ],
        });
      }
    }
    const restored = snapshot.giftAmount
      ? await refundForOrder(tx, order.id, { refundId: refund.id, amountCents: snapshot.giftAmount }) : [];
    if (restored.reduce((sum, r) => sum + r.amountCents, 0) !== snapshot.giftAmount) {
      throw new RefundError("The original gift card balance cannot cover this refund.", 409, "NOT_REFUNDABLE");
    }

    const [payout] = await tx.select().from(ledgerTransactions)
      .where(eq(ledgerTransactions.idempotencyKey, `gift-card-payout/${order.id}`)).limit(1);
    if (payout && restored.length) {
      const [claim] = await tx.select().from(creditOperations)
        .where(eq(creditOperations.key, `gift-card-payout/${order.id}`)).limit(1);
      type Part = { cardId: string; amountCents: number; feeCents: number; returnedBefore?: number };
      const parts = (claim?.snapshot.parts ?? await purchasedRedemptions(tx, order.id)) as Part[];
      let gross = 0, fees = 0;
      for (const part of parts) {
        const returnedNow = restored.find(r => r.cardId === part.cardId)?.amountCents ?? 0;
        if (!returnedNow) continue; // promotional cards have no funded seller payout
        const rows = await tx.select({ amount: giftCardTransactions.amountCents }).from(giftCardTransactions)
          .where(and(eq(giftCardTransactions.orderId, order.id), eq(giftCardTransactions.giftCardId, part.cardId), eq(giftCardTransactions.type, "refund")));
        const cumulative = Math.min(part.amountCents, Math.max(0, rows.reduce((sum, r) => sum + r.amount, 0) - (part.returnedBefore ?? 0)));
        const roundedFee = (amount: number) => Number(
          (BigInt(part.feeCents) * BigInt(amount) * 2n + BigInt(part.amountCents)) / (2n * BigInt(part.amountCents)),
        );
        gross += returnedNow;
        fees += roundedFee(cumulative) - roundedFee(Math.max(0, cumulative - returnedNow));
      }
      if (gross) {
        const net = gross - fees;
        if (net > 0) {
          if (!payout.stripeObjectId) throw new RefundError("The gift-card payout needs reconciliation before it can be refunded.", 409, "PAYOUT_RECONCILIATION_REQUIRED");
          if (!stripe) throw new RefundError("Payments are unavailable right now.", 503, "STRIPE_NOT_CONFIGURED");
          await stripe.transfers.createReversal(payout.stripeObjectId, { amount: net },
            { idempotencyKey: `${key}/gift-reversal` });
        }
        const postings: LedgerPosting[] = [
          { account: "gift_card_liability", partyId: locked.owner_id, amountCents: gross },
          { account: "seller_paid_out", partyId: locked.owner_id, amountCents: -net },
          { account: "stripe_processing_fees", amountCents: -fees },
        ];
        await postLedgerTransaction(tx, { idempotencyKey: `${key}/gift`, kind: "gift_card_payout_reversed",
          sellerId: locked.owner_id, orderId: order.id, postings });
      }
    }
    const [entry] = snapshot.threadCash ? await tx.select({ id: threadCashEntries.id }).from(threadCashEntries)
      .where(and(eq(threadCashEntries.usedOrderId, order.id), eq(threadCashEntries.referenceId, `refund:${order.id}:${refund.id}`))).limit(1) : [];
    const [succeeded] = await tx.update(orderRefunds).set({
      state: "succeeded", platformFeeRefundCents: 0, giftCardId: restored[0]?.cardId ?? null,
      threadCashEntryId: entry?.id ?? null, updatedAt: new Date(),
    }).where(eq(orderRefunds.id, refund.id)).returning();
    await input.finish(tx, locked);
    await finishCreditOperation(tx, key);
    return { refund: succeeded, duplicate: false };
  });
}

/**
 * Failed preorder drops. When a drop's fulfilment deadline passes with
 * orders still unshipped (the bulk order never arrived), or the seller
 * cancels the drop, every buyer whose order has not shipped is refunded
 * automatically and in full. Orders that already shipped keep their release.
 *
 * Every step is idempotent (refund keys are "drop-failed/<orderId>"), so the
 * scheduled job can run as often as it likes and crash at any point.
 */
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { db, drops, orders } from "@workspace/db";
import { logger } from "../logger";
import { getSellerTimezone } from "../sellerAvailability";
import { afterCalendarDay } from "../userTimezone";
import { publishNotification } from "../../routes/notifications-feed";
import { reversePurchasePointsOnce } from "../../routes/loyalty";
import { advanceDropEscrow, recoverLabelCost, sweepOrderReleases } from "./escrow";
import { expireStockReservations, sweepTransferOrders } from "./cartTransfers";
import { sweepGiftCardPayouts } from "../giftCards/payout";
import { stripe as giftCardStripe } from "../stripe";
import { refundOrder, RefundError } from "./refunds";
import { payoutHoldApplies } from "../delivery/payoutGate";
import { maxPreorderShipDays, preorderMaxDeliveryDays } from "../delivery/policy";
import { DROP_OPEN_STATES, orderStatusMachine, type OrderStatus } from "./stateMachines";
import { announceFailedDropShortfall, moveFailedDropShortfall, sweepFailedDropShortfalls } from "./dropShortfall";

/**
 * The longest a preorder drop may keep buyer money. Card networks allow
 * "not received" disputes for up to 120 days after the expected delivery
 * date (540 days at most), and refunds to old cards get less reliable over
 * time, so Brandthread caps holds well inside that window. Confirm with
 * Stripe before raising it (see docs/payments/money-flow.md).
 */
export const MAX_PREORDER_HOLD_DAYS = 180;
/** Deadline used when a seller gives an estimated ship date but no deadline. */
export const DEFAULT_DEADLINE_GRACE_DAYS = 30;

export type DropFailureReason = "deadline_passed" | "seller_cancelled";

export type DropFailureSummary = {
  dropId: string;
  state: string | null;
  refunded: number;
  pending: number;
  errors: number;
};

function rows<T>(result: unknown): T[] {
  return ((result as { rows?: T[] }).rows ?? []);
}

/**
 * The latest a drop's fulfilment deadline may be: an order shipped on the
 * deadline must still be deliverable within the longest pre-order delivery
 * deadline (lib/delivery/policy.ts: 180 days − 15 grace = 165 days).
 */
export function maxFulfillmentDeadlineDays(env: NodeJS.ProcessEnv = process.env): number {
  return Math.min(MAX_PREORDER_HOLD_DAYS, maxPreorderShipDays(env));
}

export function defaultFulfillmentDeadline(input: { estimatedShipDate?: Date | null; now?: Date }): Date {
  const now = input.now ?? new Date();
  const max = new Date(now.valueOf() + maxFulfillmentDeadlineDays() * 86_400_000);
  const fromShipDate = input.estimatedShipDate
    ? new Date(input.estimatedShipDate.valueOf() + DEFAULT_DEADLINE_GRACE_DAYS * 86_400_000)
    : max;
  return fromShipDate < max ? fromShipDate : max;
}

/** Validates a seller-supplied deadline. Returns an error message or null. */
export function validateFulfillmentDeadline(deadline: Date, now = new Date()): string | null {
  if (Number.isNaN(deadline.valueOf())) return "fulfillmentDeadlineAt must be a valid ISO date";
  if (deadline.valueOf() <= now.valueOf()) return "fulfillmentDeadlineAt must be in the future";
  const maxDays = maxFulfillmentDeadlineDays();
  if (deadline.valueOf() > now.valueOf() + maxDays * 86_400_000) {
    return `fulfillmentDeadlineAt can be at most ${maxDays} days away, so every order can still be delivered within ${preorderMaxDeliveryDays()} days`;
  }
  return null;
}

/** Validates a pre-order drop's estimated ship date. Returns an error message or null. */
export function validatePreorderShipDate(shipDate: Date, now = new Date()): string | null {
  if (Number.isNaN(shipDate.valueOf())) return "estimatedShipDate must be a valid ISO date";
  const maxDays = maxPreorderShipDays();
  if (shipDate.valueOf() > now.valueOf() + maxDays * 86_400_000) {
    return `estimatedShipDate can be at most ${maxDays} days away, so orders can be delivered within ${preorderMaxDeliveryDays()} days of purchase`;
  }
  return null;
}

/**
 * Marks the drop as failing and refunds every unshipped order. Returns what
 * happened; a refund that could not complete now is retried by the job.
 */
export async function failDrop(
  dropId: string,
  reason: DropFailureReason,
  initiatedBy: string,
): Promise<DropFailureSummary> {
  await advanceDropEscrow(db, dropId, "failing", {
    escrowFailedAt: new Date(),
    escrowFailureReason: reason,
  });
  const [drop] = await db.select({ escrowState: drops.escrowState, name: drops.name })
    .from(drops).where(eq(drops.id, dropId)).limit(1);
  const summary: DropFailureSummary = { dropId, state: drop?.escrowState ?? null, refunded: 0, pending: 0, errors: 0 };
  if (drop?.escrowState !== "failing") return summary;

  const heldOrders = await db.select({
    id: orders.id,
    status: orders.status,
    buyerId: orders.buyerId,
    orderNumber: orders.orderNumber,
    deliverBy: orders.deliverBy,
  }).from(orders).where(and(
    eq(orders.dropId, dropId),
    eq(orders.chargeModel, "held"),
    eq(orders.fundsState, "held"),
  ));
  // Hold-until-delivered: a shipped order stays held until it is delivered
  // (then released) or its own delivery deadline refunds it, so a drop's
  // deadline no longer refunds parcels already on their way.
  const unshipped = heldOrders.filter((order) =>
    !(payoutHoldApplies({ deliverBy: order.deliverBy }) && order.status === "shipped"));

  for (const order of unshipped) {
    const status = order.status as OrderStatus;
    const canCancel = status === "refund_pending"
      || (orderStatusMachine.isState(status) && orderStatusMachine.can(status, "refund_pending"));
    try {
      const result = await refundOrder({
        orderId: order.id,
        reason: "drop_failed",
        initiatedBy,
        idempotencyKey: `drop-failed/${order.id}`,
        ...(canCancel ? {
          cancelOrder: {
            reason: "production_issue",
            notes: reason === "deadline_passed"
              ? "This preorder could not be made in time, so you were refunded automatically."
              : "The seller cancelled this preorder drop, so you were refunded automatically.",
            restock: false,
          },
        } : {}),
        onSucceeded: async (tx, { order: locked, amountCents, refundId }) => {
          if (locked.buyer_id) {
            await reversePurchasePointsOnce({
              buyerId: locked.buyer_id,
              orderId: locked.id,
              referenceId: `${locked.id}:refund:${refundId}`,
              requestedPoints: Math.floor(amountCents / 100),
              note: `Purchase reward reversed after preorder ${locked.order_number} was refunded`,
            }, tx);
          }
        },
      });
      if (!result.duplicate) summary.refunded++;
      if (order.buyerId && !result.duplicate) {
        publishNotification({
          userId: order.buyerId,
          category: "orders",
          type: "order_cancelled",
          title: "Preorder refunded",
          body: `Order #${order.orderNumber} from ${drop.name} couldn't be fulfilled. You've been refunded in full.`,
          targetId: order.id,
          targetType: "order",
        }).catch(() => { /* notification is best-effort */ });
      }
    } catch (err) {
      if (err instanceof RefundError && err.code === "RELEASE_IN_PROGRESS") {
        summary.pending++;
        continue;
      }
      summary.errors++;
      logger.error({ err, dropId, orderId: order.id }, "Failed-drop refund did not complete; the job will retry");
    }
  }

  const [remaining] = rows<{ held: number; processing: number }>(await db.execute(sql`
    SELECT
      (SELECT count(*)::int FROM orders
        WHERE drop_id = ${dropId}::uuid AND charge_model = 'held' AND funds_state IN ('held', 'release_pending')) AS held,
      (SELECT count(*)::int FROM order_refunds r JOIN orders o ON o.id = r.order_id
        WHERE o.drop_id = ${dropId}::uuid AND r.state = 'processing') AS processing
  `));
  if ((remaining?.held ?? 0) === 0 && (remaining?.processing ?? 0) === 0) {
    const debt = await db.transaction(async (tx) => {
      await advanceDropEscrow(tx, dropId, "failed");
      return moveFailedDropShortfall(tx, dropId);
    });
    await announceFailedDropShortfall(debt);
    summary.state = "failed";
  }
  return summary;
}

/**
 * The scheduled safety net for all held money:
 *  1. Fail drops whose deadline passed with unshipped orders (auto-refund);
 *     complete them instead when every order already shipped.
 *  2. Keep retrying drops that are mid-failure.
 *  3. Finish per-order releases left behind by a crash or Stripe outage.
 *  4. Retry label-cost recovery for in-stock orders.
 *  5. One-page checkout: retry seller transfers that didn't go out, and give
 *     back stock held by abandoned payments (lib/money/cartTransfers.ts).
 */
export async function runMoneySweep(now = new Date()): Promise<{
  failedDrops: DropFailureSummary[];
  completedDrops: number;
  releasesSettled: number;
}> {
  const overdue = await db.select({ id: drops.id, ownerId: drops.ownerId, shipBy: drops.estimatedShipDate }).from(drops).where(and(
    inArray(drops.escrowState, [...DROP_OPEN_STATES]),
    lt(drops.fulfillmentDeadlineAt, now),
  ));
  const failedDrops: DropFailureSummary[] = [];
  let completedDrops = 0;
  for (const drop of overdue) {
    const [held] = await db.select({ id: orders.id }).from(orders).where(and(
      eq(orders.dropId, drop.id),
      eq(orders.chargeModel, "held"),
      eq(orders.fundsState, "held"),
    )).limit(1);
    if (held) {
      // Even an earlier/misconfigured fulfillment deadline cannot refund a
      // preorder before the seller's promised shipping day has finished.
      if (drop.shipBy && now < afterCalendarDay(drop.shipBy, await getSellerTimezone(drop.ownerId))) continue;
      failedDrops.push(await failDrop(drop.id, "deadline_passed", "system:drop-deadline"));
    } else {
      const [inFlight] = await db.select({ id: orders.id }).from(orders).where(and(
        eq(orders.dropId, drop.id), eq(orders.fundsState, "release_pending"),
      )).limit(1);
      if (!inFlight && await advanceDropEscrow(db, drop.id, "completed")) completedDrops++;
    }
  }

  const failing = await db.select({ id: drops.id, reason: drops.escrowFailureReason,
    ownerId: drops.ownerId, shipBy: drops.estimatedShipDate })
    .from(drops).where(eq(drops.escrowState, "failing"));
  for (const drop of failing) {
    if (failedDrops.some((d) => d.dropId === drop.id)) continue;
    if (drop.reason !== "seller_cancelled" && drop.shipBy &&
      now < afterCalendarDay(drop.shipBy, await getSellerTimezone(drop.ownerId))) continue;
    failedDrops.push(await failDrop(
      drop.id,
      drop.reason === "seller_cancelled" ? "seller_cancelled" : "deadline_passed",
      "system:drop-retry",
    ));
  }

  await sweepFailedDropShortfalls();
  const releasesSettled = await sweepOrderReleases({ now });

  const unrecovered = rows<{ id: string }>(await db.execute(sql`
    SELECT l.id FROM shipping_labels l JOIN orders o ON o.id = l.order_id
    WHERE o.charge_model IN ('destination', 'transfer') AND l.status = 'active'
      -- recoverLabelCost can only reverse an existing transfer; without one it
      -- skips the label, so such labels would refill every page forever.
      AND o.stripe_transfer_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM ledger_transactions t WHERE t.idempotency_key = 'label/' || l.id)
      AND NOT EXISTS (SELECT 1 FROM ledger_transactions t WHERE t.idempotency_key = 'label-recovery/' || l.id)
      AND NOT EXISTS (SELECT 1 FROM ledger_transactions t WHERE t.idempotency_key = 'label/' || l.id AND t.kind = 'label_paid_from_held')
    LIMIT 100
  `));
  for (const label of unrecovered) await recoverLabelCost(label.id);

  try {
    await sweepTransferOrders();
    await sweepGiftCardPayouts(giftCardStripe);
    await expireStockReservations({ now });
  } catch (error) {
    logger.error({ err: error }, "One-page checkout sweep failed; the next run retries");
  }

  return { failedDrops, completedDrops, releasesSettled };
}

/**
 * Financial dispute alerts have a transactional email channel independent of
 * marketing preferences. Both channels are attempted; failures propagate to
 * the existing webhook/reminder claim so it can retry. Email retries reuse the
 * same provider idempotency key, even when the push channel failed.
 */
import { db, disputes, orders, users } from "@workspace/db";
import { and, eq } from "drizzle-orm";
import { sendDisputeEmail } from "../brandthreadEmail";
import { resolveUserTimezone } from "../userTimezone";
import { logger } from "../logger";
import type { DisputeDeps } from "./webhook";

async function emailFinancialAlert(notification: Parameters<DisputeDeps["notify"]>[0]): Promise<void> {
  const kind = notification.type === "dispute_created" ? "created"
    : notification.type === "dispute_evidence_due" ? "evidence_due_soon" : null;
  if (!kind) return;
  const [row] = await db.select({
    email: users.email, timezone: users.timezone, savedTimezone: users.quietHoursTimezone,
    orderNumber: orders.orderNumber, amountCents: disputes.amountCents,
    currency: disputes.currency, evidenceDueBy: disputes.evidenceDueBy,
  }).from(disputes)
    .innerJoin(users, eq(users.clerkId, disputes.sellerId))
    .leftJoin(orders, eq(orders.id, disputes.orderId))
    .where(and(eq(disputes.id, notification.targetId), eq(disputes.sellerId, notification.userId)))
    .limit(1);
  if (!row?.email) {
    logger.warn({ disputeId: notification.targetId }, "Dispute email has no seller email recipient");
    return;
  }
  const sent = await sendDisputeEmail({
    ...row,
    to: row.email,
    kind,
    disputeId: notification.targetId,
    timezone: resolveUserTimezone({ userTimezone: row.timezone, quietHoursTimezone: row.savedTimezone }),
    idempotencyKey: kind === "created"
      ? `dispute-email/created/${notification.targetId}`
      : `dispute-email/evidence/${notification.targetId}/${row.evidenceDueBy?.getTime() ?? "unknown"}`,
  });
  if (!sent) throw new Error("Dispute email delivery failed");
}

export async function deliverDisputeAlert(
  notification: Parameters<DisputeDeps["notify"]>[0],
  notify: DisputeDeps["notify"],
): Promise<void> {
  const results = await Promise.allSettled([
    Promise.resolve().then(() => notify(notification)),
    emailFinancialAlert(notification),
  ]);
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
}

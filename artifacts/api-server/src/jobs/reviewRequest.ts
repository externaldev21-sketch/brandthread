import { marketingEmailEnabled, marketingUnsubscribeUrl } from "../lib/marketingEmail";
/**
 * Post-delivery review request job. The rule and the claim/notify flow live in
 * lib/reviewRequest.ts; this wires the database, notifications and email.
 */
import { and, eq, gte, isNotNull, lte, sql } from "drizzle-orm";
import { db, orders, orderReviewRequests, users } from "@workspace/db";
import { logger } from "../lib/logger";
import { canReceiveReminder } from "../lib/reminderRecipient";
import { publishNotification } from "../routes/notifications-feed";
import { sendReviewRequestEmail } from "../lib/brandthreadEmail";
import { isChannelEnabledForUser } from "../lib/notificationChannels";
import {
  REVIEW_REQUEST_AFTER_MS, REVIEW_REQUEST_MAX_AGE_MS,
  runReviewRequests as runRequests, type ReviewRequestDeps,
} from "../lib/reviewRequest";

const INTERVAL_MS = 60 * 60 * 1000;
const BATCH_LIMIT = 500;

// Unknown/nonterminal states fail closed. Resolved orders become eligible
// again naturally, without consuming their once-only review-request claim.
const noOpenIssues = sql`
  EXISTS (SELECT 1 FROM users u WHERE u.clerk_id = ${orders.buyerId}
    AND u.deleted_at IS NULL AND u.suspended_at IS NULL AND u.deletion_requested_at IS NULL)
  AND
  NOT EXISTS (SELECT 1 FROM returns r WHERE r.order_id = ${orders.id}
    AND r.status NOT IN ('denied', 'refunded', 'cancelled', 'closed', 'resolved', 'completed'))
  AND NOT EXISTS (SELECT 1 FROM order_problem_reports p WHERE p.order_id = ${orders.id}
    AND p.status NOT IN ('closed', 'resolved', 'dismissed'))
  AND NOT EXISTS (SELECT 1 FROM disputes d WHERE d.order_id = ${orders.id}
    AND d.status NOT IN ('won', 'lost', 'warning_closed'))
`;

export const dbReviewRequestDeps: ReviewRequestDeps = {
  async findCandidates(now) {
    return db.select({
      orderId: orders.id,
      buyerId: orders.buyerId,
      orderNumber: orders.orderNumber,
      status: orders.status,
      deliveredAt: orders.deliveredAt,
      totalCents: orders.totalCents,
      refundedCents: orders.refundedCents,
      autoRefundedAt: orders.autoRefundedAt,
      hasReview: sql<boolean>`EXISTS (SELECT 1 FROM reviews r WHERE r.order_id = ${orders.id} AND r.buyer_id = ${orders.buyerId})`,
      alreadyRequested: sql<boolean>`EXISTS (SELECT 1 FROM order_review_requests q WHERE q.order_id = ${orders.id})`,
      productName: sql<string | null>`(SELECT oi.product_name FROM order_items oi WHERE oi.order_id = ${orders.id} ORDER BY oi.id LIMIT 1)`,
    }).from(orders).where(and(
      eq(orders.status, "delivered"),
      isNotNull(orders.buyerId),
      lte(orders.deliveredAt, new Date(now.getTime() - REVIEW_REQUEST_AFTER_MS)),
      gte(orders.deliveredAt, new Date(now.getTime() - REVIEW_REQUEST_MAX_AGE_MS)),
      sql`NOT EXISTS (SELECT 1 FROM order_review_requests q WHERE q.order_id = ${orders.id})`,
      sql`NOT EXISTS (SELECT 1 FROM reviews r WHERE r.order_id = ${orders.id} AND r.buyer_id = ${orders.buyerId})`,
      noOpenIssues,
    )).limit(BATCH_LIMIT);
  },
  async claim(orderId, buyerId, now) {
    // Recheck at claim time as well as discovery, so a newly opened issue
    // between those two queries does not consume the reminder.
    const result = await db.execute(sql`
      INSERT INTO order_review_requests (order_id, buyer_id, sent_at)
      SELECT ${orders.id}, ${buyerId}, ${now} FROM orders
      WHERE ${orders.id} = ${orderId}::uuid AND ${noOpenIssues}
      ON CONFLICT (order_id) DO NOTHING RETURNING order_id
    `);
    return result.rows.length > 0;
  },
  async release(orderId) {
    await db.delete(orderReviewRequests).where(eq(orderReviewRequests.orderId, orderId));
  },
  async notify(notification) {
    if (await canReceiveReminder(notification.userId)) return publishNotification(notification);
  },
  async email(c) {
    if (!await canReceiveReminder(c.buyerId)) return false;
    if (!(await isChannelEnabledForUser(c.buyerId, "order", "email"))) return false;
    const [u] = await db.select({ email: users.email, preferences: users.notificationPreferences }).from(users).where(eq(users.clerkId, c.buyerId)).limit(1);
    if (!u?.email) return false;
    const unsubscribeUrl = marketingUnsubscribeUrl(c.buyerId, "review_request");
    if (!unsubscribeUrl || !marketingEmailEnabled(u.preferences, "review_request")) return false;
    return sendReviewRequestEmail({
      to: u.email,
      unsubscribeUrl,
      orderId: c.orderId,
      orderNumber: c.orderNumber,
      productName: c.productName,
      idempotencyKey: `review-request/${c.orderId}`,
    });
  },
};

export function runReviewRequests(now = new Date()) {
  return runRequests(now, dbReviewRequestDeps);
}

export function startReviewRequestJob(): void {
  setTimeout(() => { void runReviewRequests(); }, 7 * 60 * 1000);
  setInterval(() => { void runReviewRequests(); }, INTERVAL_MS);
  logger.info({ job: "reviewRequest", intervalMs: INTERVAL_MS }, "Review request job scheduled");
}

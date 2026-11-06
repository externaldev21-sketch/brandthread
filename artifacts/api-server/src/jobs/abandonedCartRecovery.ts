import { marketingEmailEnabled, marketingUnsubscribeUrl } from "../lib/marketingEmail";
/**
 * Abandoned Cart Recovery — server-side background job.
 *
 * At most two reminders per user/product, at least seven days apart,
 * starting 24 hours after the last cart change:
 * a push with its Activity row, plus an email. Items saved for later are
 * skipped.
 *
 * Reminder claims live separately from the replace-on-sync cart rows.
 *
 * Claim-before-notify: eligible cart items are claimed with a single
 * conditional UPDATE ... RETURNING before anything is sent. Postgres
 * serializes concurrent UPDATEs against the same rows, so if this job
 * overlaps itself or runs on more than one server instance only the run that
 * wins the row lock sees a given cart item in its RETURNING set. A given
 * user is therefore notified at most once per window, even under concurrent
 * execution.
 *
 * Each reminder applies the recipient's own switches: push and in-app via
 * publishNotification (Settings → Notifications → cart_reminders), email via
 * the email channel.
 */
import { db, users, products, productVariants } from "@workspace/db";
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { logger } from "../lib/logger";
import { publishNotification } from "../routes/notifications-feed";
import { sendAbandonedCartEmail, type EmailLineItem } from "../lib/brandthreadEmail";
import { isChannelEnabledForUser } from "../lib/notificationChannels";
import { scheduleJob } from "./runner";
import { canReceiveReminder } from "../lib/reminderRecipient";

export const REMINDER_AFTER_MS = 24 * 60 * 60 * 1000;
export const ITEM_REMINDER_COOLDOWN_MS = 7 * REMINDER_AFTER_MS;
const INTERVAL_MS = 10 * 60 * 1000;

type ClaimedRow = { userId: string; itemData: unknown; variantId: string; savedPriceCents: string };

/** Re-read immediately before each email, including changes during push delivery. */
async function currentEmailItems(rows: ClaimedRow[]): Promise<EmailLineItem[]> {
  const catalog = await db.select({
    variantId: productVariants.id, priceCents: productVariants.priceCents,
    name: products.name, size: productVariants.size, color: productVariants.color,
  }).from(productVariants).innerJoin(products, eq(products.id, productVariants.productId))
    .where(and(inArray(productVariants.id, rows.map(r => r.variantId)),
      gt(productVariants.stock, 0), eq(products.status, "active"), isNull(products.deletedAt)));
  const byVariant = new Map(catalog.map(r => [r.variantId, r]));
  return rows.flatMap(row => {
    const item = byVariant.get(row.variantId);
    if (!item || item.priceCents < 0 || item.priceCents * 100 > Number(row.savedPriceCents) * 110) return [];
    const saved = row.itemData as { quantity?: number };
    return [{
      productName: item.name, priceCents: item.priceCents,
      variantLabel: [item.size, item.color].filter(Boolean).join(" / ") || null,
      quantity: Math.max(1, Number(saved.quantity) || 1),
    }];
  });
}

function groupByUser(rows: ClaimedRow[]): Map<string, EmailLineItem[]> {
  const byUser = new Map<string, EmailLineItem[]>();
  for (const row of rows) {
    const item = (row.itemData ?? {}) as Partial<{ productName: string; variantTitle: string; quantity: number; priceCents: number }>;
    const list = byUser.get(row.userId) ?? [];
    list.push({
      productName: item.productName || "Item in your cart",
      variantLabel: item.variantTitle || null,
      quantity: Math.max(1, Number(item.quantity) || 1),
      priceCents: Math.max(0, Number(item.priceCents) || 0),
    });
    byUser.set(row.userId, list);
  }
  return byUser;
}

function itemSummary(items: EmailLineItem[]): string {
  const first = items[0]!.productName;
  return items.length === 1 ? first : `${first} and ${items.length - 1} more`;
}

export async function runCartReminders(now: Date = new Date()): Promise<{ pushed: number; emailed: number }> {
  let pushed = 0;
  let emailed = 0;
  const cutoff = new Date(now.getTime() - REMINDER_AFTER_MS);

  try {
    const result = await db.execute(sql`
      WITH eligible AS MATERIALIZED (
        SELECT
          c.user_id, p.id::text AS product_id, c.variant_id,
          c.item_data->>'priceCents' AS saved_price_cents,
          c.item_data::jsonb || jsonb_build_object('productName', p.name, 'priceCents', pv.price_cents,
            'variantTitle', concat_ws(' / ', pv.size, pv.color)) AS item_data
        FROM cart_items c
        JOIN product_variants pv ON pv.id::text = c.variant_id
        JOIN products p ON p.id = pv.product_id
        WHERE c.updated_at < ${cutoff} AND c.saved_for_later = false
          AND EXISTS (SELECT 1 FROM users u WHERE u.clerk_id = c.user_id
            AND u.deleted_at IS NULL AND u.suspended_at IS NULL AND u.deletion_requested_at IS NULL)
          AND pv.stock > 0 AND p.deleted_at IS NULL AND p.status = 'active'
          AND pv.price_cents >= 0
          AND CASE WHEN c.item_data->>'priceCents' ~ '^[0-9]{1,12}$'
            THEN pv.price_cents::numeric <= (c.item_data->>'priceCents')::numeric * 1.10
            ELSE false END
          AND (c.item_data->>'productId' IS NULL OR p.id::text = c.item_data->>'productId')
      ), claimed AS (
        INSERT INTO cart_reminder_history (user_id, product_id, reminder_count, last_reminded_at)
        SELECT DISTINCT user_id, product_id, 1, ${now}::timestamptz FROM eligible
        ON CONFLICT (user_id, product_id) DO UPDATE SET
          reminder_count = cart_reminder_history.reminder_count + 1,
          last_reminded_at = EXCLUDED.last_reminded_at
        WHERE cart_reminder_history.reminder_count < 2
          AND cart_reminder_history.last_reminded_at <= ${new Date(now.getTime() - ITEM_REMINDER_COOLDOWN_MS)}
        RETURNING user_id, product_id
      ), marked AS (
        UPDATE cart_items c SET notified_abandoned_at = ${now}, push_reminded_at = ${now}
        FROM claimed, product_variants pv
        WHERE c.user_id = claimed.user_id AND c.variant_id = pv.id::text
          AND pv.product_id::text = claimed.product_id
        RETURNING c.id
      )
      SELECT e.user_id AS "userId", e.item_data AS "itemData",
        e.variant_id AS "variantId", e.saved_price_cents AS "savedPriceCents"
      FROM eligible e JOIN claimed USING (user_id, product_id)
    `);
    const claimed = result.rows as ClaimedRow[];

    const byUser = groupByUser(claimed);
    const userIds = [...byUser.keys()];
    if (userIds.length === 0) return { pushed, emailed };

    // Push + Activity row. If this fails after the claim above committed,
    // the user misses this window's reminder rather than risk a duplicate.
    for (const [userId, items] of byUser) {
      if (!await canReceiveReminder(userId)) continue;
      try {
        await publishNotification({
          userId,
          category: "cart",
          pushCategory: "cart",
          type: "abandoned_cart",
          title: "Still in your cart",
          body: `${itemSummary(items)} ${items.length === 1 ? "is" : "are"} waiting.`,
          targetType: "cart",
          cta: "Open your cart",
        });
        pushed += 1;
      } catch (err) {
        logger.warn({ err, userId, job: "abandonedCartRecovery" }, "Cart reminder failed");
      }
    }

    const emails = await db
      .select({ clerkId: users.clerkId, email: users.email, preferences: users.notificationPreferences })
      .from(users)
      .where(inArray(users.clerkId, userIds));
    for (const { clerkId, email, preferences } of emails) {
      if (!await canReceiveReminder(clerkId)) continue;
      try {
        if (!email || !(await isChannelEnabledForUser(clerkId, "cart", "email"))) continue;
        const unsubscribeUrl = marketingUnsubscribeUrl(clerkId, "cart");
        if (!unsubscribeUrl || !marketingEmailEnabled(preferences, "cart")) continue;
        const currentItems = await currentEmailItems(claimed.filter(row => row.userId === clerkId));
        if (!currentItems.length) continue;
        const sent = await sendAbandonedCartEmail({
          to: email,
          unsubscribeUrl,
          items: currentItems,
          idempotencyKey: `abandoned-cart/${clerkId}/${now.toISOString().slice(0, 13)}`,
        });
        if (sent) emailed += 1;
      } catch (err) {
        logger.warn({ err, userId: clerkId, job: "abandonedCartRecovery" }, "Cart email reminder failed");
      }
    }
    logger.info({ job: "abandonedCartRecovery", notifiedUsers: userIds.length, pushed, emailed }, "Abandoned cart 24h reminders sent");
  } catch (err) {
    logger.error({ err, job: "abandonedCartRecovery" }, "Abandoned cart reminder job failed");
  }

  return { pushed, emailed };
}

export function startAbandonedCartJob(): void {
  scheduleJob("abandonedCartRecovery", () => runCartReminders(), { intervalMs: INTERVAL_MS, initialDelayMs: 5 * 60 * 1000 });
}

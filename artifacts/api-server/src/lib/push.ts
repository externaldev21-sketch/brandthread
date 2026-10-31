/**
 * Expo Push Notification utility.
 * Sends push messages via the Expo Push Service (no APNs/FCM credentials needed in dev).
 * In production, upgrade to direct APNs/FCM for higher throughput.
 */
import { activityMutes, db, follows, notificationBatchQueue, notificationDeliveries, notificationEvents, pushTokens, users } from "@workspace/db";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { logger } from "./logger";
import { withRetry } from "./retry";
import { isPromotionalPush, promoConsentAllows } from "./pushPolicy";
import { decidePushType, isPushPaused } from "./pushTypes";
import crypto from "node:crypto";
import { inferNotificationCategoryId, withNotificationCategoryData } from "./notificationCategories";

export interface PushPayload {
  title: string;
  body: string;
  data?: Record<string, unknown>;
  badge?: number;
  /**
   * Expo notification sound filename. The file must be registered in the
   * mobile app's expo-notifications config. Messages and all other categories
   * use the platform default unless a caller opts into a named sound.
   */
  sound?: string | null;
  /** Android notification channel, which must be configured in the app. */
  channelId?: string;
  /**
   * Promotional vs transactional. Normally inferred from `data.type` via
   * lib/pushPolicy.ts; set explicitly for any new marketing sender.
   */
  kind?: "transactional" | "promotional";
  /** The user asked for this exact push (e.g. a per-drop "notify me"). */
  explicitRequest?: boolean;
  silent?: boolean;
  /**
   * Product/target image shown in the expanded notification. Only https URLs
   * are forwarded (see safePushImageUrl). Android renders it natively; iOS
   * needs the Notification Service Extension (BT_IOS_RICH_PUSH=1 builds).
   */
  imageUrl?: string | null;
  /** Expo delivery priority; 'high' wakes the device (incoming calls). Omitted = Expo default. */
  priority?: "default" | "normal" | "high";
  /** iOS interruption level; 'time-sensitive' breaks through Focus (incoming calls). */
  interruptionLevel?: "active" | "critical" | "passive" | "time-sensitive";
  /**
   * Actionable notification category registered by the mobile app (see
   * lib/notificationCategories.ts). Inferred from `data` when omitted.
   */
  categoryId?: string;
}

/** The seller's new-order chime (artifacts/mobile/assets/sounds/order_received.wav). */
export const ORDER_SOUND_FILE = "order_received.wav";

/** Tips never inherit sales channels/sounds, including older queued payloads. */
export function isSellerTipsPush(payload: PushPayload, category?: string): boolean {
  const type = payload.data?.type;
  return category === "seller_tips" || payload.data?.category === "seller_tips"
    || type === "seller_weekly_summary"
    || (typeof type === "string" && type.startsWith("seller_nudge_"));
}

export function sellerTipsPushPayload(payload: PushPayload): PushPayload {
  return {
    ...payload, channelId: "default", sound: payload.silent ? null : "default",
    categoryId: undefined,
    data: { ...payload.data, category: "seller_tips" },
  };
}

/**
 * Seller Settings › Sounds & haptics › New order sound. When the seller turns
 * it off, new-order pushes use the standard notification sound instead of the
 * order chime. Every other sound is unchanged.
 */
export function resolvePushSound(
  sound: string | null | undefined,
  preferences: Record<string, boolean> | null | undefined,
): string | null | undefined {
  if (sound === ORDER_SOUND_FILE && preferences?.new_order_sound === false) return "default";
  return sound;
}

/** Bundled new-order sound (artifacts/mobile/assets/sounds, app.json expo-notifications). */
export { NEW_ORDER_PUSH_SOUND } from "./newOrderPushSound";
/** Android channel for new orders when the seller turned the sound off (app/_layout.tsx). */
export const SILENT_ORDERS_CHANNEL_ID = "orders_silent";
/** Seller preference key (users.notification_preferences) for the new-order sound. */
export const NEW_ORDER_SOUND_PREF = "new_order_sound";

/**
 * Settings > Notifications > "New order sound": when a seller turns it off,
 * new-order pushes are delivered silently and flagged so the app's
 * foreground banner also skips its sound and haptic.
 */
export function applyNewOrderSoundPreference(
  payload: PushPayload,
  preferences: Record<string, unknown> | null | undefined,
): PushPayload {
  if (payload.data?.type !== "new_order_received") return payload;
  if (preferences?.[NEW_ORDER_SOUND_PREF] !== false) return payload;
  return {
    ...payload,
    silent: true,
    sound: null,
    channelId: SILENT_ORDERS_CHANNEL_ID,
    data: { ...payload.data, silent: true },
  };
}

export type NotificationEventType = "receipt" | "open" | "tap";
/**
 * Send a push notification to all devices registered for a given Clerk user ID.
 * Fire-and-forget — errors are logged but not thrown.
 */
export type PushEventCategory =
  | "drop"
  | "message"
  | "order"
  | "social"
  | "production"
  | "payout"
  | "dispute"
  | "subscription"
  | "stock"
  | "fulfillment"
  | "return"
  | "live"
  | "cart"
  | "announcement"
  | "giveaway"
  | "seller_tips"
  // Saved items alerts (restock / price drop). Published with feed category
  // "stock" and an explicit pushCategory, so it has no feed-category alias.
  | "saved";

const PUSH_CATEGORY_BY_FEED_CATEGORY: Readonly<Record<string, PushEventCategory>> = {
  drop: "drop",
  drops: "drop",
  message: "message",
  messages: "message",
  order: "order",
  orders: "order",
  seller_tips: "seller_tips",
  social: "social",
  production: "production",
  payout: "payout",
  payouts: "payout",
  finance: "payout",
  money: "payout",
  dispute: "dispute",
  disputes: "dispute",
  stock: "stock",
  pricing: "stock",
  fulfillment: "fulfillment",
  return: "return",
  returns: "return",
  live: "live",
  cart: "cart",
  // Seller follower broadcasts ("announcement") and giveaway results.
  announcement: "announcement",
  announcements: "announcement",
  giveaway: "giveaway",
  giveaways: "giveaway",
  // A buyer's review of the seller (routes/reviews.ts).
  review: "social",
  reviews: "social",
};

/**
 * Feed categories are presentation labels and may be pluralized, while push
 * preferences are keyed by event categories. Keep that translation here so a
 * publisher cannot accidentally create an in-app-only notification.
 *
 * An unmapped category is a programming error. Throwing outside production
 * makes it visible during development and CI; production keeps the feed
 * notification but logs the problem rather than inventing a preference key.
 */
/** Like normalizePushEventCategory, but returns undefined instead of throwing. */
export function pushCategoryForFeedCategory(feedCategory: string): PushEventCategory | undefined {
  return PUSH_CATEGORY_BY_FEED_CATEGORY[feedCategory.trim().toLowerCase()];
}

export function normalizePushEventCategory(
  feedCategory: string,
): PushEventCategory | undefined {
  const normalizedCategory = feedCategory.trim().toLowerCase();
  const pushCategory = PUSH_CATEGORY_BY_FEED_CATEGORY[normalizedCategory];
  if (pushCategory) {
    return pushCategory;
  }

  const message = `No push event category mapping for notification feed category "${feedCategory}"`;
  if (process.env.NODE_ENV !== "production") {
    throw new Error(message);
  }
  logger.warn({ feedCategory }, message);
  return undefined;
}

export interface ExpoPushMessage {
  to: string;
  title: string;
  /** iOS only: shown under the title. Used for the account label on multi-account devices. */
  subtitle?: string;
  body: string;
  data: Record<string, unknown>;
  sound: string | null;
  badge?: number;
  channelId?: string;
  priority?: "default" | "normal" | "high";
  interruptionLevel?: "active" | "critical" | "passive" | "time-sensitive";
  categoryId?: string;
  /** Expo push API: image shown in the expanded notification. */
  richContent?: { image: string };
  /** Expo push API (iOS): lets the Notification Service Extension attach the image. */
  mutableContent?: boolean;
  /** Expo push API: category id registered on the device (action buttons). */
}

const MAX_PUSH_IMAGE_URL_LENGTH = 2048;
/**
 * The image URL is also mirrored into `data.imageUrl` so the iOS service
 * extension can always find it, but only when short enough that the doubled
 * URL cannot push the APNs payload past its 4 KB limit.
 */
const MAX_MIRRORED_IMAGE_URL_LENGTH = 1024;

/** Only absolute https image URLs are forwarded to the device. */
export function safePushImageUrl(url: string | null | undefined): string | undefined {
  if (typeof url !== "string" || !url || url.length > MAX_PUSH_IMAGE_URL_LENGTH) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** True for an IANA timezone the server's Intl implementation recognises. */
export function isValidTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function preferenceKey(accountType: string | null, category: PushEventCategory): string | null {
  if (category === "seller_tips") return "seller_tips";
  if (accountType === "seller") {
    const sellerPreferences: Partial<Record<PushEventCategory, string>> = {
      order: "new_orders",
      production: "production_milestones",
      payout: "payout_confirmations",
      message: "customer_messages",
      dispute: "disputes",
      subscription: "subscription_trial",
      stock: "inventory_alerts",
      fulfillment: "new_orders",
      social: "friend_activity",
      announcement: "seller_announcements",
    };
    return sellerPreferences[category] ?? null;
  }
  const buyerPreferences: Partial<Record<PushEventCategory, string>> = {
    drop: "new_drops",
    message: "messages",
    order: "order_updates",
    social: "friend_activity",
    stock: "price_alerts",
    return: "return_updates",
    live: "new_drops",
    cart: "cart_reminders",
    announcement: "seller_announcements",
    saved: "saved_alerts",
  };
  return buyerPreferences[category] ?? null;
}

export interface PushTokenTarget {
  token: string;
  platform?: string | null;
  /** Another signed-in account on this device also receives pushes here. */
  sharedWithOtherAccount?: boolean;
}

/**
 * On a device signed in to more than one account, every push says which
 * account it is for: iOS shows "@handle" as the subtitle; Android has no
 * subtitle, so the title is prefixed instead. Single-account devices are
 * unchanged.
 */
export function accountLabelledContent(
  target: PushTokenTarget,
  title: string,
  accountHandle: string | null | undefined,
): { title: string; subtitle?: string } {
  const handle = (accountHandle ?? "").trim().replace(/^@/, "");
  if (!target.sharedWithOtherAccount || !handle) return { title };
  if (target.platform === "android") return { title: `@${handle} · ${title}` };
  return { title, subtitle: `@${handle}` };
}

export function buildExpoPushMessages(
  tokens: PushTokenTarget[],
  payload: PushPayload,
  accountHandle?: string | null,
): ExpoPushMessage[] {
  if (isSellerTipsPush(payload)) payload = sellerTipsPushPayload(payload);
  const image = safePushImageUrl(payload.imageUrl);
  const safeBadge = typeof payload.badge === "number" && Number.isFinite(payload.badge) ? Math.max(0, Math.floor(payload.badge)) : undefined;
  const categoryId = payload.categoryId ?? inferNotificationCategoryId(payload.data);
  return tokens.map((token) => {
    const labelled = accountLabelledContent(token, payload.title, accountHandle);
    return {
      to: token.token,
      title: labelled.title,
      ...(labelled.subtitle ? { subtitle: labelled.subtitle } : {}),
      body: payload.body,
      data: withNotificationCategoryData(image && image.length <= MAX_MIRRORED_IMAGE_URL_LENGTH ? {...(payload.data ?? {}), imageUrl: image} : payload.data ?? {}, categoryId),
      sound: payload.silent ? null : (payload.sound ?? "default"),
      badge: safeBadge,
      ...(image ? {richContent: {image}, mutableContent: true} : {}),
      ...(payload.data && "widgetDelta" in payload.data ? { mutableContent: true } : {}),
      channelId: payload.channelId,
      ...(categoryId !== undefined ? { categoryId } : {}),
      ...(payload.priority ? { priority: payload.priority } : {}),
      ...(payload.interruptionLevel ? { interruptionLevel: payload.interruptionLevel } : {}),
    };
  });
}

/** Keep stable-ID retries limited to token deliveries that are not sent. */
export function unsentPushTokens<T extends { token: string }>(
  tokens: T[],
  sentTokens: Iterable<string>,
): T[] {
  const sent = new Set(sentTokens);
  return tokens.filter((token) => !sent.has(token.token));
}

/**
 * True when `now` (a moment in the given IANA timezone) falls inside a
 * quiet-hours window described as local "HH:MM" wall-clock bounds. Windows
 * that wrap midnight (e.g. 22:00 → 07:00) are supported.
 */
export function isWithinQuietHours(
  now: Date,
  start: string | null | undefined,
  end: string | null | undefined,
  timezone: string | null | undefined,
): boolean {
  if (!start || !end) return false;
  const parts = new Intl.DateTimeFormat("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: timezone || "UTC",
  }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
  const nowMinutes = hour * 60 + minute;
  const toMinutes = (hhmm: string) => {
    const [h, m] = hhmm.split(":").map(Number);
    return (h || 0) * 60 + (m || 0);
  };
  const startMinutes = toMinutes(start);
  const endMinutes = toMinutes(end);
  if (Number.isNaN(startMinutes) || Number.isNaN(endMinutes)) return false;
  if (startMinutes === endMinutes) return false;
  if (startMinutes < endMinutes) {
    return nowMinutes >= startMinutes && nowMinutes < endMinutes;
  }
  // Window wraps midnight, e.g. 22:00 → 07:00.
  return nowMinutes >= startMinutes || nowMinutes < endMinutes;
}

export async function sendPushToUser(
  userId: string,
  payload: PushPayload,
  category?: PushEventCategory,
  analyticsOwnerId = userId,
  options: { throwOnFailure?: boolean } = {},
): Promise<boolean> {
  if (isSellerTipsPush(payload, category)) {
    category = "seller_tips";
    payload = sellerTipsPushPayload(payload);
  }
  let delivered = true;
  try {
    const [recipient] = await db
      .select({
        accountType: users.accountType,
        ageBand: users.ageBand,
        underageBlockedAt: users.underageBlockedAt,
        deletedAt: users.deletedAt,
        preferences: users.notificationPreferences,
        pushEnabled: users.pushEnabled,
        quietHoursStart: users.quietHoursStart,
        quietHoursEnd: users.quietHoursEnd,
        quietHoursTimezone: users.quietHoursTimezone,
        username: users.username,
      })
      .from(users)
      .where(eq(users.clerkId, userId))
      .limit(1);

    // Master switch: skip push entirely (the in-app feed row still exists —
    // that write happens in publishNotification() before this is called).
    if (!recipient || !["13_17", "18_plus"].includes(recipient.ageBand ?? "")
      || recipient.underageBlockedAt || recipient.deletedAt || recipient.pushEnabled === false) return false;

    // Guideline 4.5.4: promotional pushes need an explicit opt-in (default
    // OFF). Transactional pushes are never affected by this check.
    // Read separately so a deploy that precedes migration 260 (column missing)
    // only blocks promotional pushes; transactional pushes never depend on it.
    if (isPromotionalPush(payload) && payload.explicitRequest !== true) {
      let promoPushOptIn = false;
      try {
        const [row] = await db
          .select({ promoPushOptIn: users.promoPushOptIn })
          .from(users)
          .where(eq(users.clerkId, userId))
          .limit(1);
        promoPushOptIn = row?.promoPushOptIn === true;
      } catch (err) {
        logger.warn({ err }, "Promo push opt-in unreadable; treating as not opted in");
      }
      if (!promoConsentAllows(payload, { promoPushOptIn })) return false;
    }

    if (
      isWithinQuietHours(
        new Date(),
        recipient?.quietHoursStart,
        recipient?.quietHoursEnd,
        recipient?.quietHoursTimezone,
      )
    ) {
      return false;
    }

    if (category) {
      const key = preferenceKey(recipient?.accountType ?? null, category);
      if (key && recipient?.preferences?.[key] === false) return false;
      // "Mute <category> alerts" from the Activity menu (activity_mutes `push:` key).
      const [categoryMute] = await db
        .select({ muteKey: activityMutes.muteKey })
        .from(activityMutes)
        .where(and(eq(activityMutes.userId, userId), eq(activityMutes.muteKey, `push:${category}`)))
        .limit(1);
      if (categoryMute) return false;
    }

    // Settings → Notifications → Pause all. Read separately so a deploy that
    // precedes migration 281 keeps sending instead of failing every push.
    try {
      const [pause] = await db
        .select({ pushPausedUntil: users.pushPausedUntil })
        .from(users)
        .where(eq(users.clerkId, userId))
        .limit(1);
      if (isPushPaused(pause?.pushPausedUntil)) return false;
    } catch (err) {
      logger.warn({ err }, "Push pause unreadable; sending");
    }

    // Per-type settings (lib/pushTypes.ts): Off, or "From profiles I follow".
    const typeDecision = decidePushType(
      recipient?.preferences as Record<string, unknown> | null | undefined,
      payload.data?.type,
      typeof payload.data?.actorId === "string" ? payload.data.actorId : null,
    );
    if (typeDecision === "skip") return false;
    if (typeDecision === "needs_follow_check") {
      const [followRow] = await db
        .select({ followingId: follows.followingId })
        .from(follows)
        .where(and(eq(follows.followerId, userId), eq(follows.followingId, String(payload.data?.actorId))))
        .limit(1);
      if (!followRow) return false;
    }

    const ownTokens = await db
      .select({ token: pushTokens.token, platform: pushTokens.platform })
      .from(pushTokens)
      .where(and(eq(pushTokens.userId, userId), eq(pushTokens.isActive, true)));

    if (!ownTokens.length) return false;

    // Devices also signed in to another account get the account label.
    const sharedRows = await db
      .select({ token: pushTokens.token })
      .from(pushTokens)
      .where(and(
        inArray(pushTokens.token, ownTokens.map((t) => t.token)),
        ne(pushTokens.userId, userId),
        eq(pushTokens.isActive, true),
      ));
    const shared = new Set(sharedRows.map((r) => r.token));
    const tokens: PushTokenTarget[] = ownTokens.map((t) => ({
      token: t.token,
      platform: t.platform,
      sharedWithOtherAccount: shared.has(t.token),
    }));
    const accountHandle = recipient?.username ?? null;

    const notificationId =
      typeof payload.data?.notificationId === "string" && payload.data.notificationId
        ? payload.data.notificationId
        : crypto.randomUUID();
    const enrichedPayload: PushPayload = applyNewOrderSoundPreference({
      ...payload,
      sound: resolvePushSound(payload.sound, recipient?.preferences),
      // accountId: which signed-in account this is for, so a tap can switch
      // to it first (mobile lib/notificationNavigation.ts).
      data: {
        ...(payload.data ?? {}),
        notificationId,
        accountId: userId,
        ...(accountHandle ? { accountHandle } : {}),
      },
    }, recipient?.preferences);
    // Stable notification IDs are also the delivery idempotency key. Never
    // include a token whose delivery is already sent: a second token failing
    // must not cause a successful device to receive the same push again.
    const sentRows = await db
      .select({ pushToken: notificationDeliveries.pushToken })
      .from(notificationDeliveries)
      .where(and(
        eq(notificationDeliveries.notificationId, notificationId),
        eq(notificationDeliveries.status, "sent"),
      ));
    const pendingTokens = unsentPushTokens(tokens, sentRows.map((row) => row.pushToken));
    if (!pendingTokens.length) return true;
    const messages = buildExpoPushMessages(pendingTokens, enrichedPayload, accountHandle);

    // Expo Push Service accepts up to 100 messages per request
    const chunks: Array<{ messages: typeof messages; tokenRows: typeof tokens }> = [];
    for (let i = 0; i < messages.length; i += 100) {
      chunks.push({
        messages: messages.slice(i, i + 100),
        tokenRows: pendingTokens.slice(i, i + 100),
      });
    }

    await Promise.all(
      chunks.map(async ({ messages: chunk, tokenRows }) => {
        const deliveryRows = await db.insert(notificationDeliveries).values(
          tokenRows.map((token) => ({
            notificationId,
            userId,
            ownerId: analyticsOwnerId,
            pushToken: token.token,
          })),
        ).onConflictDoUpdate({
          target: [notificationDeliveries.notificationId, notificationDeliveries.pushToken],
          // Never reset a successful device when another device needs retry.
          set: { status: "queued", providerMessageId: null, providerStatus: null, providerError: null, sentAt: null, providerResultAt: null },
          where: sql`${notificationDeliveries.status} <> 'sent'`,
        }).returning({ id: notificationDeliveries.id, pushToken: notificationDeliveries.pushToken });

        // Close the race between the sent-token read and this upsert.
        const rowsByToken = new Map(deliveryRows.map((row) => [row.pushToken, row]));
        const sendableTokenRows = tokenRows.filter((token) => rowsByToken.has(token.token));
        const sendableRows = sendableTokenRows.map((token) => rowsByToken.get(token.token)!);
        const sendableMessages = buildExpoPushMessages(sendableTokenRows, enrichedPayload, accountHandle);
        if (!sendableRows.length) return;

        let response: Response;
        try {
          // Delivery rows were already claimed as "queued" above (per-token,
          // excluding anything already "sent"), so retrying this request on a
          // transient network failure cannot double-deliver a push that
          // already succeeded — at worst it resends to a device that never
          // got a response back the first time, which Expo's push channel is
          // already at-least-once for.
          response = await withRetry(
            () => fetch("https://exp.host/--/api/v2/push/send", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Accept-Encoding": "gzip, deflate",
              },
              body: JSON.stringify(sendableMessages),
            }),
            { label: "push.expoSend" },
          );
        } catch (err) {
          await Promise.all(sendableRows.map((row) =>
            db.update(notificationDeliveries).set({
              status: "provider_error",
              providerError: err instanceof Error ? err.message : "Push provider request failed",
              providerResultAt: new Date(),
            }).where(eq(notificationDeliveries.id, row.id)),
          ));
          logger.warn({ err, category }, "Push notification send failed");
          delivered = false;
          return;
        }

        let providerResults: Array<{ status?: string; id?: string; message?: string; details?: { error?: string } }> = [];
        try {
          const body = await response.json() as { data?: typeof providerResults };
          providerResults = Array.isArray(body.data) ? body.data : [];
        } catch {
          // A non-JSON provider response is recorded as a provider error below.
        }

        await Promise.all(sendableRows.map((row, index) => {
          const result = providerResults[index];
          const ok = response.ok && result?.status === "ok";
          if (!ok) delivered = false;
          const providerError = result?.message ?? result?.details?.error
            ?? (!response.ok ? `Push provider returned HTTP ${response.status}` : "Push provider rejected notification");
          if (result?.details?.error === "DeviceNotRegistered") {
            deactivatePushToken(row.pushToken, "DeviceNotRegistered").catch((err) =>
              logger.warn({ err, token: row.pushToken }, "Failed to deactivate unregistered push token"));
          }
          return db.update(notificationDeliveries).set({
            status: ok ? "sent" : "provider_error",
            providerMessageId: result?.id ?? null,
            providerStatus: result?.status ?? null,
            providerError: ok ? null : providerError,
            sentAt: ok ? new Date() : null,
            providerResultAt: new Date(),
          }).where(eq(notificationDeliveries.id, row.id));
        }));
      }),
    );
    // A provider rejection is a failed immediate delivery and must remain
    // retryable for durable reminder workers.
    if (!delivered && options.throwOnFailure) throw new Error("Push provider delivery failed");
    return delivered;
  } catch (err) {
    logger.warn({ err, category }, "Push notification delivery failed");
    if (options.throwOnFailure) throw err;
    return false;
  }
}

/** Mark a push token inactive so future sends skip it. Idempotent. */
export async function deactivatePushToken(token: string, reason: string): Promise<void> {
  await db.update(pushTokens).set({
    isActive: false,
    deactivatedAt: new Date(),
    deactivatedReason: reason,
    updatedAt: new Date(),
  }).where(eq(pushTokens.token, token));
}

const EXPO_RECEIPT_BATCH_SIZE = 300;

/**
 * Poll Expo's push receipt API for deliveries whose Expo "ticket" was
 * accepted (status "sent", we have a providerMessageId) but whose final
 * receipt hasn't been checked yet. Expo recommends checking receipts
 * 15 minutes to a few hours after sending. Deactivates tokens the receipt
 * reports as DeviceNotRegistered. Returns counts for logging/tests.
 */
export async function reconcilePushReceipts(options?: { limit?: number }): Promise<{
  checked: number;
  deactivated: number;
}> {
  const limit = options?.limit ?? 500;
  const pending = await db
    .select({
      id: notificationDeliveries.id,
      pushToken: notificationDeliveries.pushToken,
      providerMessageId: notificationDeliveries.providerMessageId,
    })
    .from(notificationDeliveries)
    .where(and(
      eq(notificationDeliveries.status, "sent"),
      sql`${notificationDeliveries.providerMessageId} IS NOT NULL`,
      sql`${notificationDeliveries.receiptCheckedAt} IS NULL`,
    ))
    .limit(limit);

  if (!pending.length) return { checked: 0, deactivated: 0 };

  let deactivated = 0;
  for (let i = 0; i < pending.length; i += EXPO_RECEIPT_BATCH_SIZE) {
    const chunk = pending.slice(i, i + EXPO_RECEIPT_BATCH_SIZE);
    const ids = chunk.map((row) => row.providerMessageId!).filter(Boolean);
    if (!ids.length) continue;

    let receipts: Record<string, { status?: string; details?: { error?: string } }> = {};
    try {
      const response = await fetch("https://exp.host/--/api/v2/push/getReceipts", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept-Encoding": "gzip, deflate" },
        body: JSON.stringify({ ids }),
      });
      const body = await response.json() as { data?: typeof receipts };
      receipts = body.data ?? {};
    } catch (err) {
      logger.warn({ err }, "Failed to fetch Expo push receipts");
      continue;
    }

    await Promise.all(chunk.map(async (row) => {
      const receipt = row.providerMessageId ? receipts[row.providerMessageId] : undefined;
      if (!receipt) return; // Not ready yet — Expo may still be processing it.
      const error = receipt.details?.error;
      if (error === "DeviceNotRegistered") {
        await deactivatePushToken(row.pushToken, "DeviceNotRegistered");
        deactivated += 1;
      }
      await db.update(notificationDeliveries).set({
        receiptCheckedAt: new Date(),
        providerStatus: receipt.status ?? null,
        providerError: error ?? null,
      }).where(eq(notificationDeliveries.id, row.id));
    }));
  }

  return { checked: pending.length, deactivated };
}

/**
 * Batching for high-frequency, low-priority events (e.g. product likes).
 * Enqueues a collapse-window row instead of publishing immediately; a
 * periodic job (jobs/notificationBatchFlush.ts) later turns each row into a
 * single publishNotification() call. Returns the row's running count.
 */
export async function enqueueBatchedNotification(input: {
  userId: string;
  category: string;
  type: string;
  targetId?: string;
  targetType?: string;
  actorName?: string;
  cta?: string;
}): Promise<number> {
  const [row] = await db
    .insert(notificationBatchQueue)
    .values({
      userId: input.userId,
      category: input.category,
      type: input.type,
      targetId: input.targetId ?? null,
      targetType: input.targetType ?? null,
      cta: input.cta ?? null,
      actorNames: input.actorName ? [input.actorName] : [],
    })
    .onConflictDoUpdate({
      target: [
        notificationBatchQueue.userId,
        notificationBatchQueue.category,
        notificationBatchQueue.type,
        notificationBatchQueue.targetId,
      ],
      set: {
        count: sql`${notificationBatchQueue.count} + 1`,
        lastEventAt: new Date(),
        actorNames: input.actorName
          ? sql`(CASE WHEN jsonb_array_length(${notificationBatchQueue.actorNames}) < 3
                 THEN ${notificationBatchQueue.actorNames} || ${JSON.stringify([input.actorName])}::jsonb
                 ELSE ${notificationBatchQueue.actorNames} END)`
          : notificationBatchQueue.actorNames,
      },
    })
    .returning({ count: notificationBatchQueue.count });

  return row?.count ?? 1;
}

export function stableNotificationId(...parts: string[]): string {
  const hex = crypto.createHash("sha256").update(parts.join("\u001f")).digest("hex").slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`;
}

export async function recordNotificationEvent(input: {
  userId: string;
  ownerId?: string;
  notificationId: string;
  eventType: NotificationEventType;
  eventKey?: string;
  deliveryId?: string;
  occurredAt?: Date;
}): Promise<boolean> {
  const eventKey = input.eventKey
    ?? `${input.userId}:${input.notificationId}:${input.eventType}`;
  const inserted = await db.insert(notificationEvents).values({
    userId: input.userId,
    ownerId: input.ownerId ?? input.userId,
    notificationId: input.notificationId,
    deliveryId: input.deliveryId ?? null,
    eventType: input.eventType,
    eventKey,
    occurredAt: input.occurredAt ?? new Date(),
  }).onConflictDoNothing({ target: notificationEvents.eventKey }).returning({ id: notificationEvents.id });
  return inserted.length > 0;
}

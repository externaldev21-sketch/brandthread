import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  recipient: undefined as Record<string, unknown> | undefined,
  tokenQueries: 0,
  promoColumnMissing: false,
}));

vi.mock("@workspace/db", () => {
  const usersTable = {
    accountType: "accountType",
    notificationPreferences: "prefs",
    pushEnabled: "pushEnabled",
    promoPushOptIn: "promoPushOptIn",
    quietHoursStart: "qs",
    quietHoursEnd: "qe",
    quietHoursTimezone: "qz",
    clerkId: "clerkId",
  };
  const pushTokensTable = { token: "token", userId: "userId", isActive: "isActive" };
  const activityMutesTable = { userId: "userId", muteKey: "muteKey" };
  const db = {
    select: (fields: Record<string, unknown>) => ({
      from: (table: unknown) => ({
        where: () => {
          const promoOnly = Object.keys(fields).length === 1 && "promoPushOptIn" in fields;
          if (promoOnly && state.promoColumnMissing) {
            const err = new Error('column "promo_push_opt_in" does not exist');
            return { then: (_res: unknown, rej: (e: Error) => void) => rej(err), limit: async () => { throw err; } };
          }
          // No "Mute <category> alerts" key for this recipient.
          if (table === activityMutesTable) return Object.assign(Promise.resolve([]), { limit: async () => [] });
          const isTokens = table === pushTokensTable;
          if (isTokens) state.tokenQueries += 1;
          const result = isTokens ? [] : state.recipient ? [state.recipient] : [];
          // A delivered push only gets as far as the (empty) token lookup.
          return Object.assign(Promise.resolve(result), { limit: async () => result });
        },
      }),
    }),
  };
  return {
    db,
    users: usersTable,
    pushTokens: pushTokensTable,
    activityMutes: activityMutesTable,
    notificationDeliveries: {},
    notificationBatchQueue: {},
    notificationEvents: {},
  };
});

import { sendPushToUser, buildExpoPushMessages, preferenceKey } from "./push";
import { isPromotionalPush, promoConsentAllows, PROMOTIONAL_PUSH_TYPES } from "./pushPolicy";

const base = { accountType: "buyer", ageBand: "18_plus", underageBlockedAt: null, deletedAt: null, preferences: {}, pushEnabled: true, quietHoursStart: null, quietHoursEnd: null, quietHoursTimezone: "UTC" };

beforeEach(() => {
  state.tokenQueries = 0;
  state.recipient = undefined;
  state.promoColumnMissing = false;
});

describe("promotional push classification", () => {
  it.each([...PROMOTIONAL_PUSH_TYPES, "seller_nudge_future_tip"])("%s requires affirmative promotional consent", async (type) => {
    expect(isPromotionalPush({ data: { type } })).toBe(true);
    for (const promoPushOptIn of [undefined, null, false]) {
      expect(promoConsentAllows({ data: { type } }, { promoPushOptIn })).toBe(false);
    }
    state.recipient = { ...base, promoPushOptIn: false };
    expect(await sendPushToUser("u1", { title: "Tip", body: "x", data: { type } }, "seller_tips")).toBe(false);
    expect(state.tokenQueries).toBe(0);
    expect(promoConsentAllows({ data: { type } }, { promoPushOptIn: true })).toBe(true);
  });
  it("classifies marketing types as promotional and orders/messages as transactional", () => {
    for (const type of ["drop_live", "new_product", "price_drop", "back_in_stock", "abandoned_cart"]) {
      expect(isPromotionalPush({ data: { type } })).toBe(true);
    }
    for (const type of ["order_confirmed", "new_order_received", "message", "payout_sent", "trial_ending", "post_like"]) {
      expect(isPromotionalPush({ data: { type } })).toBe(false);
    }
    expect(isPromotionalPush({ kind: "promotional", data: { type: "order_confirmed" } })).toBe(true);
    expect(isPromotionalPush({ kind: "transactional", data: { type: "drop_live" } })).toBe(false);
  });

  it("treats a missing or null opt-in as not opted in", () => {
    expect(promoConsentAllows({ data: { type: "drop_live" } }, undefined)).toBe(false);
    expect(promoConsentAllows({ data: { type: "drop_live" } }, { promoPushOptIn: null })).toBe(false);
    expect(promoConsentAllows({ data: { type: "drop_live" } }, { promoPushOptIn: true })).toBe(true);
    expect(promoConsentAllows({ data: { type: "order_confirmed" } }, { promoPushOptIn: false })).toBe(true);
  });
});

describe("sendPushToUser promotional chokepoint", () => {
  it("uses the tips switch, never the new-orders switch, even for legacy queued tips", async () => {
    expect(preferenceKey("seller", "seller_tips")).toBe("seller_tips");
    expect(preferenceKey("both", "seller_tips")).toBe("seller_tips");
    const payload = { title: "Set up", body: "x", data: { type: "seller_nudge_no_product", category: "orders" } };
    state.recipient = { ...base, accountType: "seller", promoPushOptIn: true, preferences: { new_orders: false, seller_tips: true } };
    await sendPushToUser("u1", payload, "order");
    expect(state.tokenQueries).toBe(1);
    state.tokenQueries = 0;
    state.recipient = { ...base, accountType: "seller", promoPushOptIn: true, preferences: { new_orders: true, seller_tips: false } };
    await sendPushToUser("u1", payload, "order");
    expect(state.tokenQueries).toBe(0);
  });

  it.each(["seller_nudge_no_product", "seller_weekly_summary"])("%s cannot inherit the sales channel or chime", (type) => {
    const [message] = buildExpoPushMessages([{ token: "ExponentPushToken[test]", platform: "android" }], {
      title: "Tip", body: "x", data: { type, category: "orders" },
      channelId: "orders", sound: "order_received.wav", categoryId: "new_order",
    });
    expect(message.channelId).toBe("default");
    expect(message.sound).toBe("default");
    expect(message.data?.category).toBe("seller_tips");
    expect(message.categoryId).toBeUndefined();
  });
  it("blocks promotional pushes when promo opt-in is off (default)", async () => {
    state.recipient = { ...base, promoPushOptIn: false };
    const sent = await sendPushToUser("u1", { title: "Drop is live!", body: "x", data: { type: "drop_live" } }, "drop");
    expect(sent).toBe(false);
    expect(state.tokenQueries).toBe(0);
  });

  it("blocks promotional pushes even when the transactional drop toggle is on", async () => {
    state.recipient = { ...base, preferences: { new_drops: true, price_alerts: true }, promoPushOptIn: false };
    await sendPushToUser("u1", { title: "Price drop", body: "x", data: { type: "price_drop" } }, "stock");
    await sendPushToUser("u1", { title: "New", body: "x", kind: "promotional" }, "drop");
    expect(state.tokenQueries).toBe(0);
  });

  it("allows promotional pushes after explicit opt-in (reaches token lookup)", async () => {
    state.recipient = { ...base, promoPushOptIn: true };
    await sendPushToUser("u1", { title: "Drop is live!", body: "x", data: { type: "drop_live" } }, "drop");
    expect(state.tokenQueries).toBe(1);
  });

  it("allows a per-drop explicit 'notify me' request without the global promo opt-in", async () => {
    state.recipient = { ...base, promoPushOptIn: false };
    await sendPushToUser("u1", { title: "Drop is live!", body: "x", data: { type: "drop_live" }, explicitRequest: true }, "drop");
    expect(state.tokenQueries).toBe(1);
  });

  it("never blocks transactional pushes when promo opt-in is off", async () => {
    state.recipient = { ...base, promoPushOptIn: false };
    for (const [type, cat] of [
      ["order_confirmed", "order"],
      ["message", "message"],
      ["payout_sent", "payout"],
      ["trial_ending", "subscription"],
    ] as const) {
      await sendPushToUser("u1", { title: "t", body: "b", data: { type } }, cat);
    }
    expect(state.tokenQueries).toBe(4);
  });

  it("still honours the master switch and category toggles for promo opt-ins", async () => {
    state.recipient = { ...base, promoPushOptIn: true, pushEnabled: false };
    await sendPushToUser("u1", { title: "t", body: "b", data: { type: "drop_live" } }, "drop");
    state.recipient = { ...base, promoPushOptIn: true, preferences: { new_drops: false } };
    await sendPushToUser("u1", { title: "t", body: "b", data: { type: "drop_live" } }, "drop");
    expect(state.tokenQueries).toBe(0);
  });

  it("missing promo column (migration 260 not applied): blocks promo, still sends transactional", async () => {
    state.promoColumnMissing = true;
    state.recipient = { ...base };
    const promo = await sendPushToUser("u1", { title: "t", body: "b", data: { type: "drop_live" } }, "drop");
    expect(promo).toBe(false);
    expect(state.tokenQueries).toBe(0);
    await sendPushToUser("u1", { title: "t", body: "b", data: { type: "order_confirmed" } }, "order");
    expect(state.tokenQueries).toBe(1);
  });
});

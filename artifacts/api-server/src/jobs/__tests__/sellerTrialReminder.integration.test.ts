/**
 * The day-5 trial reminder end to end against Postgres: push + email with a
 * manage / cancel link, Stripe and App Store trials, nothing for a trial the
 * seller already cancelled, and exactly once per trial.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { db, notificationsFeed, products, orders, sellerSubscriptionEntitlements, sellerTrialReminderEvents, users } from "@workspace/db";

const sent = vi.hoisted(() => ({
  emails: [] as any[], pushes: [] as any[], emailDelivered: true, pushDelivered: false,
}));
const stripeRetrieve = vi.hoisted(() => vi.fn(async (id: string) => ({
  items: { data: [{ price: {
    unit_amount: id.includes("both") ? 43123 : id.includes("buyer") ? 27999 : 4900, currency: "usd",
    recurring: { interval: id.includes("both") || id.includes("buyer") ? "year" : "month", interval_count: 1 },
  } }] },
})));
vi.mock("../../lib/stripe", () => ({ requireStripe: () => ({ subscriptions: { retrieve: stripeRetrieve } }) }));
vi.mock("../../lib/brandthreadEmail", () => ({
  sendTrialReminderEmail: async (options: any) => { sent.emails.push(options); return sent.emailDelivered; },
}));
vi.mock("../../lib/push", () => ({
  // No registered device: the email alone delivers the reminder.
  sendPushToUser: async (userId: string, message: any) => { sent.pushes.push({ userId, message }); return sent.pushDelivered; },
  stableNotificationId: (...parts: string[]) => parts.join(":"),
}));

const suffix = crypto.randomBytes(5).toString("hex");
const web = `remind-web-${suffix}`;
const apple = `remind-apple-${suffix}`;
const cancelled = `remind-cancelled-${suffix}`;
const both = `remind-both-${suffix}`;
const google = `remind-google-${suffix}`;
const retry = `remind-retry-${suffix}`;
const buyer = `remind-buyer-${suffix}`;
const daily = `remind-daily-${suffix}`;
const optedOut = `remind-optout-${suffix}`;
const noEmail = `remind-noemail-${suffix}`;
const everyone = [web, apple, cancelled, both, google, retry, buyer, daily, optedOut, noEmail];
const DAY = 86_400_000;
const end = new Date("2026-11-01T02:00:00Z");
// Day 5 of a 7-day trial.
const start = new Date(end.getTime() - 7 * DAY);
const now = new Date(start.getTime() + 4.5 * DAY);

beforeAll(async () => {
  await db.insert(users).values(everyone.map((clerkId) => ({
    clerkId, email: `${clerkId}@remind.invalid`, name: clerkId, role: clerkId === buyer ? "buyer" : "seller",
    accountType: clerkId === both ? "both" : clerkId === buyer ? "buyer" : "seller",
    timezone: clerkId === buyer ? null : "America/Chicago", ageBand: "18_plus" as const,
  })));
  const { eq } = await import("drizzle-orm");
  for (const id of [web, cancelled, both, buyer]) {
    const trialEnd = id === buyer ? new Date("2026-11-01T06:30:00Z") : end;
    await db.update(users).set({
      subscriptionStatus: "trialing", subscriptionPlanId: "growth",
      subscriptionId: `sub_${id}`,
      subscriptionTrialStartedAt: new Date(trialEnd.getTime() - 7 * DAY), subscriptionTrialEndsAt: trialEnd,
      subscriptionCancelAtPeriodEnd: id === cancelled,
    }).where(eq(users.clerkId, id));
  }
  await db.insert(sellerSubscriptionEntitlements).values({
    clerkUserId: apple, provider: "revenuecat", planId: "starter", status: "trial",
    trialEndsAt: end, expiresAt: end, productIdentifier: "brandthread_starter_monthly",
    providerData: { items: [{ status: "trialing", store: "app_store", auto_renewal_status: "will_renew" }] },
  });
  await db.insert(sellerSubscriptionEntitlements).values({
    clerkUserId: google, provider: "revenuecat", planId: "growth", status: "trial",
    trialEndsAt: end, expiresAt: end, productIdentifier: "brandthread_growth_annual:annual",
    providerData: { items: [{ status: "trialing", store: "play_store", auto_renewal_status: "will_renew" }] },
  });
});

afterAll(async () => {
  await db.delete(products).where(inArray(products.ownerId, everyone));
  await db.delete(orders).where(inArray(orders.ownerId, everyone));
  await db.delete(notificationsFeed).where(inArray(notificationsFeed.userId, everyone));
  await db.delete(sellerTrialReminderEvents).where(inArray(sellerTrialReminderEvents.sellerId, everyone));
  await db.delete(sellerSubscriptionEntitlements).where(inArray(sellerSubscriptionEntitlements.clerkUserId, everyone));
  await db.delete(users).where(inArray(users.clerkId, everyone));
});

describe("runSellerTrialReminder", () => {
  it("counts only live products and kept paid orders in the usage copy", async () => {
    await db.insert(products).values([
      { ownerId: web, name: "Kept product" },
      { ownerId: web, name: "Deleted product", deletedAt: new Date() },
    ]);
    await db.insert(orders).values([
      { ownerId: web, orderNumber: `trial-kept-${suffix}`, paidAt: start, status: "delivered", totalCents: 1000, subtotalCents: 1000 },
      { ownerId: web, orderNumber: `trial-unpaid-${suffix}`, status: "pending", totalCents: 1000, subtotalCents: 1000 },
      { ownerId: web, orderNumber: `trial-cancelled-${suffix}`, paidAt: start, status: "cancelled", totalCents: 1000, subtotalCents: 1000 },
      { ownerId: web, orderNumber: `trial-refunded-${suffix}`, paidAt: start, status: "delivered", totalCents: 1000, subtotalCents: 1000, refundedCents: 1000 },
    ]);
    const { runSellerTrialReminder } = await import("../sellerTrialReminder");
    await runSellerTrialReminder(now);
    const body = sent.pushes.find((p) => p.userId === web).message.body;
    expect(body).toContain("1 product");
    expect(body).toContain("1 order");
    expect(body).not.toContain("2 products");
    expect(body).not.toContain("4 orders");
  });
  it("emails (and pushes) Stripe and App Store trials on day 5 with a link to cancel, once", async () => {
    const { runSellerTrialReminder } = await import("../sellerTrialReminder");
    await runSellerTrialReminder(now);

    const mine = sent.emails.filter((e) => everyone.some((id) => e.to.startsWith(id)));
    expect(mine.map((e) => e.to).sort()).toEqual([apple, web, both, google, buyer].map((id) => `${id}@remind.invalid`).sort());
    const webEmail = mine.find((e) => e.to.startsWith(web));
    expect(webEmail).toMatchObject({ planLabel: "Growth", billing: { source: "stripe", amount: "$49", period: "month" }, trialEndsAt: end, timezone: "America/Chicago" });
    expect(webEmail.manageUrl).toMatch(/\/subscription$/);
    expect(webEmail.idempotencyKey).toMatch(/^trial-reminder\//);
    expect(mine.find((e) => e.to.startsWith(apple))).toMatchObject({
      planLabel: "Starter", billing: { source: "app_store", amount: null, period: "month" }, manageUrl: "https://apps.apple.com/account/subscriptions",
    });
    const push = sent.pushes.find((p) => p.userId === web);
    expect(push.message.body).toContain("Cancel anytime before then and you won't be charged.");
    expect(push.message.data.manageUrl).toBe(webEmail.manageUrl);
    expect(push.message.title).toBe("Your free trial ends Oct 31");
    expect(mine.find((e) => e.to.startsWith(both)).billing).toEqual({ source: "stripe", amount: "$431.23", period: "year" });
    expect(sent.pushes.find((p) => p.userId === both).message.body).toContain("$431.23/year");
    expect(mine.find((e) => e.to.startsWith(buyer))).toMatchObject({
      billing: { source: "stripe", amount: "$279.99", period: "year" }, timezone: "America/Los_Angeles",
    });
    expect(sent.pushes.find((p) => p.userId === buyer).message.title).toBe("Your free trial ends Oct 31");
    expect(sent.pushes.find((p) => p.userId === buyer).message.body).toContain("$279.99/year");
    expect(sent.pushes.find((p) => p.userId === google).message.body).toContain("Your Google account");
    expect(sent.pushes.find((p) => p.userId === apple).message.body).not.toContain("$19.99");

    const events = await db.select().from(sellerTrialReminderEvents).where(inArray(sellerTrialReminderEvents.sellerId, everyone));
    expect(events.filter((e) => e.status === "sent").map((e) => e.sellerId).sort()).toEqual([apple, web, both, google, buyer].sort());
    expect(events.some((e) => e.sellerId === cancelled)).toBe(false);

    // Hourly re-runs never send a second reminder for the same trial.
    const before = sent.emails.length;
    await runSellerTrialReminder(new Date(now.getTime() + 60 * 60 * 1000));
    expect(sent.emails.length).toBe(before);
  });

  it("retries a failed Stripe price lookup instead of sending an invented catalogue price", async () => {
    await db.update(users).set({
      subscriptionStatus: "trialing", subscriptionPlanId: "growth", subscriptionId: `sub_${retry}`,
      subscriptionTrialStartedAt: start, subscriptionTrialEndsAt: end,
      subscriptionCancelAtPeriodEnd: false,
    }).where(eq(users.clerkId, retry));
    stripeRetrieve.mockRejectedValueOnce(new Error("price lookup unavailable"));
    const { runSellerTrialReminder } = await import("../sellerTrialReminder");
    await runSellerTrialReminder(now);
    const [event] = await db.select().from(sellerTrialReminderEvents).where(eq(sellerTrialReminderEvents.sellerId, retry));
    expect(event.status).toBe("pending");
    expect(event.lastError).toContain("price lookup unavailable");
    expect(sent.emails.some((email) => email.to === `${retry}@remind.invalid`)).toBe(false);
    expect(sent.pushes.some((push) => push.userId === retry)).toBe(false);
    await runSellerTrialReminder(new Date(now.getTime() + 6 * 60 * 1000));
    expect(sent.emails.find((email) => email.to === `${retry}@remind.invalid`).billing).toEqual({
      source: "stripe", amount: "$49", period: "month",
    });
  });
  it("pushes daily-digest reminders and retries when neither channel delivers", async () => {
    await db.update(users).set({
      notificationDigest: "daily", subscriptionStatus: "trialing", subscriptionPlanId: "growth",
      subscriptionId: `sub_${daily}`, subscriptionTrialStartedAt: start, subscriptionTrialEndsAt: end,
      subscriptionCancelAtPeriodEnd: false,
    }).where(eq(users.clerkId, daily));
    sent.emailDelivered = false;
    const { runSellerTrialReminder } = await import("../sellerTrialReminder");
    await runSellerTrialReminder(now);
    let [event] = await db.select().from(sellerTrialReminderEvents).where(eq(sellerTrialReminderEvents.sellerId, daily));
    expect(sent.pushes.some((p) => p.userId === daily)).toBe(true);
    expect(event).toMatchObject({ status: "pending", sentAt: null });
    expect(event.lastError).toContain("not delivered by push or email");
    sent.pushDelivered = true;
    await runSellerTrialReminder(new Date(now.getTime() + 6 * 60_000));
    [event] = await db.select().from(sellerTrialReminderEvents).where(eq(sellerTrialReminderEvents.sellerId, daily));
    expect(event.status).toBe("sent");
    sent.emailDelivered = true;
    sent.pushDelivered = false;
  });
  it("does not count a feed row as delivery when email is absent, and respects the switch", async () => {
    for (const id of [noEmail, optedOut]) {
      await db.update(users).set({
        email: id === noEmail ? "" : `${id}@remind.invalid`, notificationDigest: "daily",
        subscriptionStatus: "trialing", subscriptionId: `sub_${id}`, subscriptionTrialStartedAt: start,
        subscriptionTrialEndsAt: end, subscriptionCancelAtPeriodEnd: false,
        notificationPreferences: id === optedOut ? { subscription_trial: false } : {},
      }).where(eq(users.clerkId, id));
    }
    const { runSellerTrialReminder } = await import("../sellerTrialReminder");
    await runSellerTrialReminder(now);
    const [event] = await db.select().from(sellerTrialReminderEvents).where(eq(sellerTrialReminderEvents.sellerId, noEmail));
    expect(event).toMatchObject({ status: "pending", sentAt: null });
    expect(sent.pushes.some((p) => p.userId === optedOut)).toBe(false);
  });
});

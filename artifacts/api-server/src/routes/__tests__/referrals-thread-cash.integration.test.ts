import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import crypto from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import {
  db, loyaltyPoints, notificationsFeed, orders, referrals, threadCashEntries, users,
} from "@workspace/db";
import { allowThreadCashRewards, seedRewardsGmv } from "../../testUtils/threadCashRewards";

vi.mock("../../middlewares/requireAuth", () => ({
  requireAuth: (req: any, _res: any, next: any) => {
    req.clerkUserId = req.headers["x-test-user"];
    next();
  },
}));
vi.mock("../../lib/push", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  sendPushToUser: vi.fn(async () => {}),
}));

const suffix = crypto.randomBytes(5).toString("hex");
const inviterId = `ref-inviter-${suffix}`;
const friendA = `ref-friend-a-${suffix}`;
const friendB = `ref-friend-b-${suffix}`;
const friendC = `ref-friend-c-${suffix}`;
const veteran = `ref-veteran-${suffix}`;
const allIds = [inviterId, friendA, friendB, friendC, veteran];
let code = "";
let server: Server;
let base = "";
let restoreEnv: () => void;

async function call(method: string, path: string, userId?: string, body?: unknown) {
  const res = await fetch(`${base}/api/referrals${path}`, {
    method,
    headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0 Brandthread-test", ...(userId ? { "x-test-user": userId } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function placeOrder(buyerId: string, totalCents: number, extra: Partial<typeof orders.$inferInsert> = {}) {
  const [order] = await db.insert(orders).values({
    ownerId: `ref-seller-${suffix}`,
    buyerId,
    orderNumber: `BT-REF-${crypto.randomBytes(4).toString("hex")}`,
    status: "processing",
    totalCents,
    subtotalCents: totalCents,
    ...extra,
  }).returning({ id: orders.id });
  return order.id;
}

async function balance(buyerId: string) {
  const rows = await db.select({ amount: threadCashEntries.amountCents }).from(threadCashEntries)
    .where(eq(threadCashEntries.buyerId, buyerId));
  return rows.reduce((s, r) => s + r.amount, 0);
}

beforeAll(async () => {
  restoreEnv = allowThreadCashRewards();
  await seedRewardsGmv();
  for (const id of allIds) {
    await db.insert(users).values({ clerkId: id, email: `${id}@example.com`, name: id, accountType: "buyer" });
  }
  const { default: router } = await import("../referrals");
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => { req.clerkUserId = req.headers["x-test-user"]; next(); });
  app.use("/api/referrals", router);
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await db.delete(threadCashEntries).where(inArray(threadCashEntries.buyerId, allIds));
  await db.delete(loyaltyPoints).where(inArray(loyaltyPoints.buyerId, allIds));
  await db.delete(notificationsFeed).where(inArray(notificationsFeed.userId, allIds));
  await db.delete(orders).where(inArray(orders.buyerId, allIds));
  await db.delete(referrals).where(eq(referrals.inviterId, inviterId));
  await db.delete(users).where(inArray(users.clerkId, allIds));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  restoreEnv();
});

describe("referral program: give $5 / get $5 Thread Cash", () => {
  it("generates a code, returns the new link and tracks public link clicks without PII", async () => {
    const { status, body } = await call("GET", "/code", inviterId);
    expect(status).toBe(200);
    code = body.code;
    expect(code).toMatch(/^[A-Z2-9]{6}$/);
    expect(body.link).toBe(`https://brandthread.app/invite/${code}`);
    expect(body.shareText).toContain("$5 Thread Cash");

    const click = await call("GET", `/invite/${code.toLowerCase()}`);
    expect(click.status).toBe(200);
    expect(click.body).toMatchObject({ valid: true, code });
    expect(JSON.stringify(click.body)).not.toContain(inviterId);
    expect((await call("GET", "/invite/NOSUCH9")).status).toBe(404);

    const stats = await call("GET", "/stats", inviterId);
    expect(stats.body.clicks).toBe(1);
  });

  it("deduplicates simultaneous repeat visits and ignores bots without breaking links", async () => {
    const before = (await call("GET", "/stats", inviterId)).body.clicks;
    const responses = await Promise.all(Array.from({ length: 10 }, () => call("GET", `/invite/${code}`)));
    expect(responses.every(response => response.status === 200 && response.body.valid)).toBe(true);
    for (const agent of ["facebookexternalhit/1.1", "Googlebot", "curl/8"]) {
      const response = await fetch(`${base}/api/referrals/invite/${code}`, { headers: { "user-agent": agent } });
      expect(response.status).toBe(200);
    }
    expect((await call("GET", "/stats", inviterId)).body.clicks).toBe(before);
  });

  it("does not count the owner's signed-in visit and deduplicates a second browser", async () => {
    const before = (await call("GET", "/stats", inviterId)).body.clicks;
    await call("GET", `/invite/${code}`, inviterId);
    expect((await call("GET", "/stats", inviterId)).body.clicks).toBe(before);
    for (let i = 0; i < 2; i++) {
      await fetch(`${base}/api/referrals/invite/${code}`, { headers: { "user-agent": "Mozilla/5.0 Second-browser" } });
    }
    expect((await call("GET", "/stats", inviterId)).body.clicks).toBe(before + 1);
  });

  it("can count the same visitor again on a new UTC calendar day", async () => {
    const before = (await call("GET", "/stats", inviterId)).body.clicks;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + 86_400_000));
    try {
      expect((await call("GET", `/invite/${code}`)).status).toBe(200);
      expect((await call("GET", "/stats", inviterId)).body.clicks).toBe(before + 1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("gives the invitee $5 on joining and the inviter 500 points (unchanged), exactly once", async () => {
    const first = await call("POST", "/apply", friendA, { code });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ ok: true, inviterId, inviteeRewardCents: 500 });

    const again = await call("POST", "/apply", friendA, { code });
    expect(again.status).toBe(409);

    expect(await balance(friendA)).toBe(500);
    expect(await balance(inviterId)).toBe(0); // inviter waits for the first paid order
    const points = await db.select().from(loyaltyPoints)
      .where(and(eq(loyaltyPoints.buyerId, inviterId), eq(loyaltyPoints.source, "referral")));
    expect(points.map((p) => p.points)).toEqual([500]);
  });

  it("rejects self-referral, unknown codes and existing customers", async () => {
    expect((await call("POST", "/apply", inviterId, { code })).status).toBe(400);
    expect((await call("POST", "/apply", friendB, { code: "ZZZZZZ" })).status).toBe(404);
    await placeOrder(veteran, 5000);
    const vet = await call("POST", "/apply", veteran, { code });
    expect(vet.status).toBe(409);
    expect(vet.body.code).toBe("NOT_NEW_CUSTOMER");
    expect(await balance(veteran)).toBe(0);
  });

  it("pays the inviter $5 once, on the invitee's first qualifying order", async () => {
    const { qualifyReferralForOrder } = await import("../../lib/referrals/rewards");

    // Below the minimum: nothing happens.
    const small = await placeOrder(friendA, 900);
    expect(await qualifyReferralForOrder(small)).toEqual({ rewarded: false, reason: "below_minimum" });
    // Paid entirely with Thread Cash: no real money, no reward.
    const cashOnly = await placeOrder(friendA, 3000, { threadCashAppliedCents: 2500 });
    expect(await qualifyReferralForOrder(cashOnly)).toEqual({ rewarded: false, reason: "below_minimum" });
    expect(await balance(inviterId)).toBe(0);

    const real = await placeOrder(friendA, 3000);
    const results = await Promise.all([
      qualifyReferralForOrder(real), qualifyReferralForOrder(real), qualifyReferralForOrder(real),
    ]);
    expect(results.filter((r) => r.rewarded)).toHaveLength(1);
    expect(await balance(inviterId)).toBe(500);

    // A later order or webhook redelivery never pays again.
    const later = await placeOrder(friendA, 9000);
    expect(await qualifyReferralForOrder(later)).toMatchObject({ rewarded: false });
    expect(await qualifyReferralForOrder(real)).toMatchObject({ rewarded: false });
    expect(await balance(inviterId)).toBe(500);

    const [ref] = await db.select().from(referrals).where(eq(referrals.inviteeId, friendA));
    expect(ref).toMatchObject({ status: "rewarded", inviterRewardCents: 500, qualifyingOrderId: real });
    const [credit] = await db.select().from(threadCashEntries).where(eq(threadCashEntries.buyerId, inviterId));
    expect(credit).toMatchObject({ source: "referral", idempotencyKey: `referral:${friendA}:inviter` });

    const feed = await db.select().from(notificationsFeed).where(eq(notificationsFeed.userId, inviterId));
    expect(feed.filter((n) => n.type === "referral_reward")).toHaveLength(1);
  });

  it("stops paying the inviter after the cap but still attributes the friend", async () => {
    // Put the inviter at the cap with 50 already-rewarded referrals.
    const fillers = Array.from({ length: 49 }, (_, i) => `ref-filler-${suffix}-${i}`);
    await db.insert(referrals).values(fillers.map((id) => ({
      inviterId, inviteeId: id, inviteCode: code, status: "rewarded", inviterRewardCents: 500,
    })));
    try {
      expect((await call("POST", "/apply", friendB, { code })).status).toBe(200);
      const { qualifyReferralForOrder } = await import("../../lib/referrals/rewards");
      const orderId = await placeOrder(friendB, 4000);
      expect(await qualifyReferralForOrder(orderId)).toEqual({ rewarded: false, reason: "capped" });
      const [ref] = await db.select().from(referrals).where(eq(referrals.inviteeId, friendB));
      expect(ref.status).toBe("capped");
      expect(await balance(inviterId)).toBe(500);

      const stats = await call("GET", "/stats", inviterId);
      expect(stats.body.earnedCents).toBe(25_000);
      expect(stats.body.referrals.find((r: any) => r.inviteeId === friendB).status).toBe("capped");
    } finally {
      await db.delete(referrals).where(inArray(referrals.inviteeId, fillers));
    }
  });

  it("reports pending vs earned in stats", async () => {
    await db.update(users).set({ displayName: "", brandName: "", username: `friend_${suffix}`, name: "PRIVATE NAME" }).where(eq(users.clerkId, friendC));
    expect((await call("POST", "/apply", friendC, { code })).status).toBe(200);
    const stats = await call("GET", "/stats", inviterId);
    expect(stats.status).toBe(200);
    expect(stats.body).toMatchObject({ total: 3, earnedCents: 500, pendingCents: 500, pointsEarned: 1500 });
    const statuses = Object.fromEntries(stats.body.referrals.map((r: any) => [r.inviteeId, r.status]));
    expect(statuses).toMatchObject({ [friendA]: "rewarded", [friendB]: "capped", [friendC]: "pending" });
    expect(stats.body.referrals.find((r: any) => r.inviteeId === friendC).name).toBe(`@friend_${suffix}`);
    expect(JSON.stringify(stats.body)).not.toContain("PRIVATE NAME");
  });

  it("pays nothing while rewards are paused or the budget is spent, and the referral stays pending", async () => {
    const { qualifyReferralForOrder } = await import("../../lib/referrals/rewards");
    const orderId = await placeOrder(friendC, 2500);

    const paused = allowThreadCashRewards({ THREAD_CASH_EARN_ENABLED: "false" });
    try {
      expect(await qualifyReferralForOrder(orderId)).toEqual({ rewarded: false, reason: "earn_paused" });
    } finally { paused(); }
    const broke = allowThreadCashRewards({ THREAD_CASH_REWARDS_MONTHLY_CAP_CENTS: "0" });
    try {
      expect(await qualifyReferralForOrder(orderId)).toEqual({ rewarded: false, reason: "budget_exhausted" });
    } finally { broke(); }
    expect(await balance(friendC)).toBe(500); // Welcome credit was granted on join.
    const [pending] = await db.select().from(referrals).where(eq(referrals.inviteeId, friendC));
    expect(pending.status).toBe("pending");

    expect(await qualifyReferralForOrder(orderId)).toMatchObject({ rewarded: true });
    expect(await balance(friendC)).toBe(500); // Purchase must not grant it twice.
    expect(await balance(inviterId)).toBe(1000);
  });

  it.each([
    { publicName: "", username: `friend_${suffix}` },
    { publicName: null, username: `friend_${suffix}` },
    { publicName: "", username: null },
    { publicName: null, username: null },
  ])("keeps referral names public with $publicName names and $username handle", async ({ publicName, username }) => {
    const privateName = `PrivateReferralAccountIdentity${suffix}`;
    await db.update(users).set({ name: privateName, displayName: publicName, brandName: publicName, username })
      .where(eq(users.clerkId, friendC));
    const stats = await call("GET", "/stats", inviterId);
    expect(stats.status).toBe(200);
    expect(stats.body.referrals.find((r: any) => r.inviteeId === friendC)).toMatchObject({
      inviteeId: friendC, name: username ? `@${username}` : null,
    });
    expect(JSON.stringify(stats.body)).not.toContain(privateName);
  });
});

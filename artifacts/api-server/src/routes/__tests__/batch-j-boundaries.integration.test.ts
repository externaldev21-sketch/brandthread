import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db, users, products, reviews, productQuestions, storefronts, blocks, orderProblemReports, dropSmsBlasts, conversations, conversationParticipants, referrals } from "@workspace/db";
import { changeStoreSlug, findStoreSlugOwner, resolveStoreSlug } from "../../lib/storeSlugAliases";
import { resolveReportTarget } from "../../lib/reportTargets";

const state = vi.hoisted(() => ({ paused: true, rewardPause: true }));
const notify = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../../middlewares/requireAuth", () => ({
  requireAuth: (req: any, _res: any, next: () => void) => { req.clerkUserId = req.headers["x-test-user"]; next(); },
}));
vi.mock("../../middlewares/requireRole", () => ({
  teamContext: () => (_req: any, _res: any, next: () => void) => next(),
  requireRole: () => (_req: any, _res: any, next: () => void) => next(),
}));
vi.mock("../../middlewares/rateLimit", () => ({
  rateLimit: () => (_req: any, _res: any, next: () => void) => next(),
  consumeRateLimitBucket: vi.fn(async () => ({ count: 1 })),
}));
vi.mock("../../lib/safety", async original => ({
  ...await original<any>(),
  optionalViewerId: (req: any) => req.headers["x-test-user"] ?? null,
}));
vi.mock("../../routes/notifications-feed", () => ({ publishNotification: notify }));
vi.mock("../../lib/threadCash/earnGate", async original => ({
  ...await original<any>(),
  threadCashEarnPauseReason: vi.fn(async () => state.rewardPause ? "paused" : null),
}));
vi.mock("../../lib/stripe", async original => ({
  ...await original<any>(),
  stripe: { subscriptions: { retrieve: vi.fn(async () => ({
    status: "active", metadata: {},
    pause_collection: state.paused ? { resumes_at: Math.floor(Date.now() / 1000) + 30 * 86400 } : null,
  })) } },
}));

const suffix = randomUUID().slice(0, 8);
const seller = `user_bj_s_${suffix}`;
const buyer = `user_bj_b_${suffix}`;
const viewer = `user_bj_v_${suffix}`;
let productId: string;
let storefrontId: string;
let server: Server;
let base: string;
const oldSlug = `bj-old-${suffix}`;
const newSlug = `bj-new-${suffix}`;

async function request(path: string, method = "GET", body?: unknown, user = seller) {
  return fetch(`${base}${path}`, {
    method, headers: { "x-test-user": user, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeAll(async () => {
  await db.insert(users).values([
    { clerkId: seller, email: `${seller}@test.local`, name: "Private Seller", accountType: "both", displayName: "Public seller", subscriptionId: "sub_batchj", timezone: "UTC", ageBand: "18_plus" },
    { clerkId: buyer, email: `${buyer}@test.local`, name: "Secret Full Name", username: `public_${suffix}`, displayName: null, accountType: "buyer", ageBand: "18_plus" },
    { clerkId: viewer, email: `${viewer}@test.local`, name: "Viewer", accountType: "buyer", ageBand: "18_plus" },
  ]);
  const [p] = await db.insert(products).values({ ownerId: seller, name: "Batch J product", status: "active" }).returning();
  productId = p.id;
  const [sf] = await db.insert(storefronts).values({ ownerId: seller, slug: oldSlug, title: "Batch J", status: "published" }).returning();
  storefrontId = sf.id;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { (req as any).log = { error: vi.fn(), warn: vi.fn() }; next(); });
  app.use("/vacation", (await import("../vacation")).default);
  app.use("/referrals", (await import("../referrals")).default);
  app.use("/reviews", (await import("../reviews")).default);
  app.use("/qa", (await import("../product-qa")).default);
  app.use("/conversations", (await import("../conversations")).default);
  app.use("/problems", (await import("../order-problems")).default);
  app.use("/store", (await import("../store-address")).default);
  server = await new Promise<Server>(resolve => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);

afterAll(async () => {
  if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  await db.delete(blocks).where(inArray(blocks.blockerId, [seller, buyer, viewer]));
  await db.delete(orderProblemReports).where(inArray(orderProblemReports.buyerId, [seller, buyer, viewer]));
  await db.execute(sql`DELETE FROM support_tickets WHERE clerk_id IN (${seller}, ${buyer}, ${viewer})`);
  await db.delete(reviews).where(eq(reviews.productId, productId));
  await db.delete(productQuestions).where(eq(productQuestions.productId, productId));
  await db.delete(products).where(eq(products.id, productId));
  await db.delete(storefronts).where(eq(storefronts.id, storefrontId));
  await db.delete(referrals).where(eq(referrals.inviterId, buyer));
  await db.delete(users).where(inArray(users.clerkId, [seller, buyer, viewer]));
});

describe("public identity", () => {
  it("profile reports use the handle, then the generic public label", async () => {
    expect((await resolveReportTarget("profile", buyer))?.label).toBe(`@public_${suffix}`);
    await db.update(users).set({ username: null }).where(eq(users.clerkId, buyer));
    expect((await resolveReportTarget("profile", buyer))?.label).toBe("Brandthread member");
    await db.update(users).set({ username: `public_${suffix}` }).where(eq(users.clerkId, buyer));
  });
  it("review cards and review notifications never use the account name", async () => {
    const [review] = await db.insert(reviews).values({ buyerId: buyer, sellerId: seller, productId, rating: 5, body: "Good" }).returning();
    const res = await request(`/reviews/product/${productId}`, "GET", undefined, viewer);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(JSON.stringify(body)).not.toContain("Secret Full Name");
    expect(JSON.stringify(body)).toContain(`@public_${suffix}`);
    const { notifyNewReview } = await import("../reviews");
    await notifyNewReview({ buyerId: buyer, sellerId: seller, reviewId: review.id, rating: 5 });
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ actorName: `@public_${suffix}` }));
  });
});

describe("paused referral rewards", () => {
  it("Batch K: pending cash is zero while paused and returns when rewards resume", async () => {
    await db.insert(referrals).values({ inviterId: buyer, inviteeId: viewer, inviteCode: "BATCHK", status: "pending" });
    try {
      for (const paused of [true, false]) {
        state.rewardPause = paused;
        const response = await request("/referrals/stats", "GET", undefined, buyer);
        expect(response.status).toBe(200);
        const stats = await response.json() as any;
        expect(stats.rewardsPaused).toBe(paused);
        expect(stats.pendingCents).toBe(paused ? 0 : 500);
        expect(stats.pointsEarned).toBe(500);
      }
    } finally {
      await db.delete(referrals).where(eq(referrals.inviterId, buyer));
      state.rewardPause = true;
    }
  });
  it("reports pause state and removes the promise from code, landing metadata and stats", async () => {
    const code = await (await request("/referrals/code", "GET", undefined, buyer)).json() as any;
    expect(code.rewardsPaused).toBe(true);
    expect(code.terms.inviteeRewardCents).toBe(0);
    expect(code.shareText).not.toContain("$5");
    const landing = await (await request(`/referrals/invite/${code.code}`)).json() as any;
    expect(landing.rewardsPaused).toBe(true);
    expect((await (await request("/referrals/stats", "GET", undefined, buyer)).json() as any).rewardsPaused).toBe(true);
    state.rewardPause = false;
    const resumed = await (await request("/referrals/code", "GET", undefined, buyer)).json() as any;
    expect(resumed.rewardsPaused).toBe(false);
    expect(resumed.shareText).toContain("$5");
    expect(resumed.terms.inviteeRewardCents).toBe(500);
  });
});

describe("billing pause and vacation", () => {
  it("Batch K: accepts 300 message characters and rejects 301 clearly", async () => {
    const settings = await (await request("/vacation")).json() as any;
    const body = { vacationMode: true, vacationUntil: settings.planPausedUntil };
    expect((await request("/vacation", "PUT", { ...body, vacationMessage: "a".repeat(300) })).status).toBe(200);
    const rejected = await request("/vacation", "PUT", { ...body, vacationMessage: "a".repeat(301) });
    expect(rejected.status).toBe(400);
    expect((await rejected.json() as any).error).toBe("Keep your away message to 300 characters or fewer.");
  });
  it("rejects reopening and an earlier return date while billing is paused", async () => {
    for (const body of [{ vacationMode: false }, { vacationMode: true, vacationUntil: new Date(Date.now() + 3 * 86400_000).toISOString() }]) {
      const response = await request("/vacation", "PUT", body);
      expect(response.status).toBe(409);
      expect((await response.json() as any).error).toMatch(/Your plan is paused until .*Resume your plan/);
    }
    const settings = await (await request("/vacation")).json() as any;
    expect(settings.planPausedUntil).toBeTruthy();
    expect((await request("/vacation", "PUT", { vacationMode: true, vacationUntil: settings.planPausedUntil.slice(0, 10), vacationMessage: "Keep our message" })).status).toBe(200);
    const [saved] = await db.select({ until: users.vacationUntil }).from(users).where(eq(users.clerkId, seller));
    expect(saved.until!.getTime()).toBeGreaterThanOrEqual(new Date(settings.planPausedUntil).getTime());
  });
  it("permits a longer vacation, then normal reopening once billing resumes", async () => {
    expect((await request("/vacation", "PUT", { vacationMode: true, vacationUntil: new Date(Date.now() + 40 * 86400_000).toISOString(), vacationMessage: "Our own message" })).status).toBe(200);
    state.paused = false;
    expect((await request("/vacation", "PUT", { vacationMode: false })).status).toBe(200);
    state.paused = true;
  });
  it("does not auto-clear an expired vacation date before the billing pause ends", async () => {
    await db.update(users).set({ vacationMode: true, vacationUntil: new Date(Date.now() - 86400_000) }).where(eq(users.clerkId, seller));
    const { getSellerVacationStatus } = await import("../../lib/sellerAvailability");
    expect((await getSellerVacationStatus(seller)).active).toBe(true);
    const { deliverDropSmsBlast } = await import("../../lib/dropSmsWaitlist");
    expect(await deliverDropSmsBlast(randomUUID(), seller)).toEqual({ kind: "not_eligible" });
    expect(await db.select().from(dropSmsBlasts).where(eq(dropSmsBlasts.sellerId, seller))).toHaveLength(0);
  });
});

describe("vacation for combined buyer/seller accounts", () => {
  it("blocks both starting a conversation and sending to an existing conversation", async () => {
    expect((await request("/conversations", "POST", { type: "seller", participant: { userId: seller, name: "Public seller" } }, buyer)).status).toBe(409);
    const [conversation] = await db.insert(conversations).values({ type: "seller" }).returning();
    await db.insert(conversationParticipants).values([
      { conversationId: conversation.id, userId: buyer, name: "Buyer" },
      { conversationId: conversation.id, userId: seller, name: "Public seller" },
    ]);
    try {
      expect((await request(`/conversations/${conversation.id}/messages`, "POST", { text: "Hello" }, buyer)).status).toBe(409);
    } finally { await db.delete(conversations).where(eq(conversations.id, conversation.id)); }
  });
});

describe("product questions", () => {
  it("filters both block directions from results and counts; deleted products leave the seller inbox", async () => {
    await db.insert(productQuestions).values({ productId, sellerId: seller, askerId: buyer, body: "What size?", status: "published" });
    for (const [blockerId, blockedId] of [[viewer, buyer], [buyer, viewer]]) {
      await db.insert(blocks).values({ blockerId, blockedId });
      const res = await (await request(`/qa/product/${productId}`, "GET", undefined, viewer)).json() as any;
      expect(res.questions).toEqual([]);
      expect(res.totalCount).toBe(0);
      await db.delete(blocks).where(and(eq(blocks.blockerId, blockerId), eq(blocks.blockedId, blockedId)));
    }
    await db.update(products).set({ deletedAt: new Date() }).where(eq(products.id, productId));
    const inbox = await (await request("/qa/seller")).json() as any;
    expect(inbox.questions).toEqual([]);
    expect(inbox.unansweredCount).toBe(0);
  });
});

describe("atomic problem reports", () => {
  it("rolls back the report if support-ticket insertion fails", async () => {
    const original = db.transaction.bind(db);
    const transaction = vi.spyOn(db, "transaction").mockImplementationOnce((async (callback: any) => original(async tx => {
      vi.spyOn(tx, "execute").mockRejectedValueOnce(new Error("Simulated support failure"));
      return callback(tx);
    })) as any);
    try {
      const res = await request("/problems", "POST", { type: "other", description: "A test problem" }, viewer);
      expect(res.status).toBe(500);
      expect((await res.json() as any).error).toBe("Your report couldn't be sent. Try again.");
      expect(await db.select().from(orderProblemReports).where(eq(orderProblemReports.buyerId, viewer))).toHaveLength(0);
    } finally { transaction.mockRestore(); }
  });
  it("commits both report and ticket on success", async () => {
    const res = await request("/problems", "POST", { type: "other", description: "A test problem" }, viewer);
    expect(res.status).toBe(201);
    const report = await res.json() as any;
    expect(report.escalatedToSupport).toBe(true);
    const tickets = await db.execute(sql`SELECT id FROM support_tickets WHERE clerk_id = ${viewer} AND body LIKE ${`%${report.id}%`}`);
    expect(tickets.rows).toHaveLength(1);
  });
});

describe("store address ownership", () => {
  it("reserves aliases, redirects all older names to the latest slug and permits own-name reuse", async () => {
    await changeStoreSlug(storefrontId, newSlug, true);
    expect(await findStoreSlugOwner(oldSlug)).toEqual({ id: storefrontId });
    expect(await resolveStoreSlug(oldSlug)).toBe(newSlug);
    const host = await (await request(`/store/host-lookup?host=${oldSlug}.brandthread.app`)).json() as any;
    expect(host.redirectTo).toBe(`https://${newSlug}.brandthread.app`);
    const [other] = await db.insert(storefronts).values({ ownerId: viewer, slug: `bj-other-${suffix}`, title: "Other" }).returning();
    try {
      await expect(changeStoreSlug(other.id, oldSlug)).rejects.toMatchObject({ code: "23505" });
      await changeStoreSlug(storefrontId, oldSlug);
      expect(await resolveStoreSlug(newSlug)).toBe(oldSlug);
      await db.execute(sql`UPDATE storefront_slug_aliases SET expires_at = now() - interval '1 second' WHERE slug = ${newSlug}`);
      expect(await findStoreSlugOwner(newSlug)).toBeUndefined();
      await changeStoreSlug(other.id, newSlug);
      expect(await findStoreSlugOwner(newSlug)).toEqual({ id: other.id });
    } finally { await db.delete(storefronts).where(eq(storefronts.id, other.id)); }
  });
  it("serializes competing claims so exactly one succeeds", async () => {
    const [other] = await db.insert(storefronts).values({ ownerId: viewer, slug: `bj-race-other-${suffix}`, title: "Other" }).returning();
    try {
      const target = `bj-race-${suffix}`;
      const result = await Promise.allSettled([changeStoreSlug(storefrontId, target), changeStoreSlug(other.id, target)]);
      expect(result.filter(r => r.status === "fulfilled")).toHaveLength(1);
      expect(result.filter(r => r.status === "rejected")).toHaveLength(1);
    } finally { await db.delete(storefronts).where(eq(storefronts.id, other.id)); }
  });
});

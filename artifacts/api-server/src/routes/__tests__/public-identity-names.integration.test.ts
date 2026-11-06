/**
 * Real HTTP + Postgres coverage for public and cross-account name projections.
 * Only authentication/provider seams are replaced; SQL and serializers are real.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import {
  affiliateClicks, affiliateCreators, affiliatePayouts, affiliatePrograms,
  buyerAddresses, db, feedNotInterested, follows, giveaways, posts, users,
} from "@workspace/db";

vi.mock("../../middlewares/requireAuth", async (original) => ({
  ...await original<typeof import("../../middlewares/requireAuth")>(),
  requireAuth: (req: any, res: any, next: () => void) => {
    req.clerkUserId = req.header("x-test-user");
    if (!req.clerkUserId) { res.status(401).json({ error: "Unauthorized" }); return; }
    next();
  },
}));
vi.mock("@clerk/express", async (original) => ({
  ...await original<typeof import("@clerk/express")>(),
  getAuth: (req: any) => ({ userId: req.header("x-test-user") ?? null }),
}));
vi.mock("../../middlewares/requireRole", async (original) => ({
  ...await original<typeof import("../../middlewares/requireRole")>(),
  requirePermission: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../notifications-feed", () => ({ publishNotification: async () => undefined }));
// Read-only tests must never contact Stripe even if the workspace has keys.
vi.mock("../../lib/affiliate/payouts", () => ({ payoutsConfigured: () => false }));

const suffix = randomBytes(5).toString("hex");
const PRIVATE = `PrivateAccountIdentity${suffix}`;
const viewer = `identity-viewer-${suffix}`;
const admin = `identity-admin-${suffix}`;
const seller = `identity-seller-${suffix}`;
const creator = `identity-creator-${suffix}`;
const rankPrefix = `identity-rank-prefix-${suffix}`;
const rankContains = `identity-rank-contains-${suffix}`;
const rankHandle = `identity-rank-handle-${suffix}`;
const rankQuery = `rank${suffix}`;
const ids = [viewer, seller, creator, admin, rankPrefix, rankContains, rankHandle];
const sellerHandle = `publicseller${suffix}`;
const creatorHandle = `publiccreator${suffix}`;
const code = `ID${suffix.toUpperCase()}`;
let server: Server | undefined;
let base = "";
let postId = "";

async function request(path: string, as?: string, body?: unknown) {
  const response = await fetch(`${base}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", ...(as ? { "x-test-user": as } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  expect(response.status, `${path}: ${text}`).toBe(200);
  return { text, json: response.headers.get("content-type")?.includes("application/json") ? JSON.parse(text) : null };
}

beforeAll(async () => {
  await db.insert(users).values([
    { clerkId: viewer, email: `${viewer}@example.test`, name: "Viewer", accountType: "buyer" },
    { clerkId: admin, email: `${admin}@example.test`, name: "Admin", role: "admin" },
    { clerkId: seller, email: `${seller}@example.test`, name: PRIVATE, accountType: "seller", role: "seller", ageBand: "18_plus", contactEmail: `${seller}@example.test` },
    { clerkId: creator, email: `${creator}@example.test`, name: PRIVATE, accountType: "buyer", ageBand: "18_plus" },
    { clerkId: rankPrefix, email: `${rankPrefix}@example.test`, name: "Private prefix identity", displayName: `${rankQuery}fan`, accountType: "buyer" },
    { clerkId: rankContains, email: `${rankContains}@example.test`, name: "Private contains identity", displayName: `mega${rankQuery}fan`, accountType: "buyer" },
    { clerkId: rankHandle, email: `${rankHandle}@example.test`, name: "Private handle identity", username: `mega${rankQuery}handle`, accountType: "buyer" },
  ]);
  await db.insert(follows).values({ followerId: viewer, followingId: rankPrefix });
  await db.insert(affiliatePrograms).values({ sellerId: seller, enabled: true });
  await db.insert(affiliateCreators).values({ sellerId: seller, creatorId: creator, code, status: "active", origin: "invite" });
  await db.insert(affiliatePayouts).values({ sellerId: seller, creatorId: creator, amountCents: 1234, state: "paid" });
  await db.insert(giveaways).values({
    sellerId: seller, shareCode: code, title: "Public prize", prizeText: "A tee", rulesText: "Follow to enter",
    startsAt: new Date(Date.now() - 60_000), endsAt: new Date(Date.now() + 86_400_000),
  });
  const [post] = await db.insert(posts).values({
    userId: seller, mediaUrl: "https://example.test/public.jpg", caption: "Public outfit",
    postStatus: "published", moderationStatus: "visible",
    visibility: { isPublic: true, allowComments: true, allowReposts: true, showLikeCount: true },
  }).returning({ id: posts.id });
  postId = post.id;
  await db.insert(feedNotInterested).values({ userId: viewer, postId, sellerId: seller });
  await db.insert(buyerAddresses).values({
    buyerId: creator, recipientName: PRIVATE, street: "123 Test Street",
    city: "Test City", state: "CA", postalCode: "90210",
  });

  const [
    { default: affiliatePublic }, { giveawayLanding }, { default: affiliateCreator },
    { default: sellerAffiliate }, { default: social }, { default: feed },
    { default: search }, { default: auth }, { default: buyer },
    { default: sellerProfile }, { default: adminUsers }, { requireAdmin },
  ] = await Promise.all([
    import("../affiliate-public"), import("../giveawayLanding"), import("../affiliate-creator"),
    import("../seller-affiliate"), import("../social"), import("../feed"),
    import("../search-unified"), import("../auth"), import("../buyer"), import("../seller-profile"),
    import("../admin/users"), import("../admin/guard"),
  ]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() } as any;
    next();
  });
  app.use("/api/public/affiliate", affiliatePublic);
  app.get("/g/:code", giveawayLanding);
  app.use("/api/affiliate", affiliateCreator);
  app.use("/api/seller/affiliate", sellerAffiliate);
  app.use("/api/social", social);
  app.use("/api/feed", feed);
  app.use("/api/public", search);
  app.use("/api/auth", auth);
  app.use("/api/buyer", buyer);
  app.use("/api/seller", sellerProfile);
  // The same real authentication/admin gate used by the main admin router.
  const { requireAuth } = await import("../../middlewares/requireAuth");
  app.use("/api/admin/users", requireAuth, requireAdmin, adminUsers);
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server ? server.close(() => resolve()) : resolve());
  await db.delete(affiliateClicks).where(eq(affiliateClicks.sellerId, seller));
  await db.delete(affiliatePayouts).where(eq(affiliatePayouts.sellerId, seller));
  await db.delete(affiliateCreators).where(eq(affiliateCreators.sellerId, seller));
  await db.delete(affiliatePrograms).where(eq(affiliatePrograms.sellerId, seller));
  await db.delete(giveaways).where(eq(giveaways.sellerId, seller));
  await db.delete(feedNotInterested).where(eq(feedNotInterested.userId, viewer));
  await db.delete(posts).where(eq(posts.userId, seller));
  await db.delete(buyerAddresses).where(eq(buyerAddresses.buyerId, creator));
  await db.delete(follows).where(eq(follows.followerId, viewer));
  await db.delete(users).where(inArray(users.clerkId, ids));
});

describe.each([
  { label: "null", displayName: null },
  { label: "empty", displayName: "" },
])("people ranking with a $label handle-only display name", ({ displayName }) => {
  it("ignores private exact matches in tiers, scores and ordering, signed in or out", async () => {
    await db.update(users).set({ displayName }).where(eq(users.clerkId, rankHandle));
    const ranking = async (as?: string) => {
      const { json } = await request(`/api/public/search/all?q=${rankQuery}&type=people`, as);
      const items = json.sections.people.items;
      expect(items).toHaveLength(3);
      // Prove these are genuinely different viewer contexts, not two anonymous
      // requests: following state is personalized, but ranking must not be.
      expect(items.find((row: any) => row.userId === rankPrefix).isFollowing).toBe(!!as);
      return items.map(({ userId, tier, score }: any) => ({ userId, tier, score }));
    };
    const before = await ranking();
    expect(before[0]).toEqual({ userId: rankPrefix, tier: 1, score: expect.any(Number) });
    expect(before.slice(1).map(({ userId, tier }: any) => ({ userId, tier }))
      .sort((a: any, b: any) => a.userId.localeCompare(b.userId))).toEqual([
      { userId: rankContains, tier: 3 },
      { userId: rankHandle, tier: 3 },
    ]);
    for (const row of before) expect(Number.isFinite(row.score)).toBe(true);
    expect(await ranking(viewer)).toEqual(before);

    try {
      // Both accounts already match publicly. A private exact match must not
      // promote either above the public prefix match, or alter similarity
      // scores when a handle-only account has no display name.
      for (const target of [rankContains, rankHandle, rankPrefix]) {
        await db.update(users).set({ name: rankQuery }).where(eq(users.clerkId, target));
        expect(await ranking()).toEqual(before);
        expect(await ranking(viewer)).toEqual(before);
        await db.update(users).set({ name: "Unrelated private identity" }).where(eq(users.clerkId, target));
        expect(await ranking()).toEqual(before);
        expect(await ranking(viewer)).toEqual(before);
      }
    } finally {
      await db.update(users).set({ name: "Private prefix identity" }).where(eq(users.clerkId, rankPrefix));
      await db.update(users).set({ name: "Private contains identity" }).where(eq(users.clerkId, rankContains));
      await db.update(users).set({ name: "Private handle identity" }).where(eq(users.clerkId, rankHandle));
    }
  });
});

// Null and empty are separate regression cases. Null is a valid "no identity"
// in existing read models; these tests deliberately do not invent new fallbacks.
describe.each([
  { label: "empty public names, public handles", publicName: "", handles: true },
  { label: "null public names, public handles", publicName: null, handles: true },
  { label: "empty public names, no handles", publicName: "", handles: false },
  { label: "null public names, no handles", publicName: null, handles: false },
])("$label", ({ publicName, handles }) => {
  beforeAll(async () => {
    await db.update(users).set({ displayName: publicName, brandName: publicName, username: handles ? sellerHandle : null })
      .where(eq(users.clerkId, seller));
    await db.update(users).set({ displayName: publicName, brandName: publicName, username: handles ? creatorHandle : null })
      .where(eq(users.clerkId, creator));
  });

  const surfaces = [
    {
      label: "signed-out affiliate click",
      path: () => "/api/public/affiliate/click", body: { code },
      check: (body: any) => expect(body).toMatchObject({ valid: true, brand: { name: handles ? `@${sellerHandle}` : "Brand" } }),
    },
    {
      label: "seller's creator list (sellerCreatorRows)",
      path: () => "/api/seller/affiliate", as: seller,
      check: (body: any) => {
        expect(body.creators).toHaveLength(1);
        expect(body.creators[0]).toMatchObject({ creatorId: creator, displayName: handles ? `@${creatorHandle}` : null });
      },
    },
    {
      label: "creator's brand list (creatorBrandRows)",
      path: () => "/api/affiliate/overview", as: creator,
      check: (body: any) => {
        expect(body.brands).toHaveLength(1);
        expect(body.brands[0]).toMatchObject({ sellerId: seller, brandName: handles ? `@${sellerHandle}` : "Brand" });
      },
    },
    {
      label: "creator's brand detail",
      path: () => `/api/affiliate/brands/${seller}`, as: creator,
      check: (body: any) => expect(body).toMatchObject({ sellerId: seller, brandName: handles ? `@${sellerHandle}` : "Brand" }),
    },
    {
      label: "creator's payout history (creatorPayoutRows)",
      path: () => "/api/affiliate/payouts", as: creator,
      check: (body: any) => {
        expect(body.payouts).toHaveLength(1);
        expect(body.payouts[0]).toMatchObject({ sellerId: seller, brandName: "Brand", amountCents: 1234 });
      },
    },
    {
      label: "seller's payout history (sellerPayoutRows)",
      path: () => "/api/seller/affiliate/payouts", as: seller,
      check: (body: any) => {
        expect(body.payouts).toHaveLength(1);
        expect(body.payouts[0]).toMatchObject({ creatorId: creator, creatorName: handles ? `@${creatorHandle}` : "Creator", amountCents: 1234 });
      },
    },
    {
      label: "another user's social profile",
      path: () => `/api/social/profile/${creator}`, as: viewer,
      check: (body: any) => expect(body).toMatchObject({ userId: creator, name: handles ? `@${creatorHandle}` : "Unknown" }),
    },
    {
      label: "social account search",
      path: () => `/api/social/search?q=${PRIVATE}`, as: viewer,
      check: (body: any) => expect(body).toEqual([]),
    },
    {
      label: "signed-out unified people search",
      path: () => `/api/public/search/all?q=${PRIVATE}&type=people`,
      check: (body: any) => expect(body.sections.people.items).toEqual([]),
    },
    {
      label: "signed-in unified people search",
      path: () => `/api/public/search/all?q=${PRIVATE}&type=people`, as: viewer,
      check: (body: any) => expect(body.sections.people.items).toEqual([]),
    },
    {
      label: "feed's hidden-post author",
      path: () => "/api/feed/not-interested", as: viewer,
      check: (body: any) => {
        expect(body.items).toHaveLength(1);
        expect(body.items[0]).toMatchObject({ postId, authorId: seller, authorName: handles ? `@${sellerHandle}` : null });
      },
    },
  ];

  it.each(surfaces)("$label never serializes the private account name", async ({ path, as, body, check }) => {
    const response = await request(path(), as, body);
    // Unified search intentionally echoes the caller's own query; only the
    // returned identity rows, not the input they supplied, must be redacted.
    if (path().startsWith("/api/public/search/all")) {
      const { query: _echoedInput, ...result } = response.json;
      expect(JSON.stringify(result)).not.toContain(PRIVATE);
    } else {
      expect(response.text).not.toContain(PRIVATE);
    }
    check(response.json);
  });

  it.runIf(handles)("still discovers accounts by public handle, never returning private names", async () => {
    for (const [userId, handle] of [[seller, sellerHandle], [creator, creatorHandle]]) {
      const response = await request(`/api/social/search?q=${handle}`, viewer);
      expect(response.json.find((row: any) => row.userId === userId)).toMatchObject({ name: `@${handle}` });
      expect(response.text).not.toContain(PRIVATE);
    }
    // People excludes seller-only accounts; brands remains a separate section.
    for (const as of [undefined, viewer]) {
      const response = await request(`/api/public/search/all?q=${creatorHandle}&type=people`, as);
      expect(response.json.sections.people.items).toHaveLength(1);
      expect(response.json.sections.people.items[0]).toMatchObject({ userId: creator, name: `@${creatorHandle}` });
      expect(response.text).not.toContain(PRIVATE);
      const brandResponse = await request(`/api/public/search/all?q=${sellerHandle}&type=brands`, as);
      expect(brandResponse.json.sections.brands.items.map((row: any) => row.sellerId)).toEqual([seller]);
      expect(brandResponse.text).not.toContain(PRIVATE);
    }
  });

  it("keeps the private name out of giveaway HTML and social metadata", async () => {
    const { text } = await request(`/g/${code}`);
    const brand = handles ? `@${sellerHandle}` : "Brand";
    expect(text).not.toContain(PRIVATE);
    expect(text).toContain(`<p class="host">Hosted by ${brand}</p>`);
    for (const attribute of ['property="og:description"', 'name="twitter:description"']) {
      expect(text).toContain(`<meta ${attribute} content="Win A tee. Hosted by ${brand}.">`);
    }
  });

  it("preserves the owner's private account and shipping recipient names", async () => {
    expect((await request("/api/auth/me", creator)).json).toMatchObject({ clerkId: creator, name: PRIVATE });
    expect((await request("/api/seller/profile", seller)).json).toMatchObject({ contactEmail: `${seller}@example.test` });
    const addresses = (await request("/api/buyer/addresses", creator)).json;
    expect(addresses).toHaveLength(1);
    expect(addresses[0]).toMatchObject({ buyerId: creator, recipientName: PRIVATE });
    // An unrelated account still cannot request the owner's address book.
    expect((await request(`/api/buyer/addresses?buyerId=${creator}`, viewer)).json).toEqual([]);
  });

  it("preserves authorized admin names without granting visitors access", async () => {
    const response = await request(`/api/admin/users/${creator}`, admin);
    expect(response.json).toMatchObject({ clerkId: creator, name: PRIVATE });
    expect((await fetch(`${base}/api/admin/users/${creator}`, { headers: { "x-test-user": viewer } })).status).toBe(403);
    expect((await fetch(`${base}/api/admin/users/${creator}`)).status).toBe(401);
    const searchPath = `/api/admin/users?q=${PRIVATE}`;
    const search = await request(searchPath, admin);
    expect(search.json.items.map((row: any) => row.clerkId).sort()).toEqual([seller, creator].sort());
    expect((await fetch(`${base}${searchPath}`, { headers: { "x-test-user": viewer } })).status).toBe(403);
    expect((await fetch(`${base}${searchPath}`)).status).toBe(401);
  });
});

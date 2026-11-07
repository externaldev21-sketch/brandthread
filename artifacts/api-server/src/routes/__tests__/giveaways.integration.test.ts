import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import crypto from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { and, eq, inArray, like, or } from "drizzle-orm";
import {
  blocks, db, follows, giveawayDraws, giveawayEntries, giveaways, giveawayWinners, accountProfiles,
  notificationDeliveries, notificationsFeed, postComments, posts, pushTokens, users,
} from "@workspace/db";
import { hashEligible, drawGiveaway, generateShareCode, REQUIRED_RULES_FOOTER, PLATFORM_SPONSOR_DISCLAIMER, withGiveawayDisclosures, notifyWinners } from "../../lib/giveaways";
import { sendBrandthreadEmail } from "../../lib/brandthreadEmail";
import { materialiseEntryFor, materialiseAllEntries } from "../../lib/giveaways";

vi.mock("../../middlewares/requireAuth", () => ({
  requireAuth: (req: any, _res: any, next: () => void) => {
    req.clerkUserId = req.header("x-test-user-id");
    next();
  },
}));
vi.mock("@clerk/express", () => ({
  getAuth: (req: any) => ({ userId: req.header("x-test-user-id") || null }),
}));
vi.mock("../../middlewares/requireRole", () => ({
  requirePermission: () => (_req: any, _res: any, next: () => void) => next(),
}));
vi.mock("../../middlewares/rateLimit", () => ({
  rateLimit: () => (_req: any, _res: any, next: () => void) => next(),
}));

const sfx = crypto.randomBytes(5).toString("hex");
vi.mock("../../lib/brandthreadEmail", async importOriginal => ({
  ...await importOriginal<typeof import("../../lib/brandthreadEmail")>(),
  sendBrandthreadEmail: vi.fn(async () => true),
}));
const id = (n: string) => `gw-${sfx}-${n}`;
const S = id("seller");
const O = id("other");
const names = ["u1", "u2", "u3", "u4", "u5", "u6", "f1", "f2", "f3", "minor13", "minor17", "unknownAge"];
const loadSeller = id("load-seller");
const loadPrefix = id("load-");
const everyone = [S, O, loadSeller, ...names.map(id)];
const pushed: string[] = [];
let server: Server;
let base = "";
let postId = "";
let g1: any;
let g1Winner: string;

async function api(method: string, path: string, as: string | null, body?: unknown, prefix = "/api/seller/giveaways") {
  const payload = method === "POST" && path === "/" && prefix === "/api/seller/giveaways"
    ? { prizeRetailValueCents: 20_000, sponsorBusinessAddress: "123 Example Street, New York, NY 10001, USA", ...(body as object) } : body;
  const r = await fetch(`${base}${prefix}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(as ? { "x-test-user-id": as } : {}) },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  return { status: r.status, body: await r.json() as any };
}
const pub = (path: string, as: string | null) => api("GET", path, as, undefined, "/api/giveaways");

const realFetch = globalThis.fetch;
const iso = (ms: number) => new Date(Date.now() + ms).toISOString();

beforeAll(async () => {
  vi.stubGlobal("fetch", async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith("https://exp.host/")) {
      const messages = JSON.parse(init.body) as { to: string }[];
      for (const m of messages) pushed.push(m.to);
      return new Response(JSON.stringify({ data: messages.map((_, i) => ({ status: "ok", id: `t-${i}` })) }), { status: 200 });
    }
    if (!url.startsWith("http://127.0.0.1")) throw new Error(`Unexpected network call: ${url}`);
    return realFetch(input, init);
  });

  await db.insert(users).values(everyone.map((clerkId) => ({
    clerkId, email: `${clerkId}@test.local`, name: clerkId, displayName: clerkId,
    username: clerkId.replace(/[^a-z0-9]/gi, "").slice(0, 28), role: "buyer",
    accountType: clerkId === S || clerkId === O || clerkId === loadSeller ? "seller" : "buyer",
    ageBand: clerkId === id("minor13") || clerkId === id("minor17") ? "13_17"
      : clerkId === id("unknownAge") ? null : "18_plus",
  })));
  const [p] = await db.insert(posts).values({ userId: S, mediaUrl: "https://example.test/p.jpg" }).returning({ id: posts.id });
  postId = p!.id;
  // u1..u6 follow S; u3 does not (removed below); f1..f3 follow O.
  await db.insert(follows).values([
    ...["u1", "u2", "u4", "u5", "u6", "minor13", "minor17", "unknownAge"].map((n) => ({ followerId: id(n), followingId: S })),
    ...["f1", "f2", "f3"].map((n) => ({ followerId: id(n), followingId: O })),
  ]);
  await db.insert(blocks).values({ blockerId: S, blockedId: id("u5") });
  await db.insert(postComments).values([
    { postId, authorId: id("u1"), body: "Love this jacket" },
    { postId, authorId: id("u2"), body: "Would wear daily" },
    { postId, authorId: id("u2"), body: "Commenting again for luck" },
    { postId, authorId: id("u3"), body: "Not following but commenting" },
    { postId, authorId: id("u4"), body: "@a @b @c" },
    { postId, authorId: id("u5"), body: "I am blocked but commenting" },
    { postId, authorId: S, body: "Thanks everyone" },
    ...["minor13", "minor17", "unknownAge"].map((n) => ({ postId, authorId: id(n), body: "A qualifying giveaway comment" })),
  ]);
  await db.insert(pushTokens).values(names.map((n) => ({ userId: id(n), token: `ExponentPushToken[gw-${sfx}-${n}]`, platform: "ios" })));

  const { sellerGiveawaysRouter, publicGiveawaysRouter } = await import("../giveaways");
  const app = express();
  app.use(express.json());
  app.use("/api/seller/giveaways", sellerGiveawaysRouter);
  app.use("/api/giveaways", publicGiveawaysRouter);
  const { giveawayLanding } = await import("../giveawayLanding");
  app.get("/g/:code", giveawayLanding);
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await new Promise<void>((r) => server.close(() => r()));
  const ourFeed = or(inArray(notificationsFeed.userId, everyone), like(notificationsFeed.userId, `${loadPrefix}%`));
  const feed = await db.select({ id: notificationsFeed.id }).from(notificationsFeed).where(ourFeed);
  if (feed.length) await db.delete(notificationDeliveries).where(inArray(notificationDeliveries.notificationId, feed.map((f) => f.id)));
  await db.delete(notificationsFeed).where(ourFeed);
  await db.delete(giveaways).where(like(giveaways.sellerId, `gw-${sfx}-%`)); // cascades entries/draws/winners
  await db.delete(postComments).where(eq(postComments.postId, postId));
  await db.delete(posts).where(eq(posts.id, postId));
  await db.delete(blocks).where(or(inArray(blocks.blockerId, everyone), eq(blocks.blockedId, loadSeller)));
  await db.delete(follows).where(inArray(follows.followingId, everyone));
  await db.delete(pushTokens).where(inArray(pushTokens.userId, everyone));
  await db.delete(users).where(or(inArray(users.clerkId, everyone), like(users.clerkId, `${loadPrefix}%`)));
});

describe("giveaway creation", () => {
  it.each(["suspendedAt", "deletedAt", "deletionRequestedAt"] as const)(
    "hides the public landing when its seller has %s",
    async (field) => {
      const code = generateShareCode();
      const [giveaway] = await db.insert(giveaways).values({
        sellerId: O, title: "Unavailable seller", prizeText: "A jacket",
        rulesText: "NO PURCHASE NECESSARY", startsAt: new Date(), endsAt: new Date(Date.now() + 3600000),
        shareCode: code,
      }).returning({ id: giveaways.id });
      try {
        expect((await fetch(`${base}/g/${code}`)).status).toBe(200);
        await db.update(users).set({ [field]: new Date() }).where(eq(users.clerkId, O));
        const response = await fetch(`${base}/g/${code}`);
        expect(response.status).toBe(404);
        expect(await response.text()).toBe("Giveaway not found");
      } finally {
        await db.update(users).set({ [field]: null }).where(eq(users.clerkId, O));
        await db.delete(giveaways).where(eq(giveaways.id, giveaway.id));
      }
    },
  );
  it("rejects invalid input and someone else's post", async () => {
    const base_ = { title: "Jacket giveaway", prizeText: "The black jacket", rulesText: "NO PURCHASE NECESSARY", startsAt: iso(-86_400_000), endsAt: iso(3_600_000), winnerCount: 1, postId };
    expect((await api("POST", "/", S, { ...base_, winnerCount: 0 })).status).toBe(400);
    expect((await api("POST", "/", O, base_)).body.code).toBe("INVALID_REFERENCE");
  });

  it("creates a giveaway with a share link, and refuses an overlapping one", async () => {
    const r = await api("POST", "/", S, {
      title: "Jacket giveaway", prizeText: "The black jacket", rulesText: "NO PURCHASE NECESSARY TO ENTER",
      startsAt: iso(-86_400_000), endsAt: iso(3_600_000), winnerCount: 1, postId, region: "US", eligibility: "18+",
    });
    expect(r.status).toBe(201);
    expect(r.body.phase).toBe("live");
    expect(r.body.shareUrl).toBe(`https://brandthread.app/g/${r.body.shareCode}`);
    g1 = r.body;
    const dup = await api("POST", "/", S, {
      title: "Second", prizeText: "x", rulesText: "rules", startsAt: iso(-1000), endsAt: iso(7_200_000), winnerCount: 1,
    });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe("GIVEAWAY_OVERLAP");
  });

  it("returns an editable rules template that says no purchase necessary", async () => {
    const r = await api("GET", "/rules-template?prizeText=A%20jacket&winnerCount=2&postEntry=1", S);
    expect(r.body.rulesText).toMatch(/NO PURCHASE NECESSARY/);
    expect(r.body.rulesText).toContain("A jacket");
  });
});

describe("buyer-facing entry", () => {
  it("shows the live giveaway on the seller's profile lookup and each viewer's own entry status", async () => {
    const live = await pub(`/seller/${S}/live`, id("u1"));
    expect(live.body.giveaway.id).toBe(g1.id);
    expect(live.body.giveaway.me).toMatchObject({ followed: true, commented: true, eligible: true });
    const spam = await pub(`/${g1.shareCode}`, id("u4"));
    expect(spam.body.me).toMatchObject({ followed: true, commented: false, eligible: false, excludedReason: "spam_comment" });
    const nofollow = await pub(`/${g1.shareCode}`, id("u3"));
    expect(nofollow.body.me).toMatchObject({ followed: false, eligible: false, excludedReason: "not_following" });
    const blocked = await pub(`/${g1.shareCode}`, id("u5"));
    expect(blocked.body.me.excludedReason).toBe("blocked");
    const anon = await pub(`/${g1.shareCode}`, null);
    expect(anon.status).toBe(200);
    expect(anon.body.me).toBeNull();
    expect((await pub("/seller/nobody/live", null)).body.giveaway).toBeNull();
    expect((await pub("/short", null)).status).toBe(404);
  });

  it("one person who follows later becomes eligible on their next view", async () => {
    await db.insert(follows).values({ followerId: id("u3"), followingId: S });
    const r = await pub(`/${g1.shareCode}`, id("u3"));
    expect(r.body.me).toMatchObject({ followed: true, commented: true, eligible: true });
    await db.delete(follows).where(eq(follows.followerId, id("u3")));
  });

  it("rejects 13–17 and unknown-age accounts despite qualifying follows and comments", async () => {
    for (const name of ["minor13", "minor17", "unknownAge"]) {
      const result = await pub(`/${g1.shareCode}`, id(name));
      expect(result.body.me).toMatchObject({ followed: true, commented: true, eligible: false, excludedReason: "age" });
    }
  });

  it("cleans legacy stored rules on read without duplicating the mandatory footer", async () => {
    const legacy = "NO PURCHASE NECESSARY.\nSponsor: Example. This giveaway is not sponsored, endorsed or administered by Brandthread."
      + `\n${PLATFORM_SPONSOR_DISCLAIMER}\n${REQUIRED_RULES_FOOTER}`;
    await db.update(giveaways).set({ rulesText: legacy }).where(eq(giveaways.id, g1.id));
    const result = await pub(`/${g1.shareCode}`, id("u1"));
    expect(result.body.rulesText).toBe(`${withGiveawayDisclosures("NO PURCHASE NECESSARY.\nSponsor: Example.", g1)}\n\n${REQUIRED_RULES_FOOTER}`);
    expect((await api("GET", `/${g1.id}`, S)).body.rulesText).toBe(result.body.rulesText);
  });
});

describe("draw", () => {
  it("cannot draw before the giveaway ends, and other sellers cannot touch it", async () => {
    expect((await api("POST", `/${g1.id}/draw`, S)).body.code).toBe("NOT_ENDED");
    expect((await api("GET", `/${g1.id}`, O)).status).toBe(404);
    expect((await api("POST", `/${g1.id}/draw`, O)).status).toBe(404);
    expect((await api("POST", `/${g1.id}/end`, O)).status).toBe(404);
  });

  it("draws from real follows + comments only: one entry per person, seller/blocked/spam/non-followers excluded", async () => {
    expect((await api("POST", `/${g1.id}/end`, S)).status).toBe(200);
    const r = await api("POST", `/${g1.id}/draw`, S);
    expect(r.status).toBe(201);
    expect(r.body.phase).toBe("drawn");
    expect(r.body.entries.eligible).toBe(2);
    for (const name of ["minor13", "minor17", "unknownAge"]) {
      expect(r.body.excludedEntries.find((entry: any) => entry.userId === id(name))).toMatchObject({ reason: "age" });
    }
    expect(r.body.winners).toHaveLength(1);
    g1Winner = r.body.winners[0].userId;
    expect([id("u1"), id("u2")]).toContain(g1Winner);

    const entries = await db.select().from(giveawayEntries).where(eq(giveawayEntries.giveawayId, g1.id));
    expect(new Set(entries.map((e) => e.userId)).size).toBe(entries.length); // one per person
    expect(entries.filter((e) => e.eligible).map((e) => e.userId).sort()).toEqual([id("u1"), id("u2")].sort());
    expect(entries.find((e) => e.userId === S)?.excludedReason).toBe("seller");
    expect(entries.find((e) => e.userId === id("u5"))?.excludedReason).toBe("blocked");
    for (const name of ["minor13", "minor17", "unknownAge"]) {
      expect(entries.find((entry) => entry.userId === id(name))).toMatchObject({ eligible: false, excludedReason: "age" });
    }

    const [audit] = await db.select().from(giveawayDraws).where(eq(giveawayDraws.giveawayId, g1.id));
    expect(audit).toMatchObject({ drawNumber: 1, eligibleCount: 2, drawnBy: S });
    expect(audit!.eligibleHash).toBe(hashEligible([id("u1"), id("u2")]));
    expect(audit!.winnerIds).toEqual([g1Winner]);
  });

  it("notifies the winner in-app and by push, and a second draw is refused", async () => {
    const feed = await db.select().from(notificationsFeed).where(eq(notificationsFeed.type, "giveaway_won"));
    const mine = feed.filter((f) => f.userId.startsWith(`gw-${sfx}-`));
    expect(mine).toHaveLength(1);
    expect(mine[0]!.userId).toBe(g1Winner);
    expect(mine[0]).toMatchObject({ targetType: "giveaway", targetId: g1.shareCode });
    expect(pushed).toContain(`ExponentPushToken[gw-${sfx}-${g1Winner.slice(`gw-${sfx}-`.length)}]`);
    expect((await api("POST", `/${g1.id}/draw`, S)).body.code).toBe("ALREADY_DRAWN");
    // Finished giveaway disappears from the profile card; the winner sees that they won.
    expect((await pub(`/seller/${S}/live`, null)).body.giveaway).toBeNull();
    expect((await pub(`/${g1.shareCode}`, g1Winner)).body.youWon).toBe(true);
  });

  it("redraw requires a reason, records the previous winner, and never re-picks a past winner", async () => {
    const detail = (await api("GET", `/${g1.id}`, S)).body;
    const winnerRow = detail.winners[0];
    expect((await api("POST", `/${g1.id}/winners/${winnerRow.id}/redraw`, S, { reason: "" })).body.code).toBe("REASON_REQUIRED");
    expect((await api("POST", `/${g1.id}/winners/${winnerRow.id}/redraw`, S, { reason: "Too early" })).body.code).toBe("PRIZE_NOT_REDRAWABLE");
    await db.update(giveawayWinners).set({ claimDeadlineAt: new Date(Date.now() - 1000) }).where(eq(giveawayWinners.id, winnerRow.id));
    const r = await api("POST", `/${g1.id}/winners/${winnerRow.id}/redraw`, S, { reason: "Winner did not respond" });
    expect(r.status).toBe(201);
    const active = r.body.winners.filter((w: any) => w.status === "active");
    const replaced = r.body.winners.filter((w: any) => w.status === "replaced");
    expect(active).toHaveLength(1);
    expect(active[0].userId).not.toBe(g1Winner);
    expect(replaced).toHaveLength(1);
    expect(replaced[0]).toMatchObject({ userId: g1Winner, replacedReason: "Winner did not respond" });
    expect(r.body.draws.map((d: any) => d.drawNumber)).toEqual([1, 2]);
    expect(r.body.draws[1].reason).toBe("Winner did not respond");
    expect(["minor13", "minor17", "unknownAge"].map(id)).not.toContain(active[0].userId);
    expect(pushed.some((token) => /minor13|minor17|unknownAge/.test(token))).toBe(false);

    // Nobody eligible is left: a further redraw is refused rather than repeating a winner.
    await db.update(giveawayWinners).set({ claimDeadlineAt: new Date(Date.now() - 1000) }).where(eq(giveawayWinners.id, active[0].id));
    const again = await api("POST", `/${g1.id}/winners/${active[0].id}/redraw`, S, { reason: "Also unreachable" });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("NO_ELIGIBLE_ENTRIES");
    expect((await api("POST", `/${g1.id}/winners/${winnerRow.id}/redraw`, S, { reason: "again" })).body.code).toBe("ALREADY_REPLACED");
  });

  it("lets the seller mark the prize shipped, and only the owning seller", async () => {
    const detail = (await api("GET", `/${g1.id}`, S)).body;
    const active = detail.winners.find((w: any) => w.status === "active");
    expect((await api("POST", `/${g1.id}/winners/${active.id}/shipped`, O, { shipped: true })).status).toBe(404);
    const unclaimed = await api("POST", `/${g1.id}/winners/${active.id}/shipped`, S, { shipped: true });
    expect(unclaimed.status).toBe(400);
    expect(unclaimed.body.error).toBe("The winner hasn't added a shipping address yet.");
    const [beforeClaim] = await db.select().from(giveawayWinners).where(eq(giveawayWinners.id, active.id));
    expect(beforeClaim.shippedAt).toBeNull();
    await db.update(giveawayWinners).set({ claimedAt: new Date(), shippingAddress: {
      name: "Winner", line1: "1 Main St", city: "Austin", region: "TX", postalCode: "78701", country: "US",
    } }).where(eq(giveawayWinners.id, active.id));
    const r = await api("POST", `/${g1.id}/winners/${active.id}/shipped`, S, { shipped: true });
    expect(r.status).toBe(200);
    expect(r.body.shippedAt).toBeTruthy();
    const [row] = await db.select().from(giveawayWinners).where(eq(giveawayWinners.id, active.id));
    expect(row!.shippedAt).not.toBeNull();
  });

  it("keeps each seller's giveaways separate", async () => {
    expect((await api("GET", "/", O)).body.giveaways).toHaveLength(0);
    expect((await api("GET", "/", S)).body.giveaways).toHaveLength(1);
  });
});

describe("giveaway prize claims", () => {
  it.each(["A jacket", "A jacket.", "A jacket!", "A jacket?"])("punctuates the prize once: %s", async prizeText => {
    const [winner] = await db.select().from(giveawayWinners).where(eq(giveawayWinners.giveawayId, g1.id)).limit(1);
    await notifyWinners({ ...g1, prizeText }, [winner.id]);
    const punctuation = /[.!?]$/.test(prizeText) ? "" : ".";
    expect(vi.mocked(sendBrandthreadEmail).mock.calls.at(-1)?.[0]).toMatchObject({
      subject: `You won ${S}'s giveaway`,
      html: expect.stringContaining(`${prizeText}${punctuation} Claim your prize`),
    });
  });
  it("emails the selected winner with the claim deadline and prize link", async () => {
    await vi.waitFor(() => expect(sendBrandthreadEmail).toHaveBeenCalledWith(expect.objectContaining({
      to: `${g1Winner}@test.local`,
      subject: `You won ${S}'s giveaway`,
      html: expect.stringContaining("Claim your prize and add your shipping address by"),
    })));
  });
  it.each([
    { brandName: "Public Brand", displayName: "Public Person", username: "public_handle", title: "You won Public Brand's giveaway" },
    { brandName: "  ", displayName: "Public Person", username: "public_handle", title: "You won Public Person's giveaway" },
    { brandName: null, displayName: "", username: "public_handle", title: "You won @public_handle's giveaway" },
    { brandName: null, displayName: "", username: null, title: "You won a giveaway" },
  ])("uses the public seller identity in winner titles: $title", async ({ title, ...identity }) => {
    const [original] = await db.select({ brandName: users.brandName, displayName: users.displayName, username: users.username })
      .from(users).where(eq(users.clerkId, S));
    const [winner] = await db.select().from(giveawayWinners).where(eq(giveawayWinners.giveawayId, g1.id)).limit(1);
    try {
      await db.update(users).set(identity).where(eq(users.clerkId, S));
      await notifyWinners(g1, [winner.id]);
      expect(vi.mocked(sendBrandthreadEmail).mock.calls.at(-1)?.[0].subject).toBe(title);
    } finally {
      await db.update(users).set(original).where(eq(users.clerkId, S));
    }
  });
  it("claims only the selected adult winner, stores their address privately, and prevents redraw", async () => {
    const [g] = await db.insert(giveaways).values({
      sellerId: S, title: "Claim test", prizeText: "A jacket", winnerCount: 1,
      startsAt: new Date(Date.now() - 3600_000), endsAt: new Date(Date.now() - 1000),
      status: "drawn", shareCode: generateShareCode(), rulesText: "No purchase necessary",
    }).returning();
    const [draw] = await db.insert(giveawayDraws).values({
      giveawayId: g.id, drawNumber: 1, eligibleCount: 1, eligibleHash: "claim-test",
      winnerIds: [id("u1")], drawnBy: S,
    }).returning();
    const [winner] = await db.insert(giveawayWinners).values({
      giveawayId: g.id, drawId: draw.id, userId: id("u1"), position: 1,
    }).returning();
    expect(winner.claimDeadlineAt.getTime() - winner.createdAt.getTime()).toBe(72 * 3600_000);
    const address = { name: "Test Winner", line1: "45 Test Avenue", city: "Austin", region: "TX", postalCode: "78701", country: "US" };
    const claim = (as: string, shippingAddress: unknown) => api("POST", `/${g.shareCode}/claim`, as, { shippingAddress }, "/api/giveaways");
    expect((await claim(O, address)).body.code).toBe("NOT_WINNER");
    expect((await claim(id("u1"), {})).body.code).toBe("INVALID_SHIPPING_ADDRESS");
    expect((await claim(id("u1"), address)).status).toBe(200);
    expect((await claim(id("u1"), address)).status).toBe(200);
    const [stored] = await db.select().from(giveawayWinners).where(eq(giveawayWinners.id, winner.id));
    expect(stored.claimedAt).toBeInstanceOf(Date);
    expect(stored.shippingAddress).toMatchObject(address);
    expect((await pub(`/${g.shareCode}`, O)).body.yourPrize).toBeNull();
    expect(JSON.stringify((await pub(`/${g.shareCode}`, O)).body)).not.toContain(address.line1);
    const own = (await pub(`/${g.shareCode}`, id("u1"))).body;
    expect(own.yourPrize.claimedAt).toBeTruthy();
    const seller = (await api("GET", `/${g.id}`, S)).body;
    expect(seller.winners[0]).toMatchObject({ canRedraw: false, shippingAddress: address });
    await db.update(giveawayWinners).set({ claimDeadlineAt: new Date(Date.now() - 1000) }).where(eq(giveawayWinners.id, winner.id));
    expect((await api("POST", `/${g.id}/winners/${winner.id}/redraw`, S, { reason: "Already claimed" })).body.code).toBe("PRIZE_NOT_REDRAWABLE");
    await db.update(giveawayWinners).set({ claimedAt: null, shippingAddress: null }).where(eq(giveawayWinners.id, winner.id));
    expect((await claim(id("u1"), address)).body.code).toBe("CLAIM_EXPIRED");
  });
});

describe("large giveaway candidate pools", () => {
  it("draws successfully from 40,000 followers, merging age and both-direction block signals across batches", async () => {
    const candidateId = (index: number) => `${loadPrefix}${String(index).padStart(5, "0")}`;
    // Fixture creation is batched too: the regression must reach the actual
    // signal queries, not fail from a giant fixture INSERT first.
    for (let offset = 0; offset < 40_000; offset += 500) {
      const ids = Array.from({ length: 500 }, (_, index) => candidateId(offset + index));
      await db.insert(users).values(ids.map((clerkId) => ({
        clerkId, name: "Giveaway load-test entrant", email: `${clerkId}@test.local`,
        ageBand: clerkId === candidateId(39_999) ? "13_17" : "18_plus",
        role: "buyer", accountType: "buyer",
      })));
      await db.insert(follows).values(ids.map((followerId) => ({
        followerId, followingId: loadSeller, createdAt: new Date(Date.now() - 2 * 86_400_000),
      })));
    }
    await db.insert(blocks).values([
      { blockerId: loadSeller, blockedId: candidateId(4_999) },
      { blockerId: candidateId(19_999), blockedId: loadSeller },
    ]);
    const now = new Date();
    const [giveaway] = await db.insert(giveaways).values({
      sellerId: loadSeller, shareCode: generateShareCode(), title: "Large follow-only giveaway",
      prizeText: "A jacket", rulesText: "No purchase necessary. Adults only.", winnerCount: 1,
      startsAt: new Date(now.getTime() - 172_800_000), endsAt: new Date(now.getTime() - 86_400_000),
    }).returning();
    const result = await drawGiveaway(giveaway!.id, loadSeller, { now, randomInt: () => 0 });
    expect(result.draw.eligibleCount).toBe(39_997);
    expect(result.winners).toHaveLength(1);
    expect(result.winners[0].userId).toBe(candidateId(0));
    const entries = await db.select({ userId: giveawayEntries.userId, eligible: giveawayEntries.eligible, reason: giveawayEntries.excludedReason })
      .from(giveawayEntries).where(eq(giveawayEntries.giveawayId, giveaway!.id));
    expect(entries).toHaveLength(40_000);
    const excluded = entries.filter((entry) => !entry.eligible);
    expect(excluded).toHaveLength(3);
    expect(excluded.find((entry) => entry.userId === candidateId(39_999))?.reason).toBe("age");
    expect(excluded.filter((entry) => entry.reason === "blocked")).toHaveLength(2);
  }, 120_000);
});

describe("concurrent draws", () => {
  it("lets exactly one of two simultaneous draws win, with no duplicate winners", async () => {
    const created = await api("POST", "/", O, {
      title: "Follow to win", prizeText: "A tee", rulesText: "NO PURCHASE NECESSARY",
      startsAt: iso(-3_600_000), endsAt: iso(3_600_000), winnerCount: 2,
    });
    expect(created.status).toBe(201);
    await api("POST", `/${created.body.id}/end`, O);
    const results = await Promise.all([
      api("POST", `/${created.body.id}/draw`, O),
      api("POST", `/${created.body.id}/draw`, O),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const winners = await db.select().from(giveawayWinners).where(eq(giveawayWinners.giveawayId, created.body.id));
    expect(winners).toHaveLength(2);
    expect(new Set(winners.map((w) => w.userId)).size).toBe(2);
    const draws = await db.select().from(giveawayDraws).where(eq(giveawayDraws.giveawayId, created.body.id));
    expect(draws).toHaveLength(1);
  });

  it("deduplicates linked profiles on both individual views and whole-pool materialisation", async () => {
    const [source] = await db.select().from(giveaways).where(eq(giveaways.id, g1.id));
    const [giveaway] = await db.insert(giveaways).values({
      ...source!, id: crypto.randomUUID(), shareCode: crypto.randomBytes(8).toString("hex"),
      status: "open", postId: null, startsAt: new Date("2020-01-01"), endsAt: new Date("2099-01-01"),
    }).returning();
    await db.insert(accountProfiles).values([
      { loginClerkId: id("u1"), profileClerkId: id("u1"), role: "buyer" },
      { loginClerkId: id("u1"), profileClerkId: id("u2"), role: "seller" },
    ]);
    try {
      await db.update(follows).set({ createdAt: new Date("2026-01-01") })
        .where(and(eq(follows.followerId, id("u1")), eq(follows.followingId, S)));
      await db.update(follows).set({ createdAt: new Date("2026-02-01") })
        .where(and(eq(follows.followerId, id("u2")), eq(follows.followingId, S)));
      expect(await materialiseEntryFor(giveaway!, id("u2"))).toMatchObject({ eligible: false, excludedReason: "duplicate_person" });
      expect(await materialiseEntryFor(giveaway!, id("u1"))).toMatchObject({ eligible: true });
      const decisions = await materialiseAllEntries(giveaway!);
      expect(decisions.filter(entry => [id("u1"), id("u2")].includes(entry.userId) && entry.eligible)).toHaveLength(1);
    } finally {
      await db.delete(accountProfiles).where(eq(accountProfiles.loginClerkId, id("u1")));
    }
  });
});

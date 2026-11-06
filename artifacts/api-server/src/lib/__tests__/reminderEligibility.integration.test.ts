import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import {
  db, users, accountProfiles, firstOrderDiscounts, orders, returns,
  disputes, orderProblemReports, orderReviewRequests, follows, giveaways, giveawayEntries,
} from "@workspace/db";
import { materialiseAllEntries, materialiseEntryFor } from "../giveaways";
import { dbReviewRequestDeps } from "../../jobs/reviewRequest";
import { isFirstOrderDiscountEligible, reserveFirstOrderDiscount } from "../firstOrderDiscount";

vi.mock("../threadCash/wallet", () => ({ isFeatureEnabled: async () => true }));

const suffix = randomUUID();
const seller = `rules-seller-${suffix}`;
const buyer = `rules-buyer-${suffix}`;
const sibling = `rules-sibling-${suffix}`;
const other = `rules-other-${suffix}`;
const late = `rules-late-${suffix}`;
const ids = [seller, buyer, sibling, other, late];
const now = new Date("2026-11-04T12:00:00Z");
const end = new Date("2026-11-01T12:00:00Z");
const orderId = randomUUID();
const giveawayId = randomUUID();
const identity = { sellerId: seller, cardFingerprint: `verified-${suffix}` };

beforeAll(async () => {
  await db.insert(users).values(ids.map((clerkId) => ({ clerkId, email: `${clerkId}@test.invalid`, name: "Test", ageBand: "18_plus" as const })));
  await db.insert(accountProfiles).values([
    { loginClerkId: buyer, profileClerkId: buyer, role: "buyer" },
    { loginClerkId: buyer, profileClerkId: sibling, role: "seller" },
  ]);
  await db.insert(orders).values({
    id: orderId, ownerId: seller, buyerId: buyer, orderNumber: `rules-${suffix}`,
    status: "delivered", totalCents: 1000, subtotalCents: 1000, paidAt: new Date("2026-10-29T12:00:00Z"), deliveredAt: end,
  });
  await db.insert(giveaways).values({
    id: giveawayId, sellerId: seller, shareCode: suffix, title: "Test giveaway", prizeText: "Test prize",
    startsAt: new Date("2026-10-28T12:00:00Z"), endsAt: end, rulesText: "No purchase necessary.",
  });
  await db.insert(follows).values([
    { followingId: seller, followerId: buyer, createdAt: new Date(end.getTime() - 1000) },
    { followingId: seller, followerId: late, createdAt: new Date(end.getTime() + 1000) },
  ]);
});

afterAll(async () => {
  await db.delete(orderReviewRequests).where(eq(orderReviewRequests.orderId, orderId));
  await db.delete(returns).where(eq(returns.orderId, orderId));
  await db.delete(disputes).where(eq(disputes.orderId, orderId));
  await db.delete(orderProblemReports).where(eq(orderProblemReports.orderId, orderId));
  await db.delete(orders).where(eq(orders.id, orderId));
  await db.delete(giveaways).where(eq(giveaways.id, giveawayId));
  await db.delete(follows).where(eq(follows.followingId, seller));
  await db.delete(firstOrderDiscounts).where(inArray(firstOrderDiscounts.buyerId, ids));
  await db.delete(accountProfiles).where(eq(accountProfiles.loginClerkId, buyer));
  await db.delete(users).where(inArray(users.clerkId, ids));
});

describe("review request database guards", () => {
  const candidate = async () => (await dbReviewRequestDeps.findCandidates(now)).some((row) => row.orderId === orderId);
  it.each(["return", "problem", "dispute"] as const)("waits for an open %s at discovery and claim time, then retries after resolution", async (kind) => {
    expect(await candidate()).toBe(true);
    const id = randomUUID();
    if (kind === "return") await db.insert(returns).values({ id, orderId, buyerId: buyer, sellerId: seller, reason: "damaged", status: "pending" });
    if (kind === "problem") await db.insert(orderProblemReports).values({ id, orderId, buyerId: buyer, sellerId: seller, type: "damaged", description: "Test", status: "open" });
    if (kind === "dispute") await db.insert(disputes).values({ id, orderId, sellerId: seller, stripeDisputeId: `dp_${id}`, status: "needs_response" });
    expect(await candidate()).toBe(false);
    expect(await dbReviewRequestDeps.claim(orderId, buyer, now)).toBe(false);
    if (kind === "return") await db.update(returns).set({ status: "denied" }).where(eq(returns.id, id));
    if (kind === "problem") await db.update(orderProblemReports).set({ status: "resolved" }).where(eq(orderProblemReports.id, id));
    if (kind === "dispute") await db.update(disputes).set({ status: "won" }).where(eq(disputes.id, id));
    expect(await candidate()).toBe(true);
    expect(await dbReviewRequestDeps.claim(orderId, buyer, now)).toBe(true);
    await db.delete(orderReviewRequests).where(eq(orderReviewRequests.orderId, orderId));
  });
  it("does not request reviews after the 30-day limit, even after resolution", async () => {
    expect((await dbReviewRequestDeps.findCandidates(new Date(now.getTime() + 31 * 86_400_000))).some((row) => row.orderId === orderId)).toBe(false);
  });
});

describe("giveaway follow cutoff", () => {
  it("excludes late follows both in the draw pool and direct entry refresh (including old cached entries)", async () => {
    const [g] = await db.select().from(giveaways).where(eq(giveaways.id, giveawayId));
    await db.insert(giveawayEntries).values({ giveawayId, userId: late, eligible: true, followed: true });
    const entries = await materialiseAllEntries(g);
    expect(entries.find((e) => e.userId === buyer)?.eligible).toBe(true);
    expect(entries.find((e) => e.userId === late)).toMatchObject({ eligible: false, excludedReason: "not_following" });
    expect(await materialiseEntryFor(g, late)).toMatchObject({ eligible: false, excludedReason: "not_following" });
  });
});

describe("person and bound-card discount eligibility", () => {
  it("fails closed without verified card proof, regardless of flag", async () => {
    expect(await isFirstOrderDiscountEligible(other)).toBe(false);
    expect(await db.transaction((tx) => reserveFirstOrderDiscount(tx, {
      buyerId: other, sellerId: seller, checkoutSessionId: randomUUID(), amountCents: 500,
    }))).toBe(false);
  });
  it("rejects own-login and sibling-profile sellers", async () => {
    expect(await isFirstOrderDiscountEligible(other, false, { sellerId: other, cardFingerprint: "test" })).toBe(false);
    expect(await isFirstOrderDiscountEligible(buyer, false, { sellerId: sibling, cardFingerprint: "test" })).toBe(false);
    expect(await db.transaction((tx) => reserveFirstOrderDiscount(tx, {
      buyerId: buyer, sellerId: sibling, cardFingerprint: "test", checkoutSessionId: randomUUID(), amountCents: 500,
    }))).toBe(false);
  });
  it("checks kept orders on every linked profile", async () => {
    expect(await isFirstOrderDiscountEligible(sibling, false, identity)).toBe(false);
  });
  it("checks legacy applied claims on sibling profiles, even before fingerprints were stored", async () => {
    await db.insert(firstOrderDiscounts).values({ buyerId: sibling, status: "applied", amountCents: 500 });
    // Remove the kept order from eligibility so this specifically tests the old
    // claim (nullable person/card columns), not the kept-order guard.
    await db.update(orders).set({ status: "cancelled" }).where(eq(orders.id, orderId));
    expect(await isFirstOrderDiscountEligible(buyer, false, identity)).toBe(false);
    await db.delete(firstOrderDiscounts).where(eq(firstOrderDiscounts.buyerId, sibling));
  });
  it("serializes sibling claims across different cards and rejects a reused card on another person", async () => {
    const reserve = (buyerId: string, fingerprint: string) => db.transaction((tx) => reserveFirstOrderDiscount(tx, {
      buyerId, sellerId: seller, cardFingerprint: fingerprint, checkoutSessionId: randomUUID(), amountCents: 500,
    }));
    const results = await Promise.all([reserve(buyer, identity.cardFingerprint), reserve(sibling, "another-card")]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const [claim] = await db.select().from(firstOrderDiscounts).where(inArray(firstOrderDiscounts.buyerId, [buyer, sibling]));
    expect(claim.personId).toBe(buyer);
    expect(claim.cardFingerprintHash).toHaveLength(64);
    const usedCard = results[0] ? identity.cardFingerprint : "another-card";
    expect(await isFirstOrderDiscountEligible(other, false, { sellerId: seller, cardFingerprint: usedCard })).toBe(false);
    expect(await reserve(other, usedCard)).toBe(false);
    await db.update(firstOrderDiscounts).set({ status: "applied" }).where(eq(firstOrderDiscounts.buyerId, claim.buyerId));
    expect(await isFirstOrderDiscountEligible(other, false, { sellerId: seller, cardFingerprint: usedCard })).toBe(false);
  });
});

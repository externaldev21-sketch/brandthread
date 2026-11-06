import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { db, users, giftCards, giftCardSettings, giftCardTransactions } from "@workspace/db";
import { eq, inArray } from "drizzle-orm";
import { getGiftCardSettings, saveGiftCardSettings, expiryFromMonths } from "../settings";
import { issueSellerCard, presentCard } from "../service";
import { canReceiveReminder, canReceiveInviteReminder } from "../../reminderRecipient";

const owner = `expiry-policy-${randomUUID()}`;
const email = `${owner}@example.test`;
beforeAll(async () => {
  await db.insert(users).values({ clerkId: owner, email, name: "Expiry test", role: "seller", accountType: "seller" });
});
beforeEach(async () => {
  await db.delete(giftCardSettings).where(eq(giftCardSettings.sellerId, owner));
  await db.update(users).set({ deletedAt: null, suspendedAt: null, deletionRequestedAt: null }).where(eq(users.clerkId, owner));
});
afterAll(async () => {
  const cards = await db.select({ id: giftCards.id }).from(giftCards).where(eq(giftCards.sellerId, owner));
  if (cards.length) await db.delete(giftCardTransactions).where(inArray(giftCardTransactions.giftCardId, cards.map(c => c.id)));
  await db.delete(giftCards).where(eq(giftCards.sellerId, owner));
  await db.delete(giftCardSettings).where(eq(giftCardSettings.sellerId, owner));
  await db.delete(users).where(eq(users.clerkId, owner));
});
describe("purchased gift card expiry", () => {
  it("defaults to no expiry", async () => {
    expect((await getGiftCardSettings(owner)).expiryMonths).toBeNull();
  });
  it.each([null, 60, 120])("allows %s months", async months => {
    expect((await saveGiftCardSettings(owner, { expiryMonths: months })).expiryMonths).toBe(months);
  });
  it.each([1, 12, 59, 121, 60.5])("rejects %s months", async months => {
    await expect(saveGiftCardSettings(owner, { expiryMonths: months })).rejects.toMatchObject({ code: "INVALID_EXPIRY" });
  });
  it("neutralizes legacy short settings for future purchases without editing existing cards", async () => {
    await saveGiftCardSettings(owner, { expiryMonths: null });
    await db.update(giftCardSettings).set({ expiryMonths: 12 }).where(eq(giftCardSettings.sellerId, owner));
    const oldExpiry = new Date("2027-01-15T12:00:00Z");
    const issued = await db.transaction(tx => issueSellerCard(tx, { sellerId: owner, ownerId: owner, amountCents: 500, expiresAt: oldExpiry }));
    await db.update(giftCards).set({ source: "purchase" }).where(eq(giftCards.id, issued.card.id));
    expect((await getGiftCardSettings(owner)).expiryMonths).toBeNull();
    await saveGiftCardSettings(owner, { enabled: true });
    const [oldCard] = await db.select().from(giftCards).where(eq(giftCards.id, issued.card.id));
    expect(oldCard.expiresAt).toEqual(oldExpiry);
  });
  it("keeps shorter promotional expiry separate and does not label paid-refund credit promotional", async () => {
    const issued = await db.transaction(tx => issueSellerCard(tx, {
      sellerId: owner, ownerId: owner, amountCents: 500, expiresAt: expiryFromMonths(1),
    }));
    expect(presentCard(issued.card, "owner").promotional).toBe(true);
    expect(presentCard({ ...issued.card, refundId: randomUUID() }, "owner").promotional).toBe(false);
  });
});
describe("reminder recipient eligibility", () => {
  it("allows an active account and prospective invite recipient", async () => {
    expect(await canReceiveReminder(owner)).toBe(true);
    expect(await canReceiveInviteReminder("prospective@example.test")).toBe(true);
    expect(await canReceiveReminder("missing-user")).toBe(false);
  });
  it.each(["deletedAt", "suspendedAt", "deletionRequestedAt"] as const)("skips %s accounts by id and email", async field => {
    await db.update(users).set({ [field]: new Date() }).where(eq(users.clerkId, owner));
    expect(await canReceiveReminder(owner)).toBe(false);
    expect(await canReceiveInviteReminder(email.toUpperCase())).toBe(false);
  });
});

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { cartItems, db, notificationsFeed, products, productVariants, users } from "@workspace/db";
import { runCartReminders } from "../abandonedCartRecovery";

const sent = vi.hoisted(() => ({
  pushes: [] as Array<{ userId: string; category?: string; body: string }>, emails: [] as string[],
  payloads: [] as Array<{ to: string; items: Array<{ productName: string; priceCents: number }> }>,
  onPush: null as null | ((userId: string) => Promise<void>),
}));

vi.mock("../../lib/push", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/push")>();
  return {
    ...actual,
    sendPushToUser: async (userId: string, payload: { body: string }, category?: string) => {
      sent.pushes.push({ userId, category, body: payload.body });
      await sent.onPush?.(userId);
      return true;
    },
  };
});
vi.mock("../../lib/brandthreadEmail", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/brandthreadEmail")>();
  return { ...actual, sendAbandonedCartEmail: async (o: { to: string; items: Array<{ productName: string; priceCents: number }> }) => { sent.emails.push(o.to); sent.payloads.push(o); return true; } };
});

const suffix = crypto.randomBytes(6).toString("hex");
const recent = `cart-recent-${suffix}`;      // 23h old → nothing yet
const stale = `cart-stale-${suffix}`;        // 30h old → push + feed + email
const optedOut = `cart-optout-${suffix}`;    // 30h old, email off
const saved = `cart-saved-${suffix}`;        // saved for later → nothing
const fresh = `cart-fresh-${suffix}`;        // 10 minutes old → nothing
const gone = `cart-gone-${suffix}`;          // 2h old, product deleted → nothing
const soldOut = `cart-sold-${suffix}`;
const mixed = `cart-mixed-${suffix}`;
const missing = `cart-missing-${suffix}`;
const priceRefresh = `cart-price-${suffix}`;
const unavailable = (["deletedAt", "suspendedAt", "deletionRequestedAt"] as const)
  .map(field => ({ field, id: `cart-${field}-${suffix}` }));
const ids = [recent, stale, optedOut, saved, fresh, gone, soldOut, mixed, missing, priceRefresh, ...unavailable.map(u => u.id)];
let goneProductId = "";
let activeProductId = "";
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000);
const line = (name: string) => ({ productName: name, variantTitle: "M / Black", quantity: 1, priceCents: 4200 });

beforeAll(async () => {
  await db.insert(users).values(ids.map((clerkId) => ({
    clerkId, email: `${clerkId}@test.local`, name: clerkId, role: "buyer", accountType: "buyer",
    ageBand: "18_plus",
    notificationPreferences: clerkId === optedOut ? { "email:cart_reminders": false } : undefined,
  })));
  const [goneProduct] = await db.insert(products).values({
    ownerId: `cart-seller-${suffix}`, name: `cart-gone-${suffix}`, status: "active", deletedAt: new Date(),
  }).returning({ id: products.id });
  goneProductId = goneProduct.id;
  const [active] = await db.insert(products).values({
    ownerId: `cart-seller-${suffix}`, name: `cart-active-${suffix}`, status: "active",
  }).returning({ id: products.id });
  activeProductId = active.id;
  const [v1, v2, empty, negative, deleted] = await db.insert(productVariants).values([
    { productId: activeProductId, sku: `cart-v1-${suffix}`, priceCents: 4200, stock: 10 },
    { productId: activeProductId, sku: `cart-v2-${suffix}`, priceCents: 4200, stock: 10 },
    { productId: activeProductId, sku: `cart-empty-${suffix}`, priceCents: 4200, stock: 0 },
    { productId: activeProductId, sku: `cart-negative-${suffix}`, priceCents: 4200, stock: -1 },
    { productId: goneProductId, sku: `cart-deleted-${suffix}`, priceCents: 4200, stock: 10 },
  ]).returning({ id: productVariants.id });
  for (const u of unavailable) {
    await db.update(users).set({ [u.field]: new Date() }).where(eq(users.clerkId, u.id));
  }
  await db.insert(cartItems).values(unavailable.map(u => ({
    userId: u.id, variantId: v1.id, itemData: line("Unavailable account cart"), updatedAt: hoursAgo(30),
  })));
  await db.insert(cartItems).values([
    { userId: gone, variantId: deleted.id, itemData: { ...line("Deleted Tee"), productId: goneProductId }, updatedAt: hoursAgo(30) },
    { userId: recent, variantId: v1.id, itemData: line("Logo Tee"), updatedAt: hoursAgo(23) },
    { userId: recent, variantId: v2.id, itemData: line("Cap"), updatedAt: hoursAgo(23) },
    { userId: stale, variantId: v1.id, itemData: line("Hoodie"), updatedAt: hoursAgo(30) },
    { userId: optedOut, variantId: v1.id, itemData: line("Hoodie"), updatedAt: hoursAgo(30) },
    { userId: saved, variantId: v1.id, itemData: line("Tote"), savedForLater: true, updatedAt: hoursAgo(30) },
    { userId: fresh, variantId: v1.id, itemData: line("Socks"), updatedAt: hoursAgo(0.2) },
    { userId: soldOut, variantId: empty.id, itemData: line("Sold-out Hoodie"), updatedAt: hoursAgo(30) },
    { userId: soldOut, variantId: negative.id, itemData: line("Sold-out Tee"), updatedAt: hoursAgo(30) },
    { userId: mixed, variantId: empty.id, itemData: line("Sold-out Hoodie"), updatedAt: hoursAgo(30) },
    { userId: mixed, variantId: v2.id, itemData: line("Cap"), updatedAt: hoursAgo(30) },
    { userId: missing, variantId: "missing-variant", itemData: line("Missing Tee"), updatedAt: hoursAgo(30) },
  ]);
});

afterAll(async () => {
  await db.delete(notificationsFeed).where(inArray(notificationsFeed.userId, ids));
  await db.delete(cartItems).where(inArray(cartItems.userId, ids));
  await db.delete(users).where(inArray(users.clerkId, ids));
  if (goneProductId) await db.delete(products).where(eq(products.id, goneProductId));
  if (activeProductId) await db.delete(products).where(eq(products.id, activeProductId));
});

describe("runCartReminders", () => {
  it("reminds once at 24h with a push, an Activity row and an email, honouring switches", async () => {
    await runCartReminders();
    await runCartReminders();

    const mine = sent.pushes.filter((p) => ids.includes(p.userId));
    expect(mine.sort((a, b) => a.userId.localeCompare(b.userId))).toEqual([
      { userId: mixed, category: "cart", body: `cart-active-${suffix} is waiting.` },
      { userId: optedOut, category: "cart", body: `cart-active-${suffix} is waiting.` },
      { userId: stale, category: "cart", body: `cart-active-${suffix} is waiting.` },
    ]);
    expect(sent.emails.filter((e) => e.includes(suffix)).sort()).toEqual([`${mixed}@test.local`, `${stale}@test.local`]);

    const feed = await db.select().from(notificationsFeed).where(inArray(notificationsFeed.userId, ids));
    expect(feed).toHaveLength(3);
    const byUser = Object.fromEntries(feed.map((f) => [f.userId, f.type]));
    expect(byUser[stale]).toBe("abandoned_cart");
    expect(byUser[optedOut]).toBe("abandoned_cart");
    expect(byUser[recent]).toBeUndefined();
    expect(byUser[saved]).toBeUndefined();
    expect(byUser[fresh]).toBeUndefined();
    expect(byUser[gone]).toBeUndefined(); // never nudge about a deleted product
    expect(byUser[soldOut]).toBeUndefined();
    expect(byUser[missing]).toBeUndefined();
  });

  it.each(unavailable)("does not consume reminders for $field accounts", async ({ field, id }) => {
    await runCartReminders();
    expect(sent.pushes.some(p => p.userId === id)).toBe(false);
    expect(sent.emails).not.toContain(`${id}@test.local`);
    await db.update(users).set({ [field]: null }).where(eq(users.clerkId, id));
    await runCartReminders();
    expect(sent.pushes.filter(p => p.userId === id)).toHaveLength(1);
    await db.update(users).set({ [field]: new Date() }).where(eq(users.clerkId, id));
  });
  it("reminds the 23h cart once it crosses 24h, then never again in that window", async () => {
    const later = new Date(Date.now() + 2 * 3600_000);
    await runCartReminders(later);
    await runCartReminders(later);
    expect(sent.pushes.filter((p) => p.userId === recent)).toEqual([
      { userId: recent, category: "cart", body: `cart-active-${suffix} and 1 more are waiting.` },
    ]);
  });

  it("does not claim unavailable variants, including missing variants", async () => {
    const rows = await db.select().from(cartItems).where(inArray(cartItems.userId, [soldOut, missing]));
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.notifiedAbandonedAt === null && row.pushRemindedAt === null)).toBe(true);
  });
  it("refreshes catalog names/prices, allowing exactly 10% but skipping larger increases", async () => {
    const rows = await db.select().from(cartItems).where(eq(cartItems.userId, recent));
    await db.insert(cartItems).values(rows.map(row => ({
      userId: priceRefresh, variantId: row.variantId, itemData: line("Old saved name"), updatedAt: hoursAgo(30),
    })));
    sent.onPush = async userId => {
      if (userId !== priceRefresh) return;
      await db.update(products).set({ name: "Current catalogue name" }).where(eq(products.id, activeProductId));
      await db.update(productVariants).set({ priceCents: 4620, size: "L", color: "Silver" }).where(eq(productVariants.id, rows[0].variantId!));
      await db.update(productVariants).set({ priceCents: 4621 }).where(eq(productVariants.id, rows[1].variantId!));
    };
    await runCartReminders();
    sent.onPush = null;
    const email = sent.payloads.find(p => p.to === `${priceRefresh}@test.local`);
    expect(email?.items).toHaveLength(1);
    expect(email?.items[0]).toMatchObject({ productName: "Current catalogue name", priceCents: 4620, variantLabel: "L / Silver" });
    // Restore the shared fixtures before checking durable reminder history.
    await db.update(products).set({ name: `cart-active-${suffix}` }).where(eq(products.id, activeProductId));
    await db.update(productVariants).set({ priceCents: 4200 }).where(eq(productVariants.productId, activeProductId));
  });
  it("retains the seven-day/two-total cap across cart replacement and overlapping runs", async () => {
    const [original] = await db.select().from(cartItems).where(eq(cartItems.userId, stale));
    const baseline = sent.pushes.filter((p) => p.userId === stale).length;
    const first = new Date();
    // Simulate the app's DELETE + INSERT cart sync, not an UPDATE preserving
    // notifiedAbandonedAt. Switching variants of the same product also counts.
    const replace = async (at: Date) => {
      await db.delete(cartItems).where(eq(cartItems.userId, stale));
      await db.insert(cartItems).values({
        userId: stale, variantId: original.variantId, itemData: original.itemData,
        updatedAt: new Date(at.getTime() - 25 * 3600_000),
      });
    };
    const early = new Date(first.getTime() + 2 * 86_400_000);
    await replace(early);
    await runCartReminders(early);
    expect(sent.pushes.filter((p) => p.userId === stale)).toHaveLength(baseline);
    const weekLater = new Date(first.getTime() + 8 * 86_400_000);
    await replace(weekLater);
    await Promise.all([runCartReminders(weekLater), runCartReminders(weekLater)]);
    expect(sent.pushes.filter((p) => p.userId === stale)).toHaveLength(baseline + 1);
    const muchLater = new Date(first.getTime() + 30 * 86_400_000);
    await replace(muchLater);
    await runCartReminders(muchLater);
    expect(sent.pushes.filter((p) => p.userId === stale)).toHaveLength(baseline + 1);
  });
});

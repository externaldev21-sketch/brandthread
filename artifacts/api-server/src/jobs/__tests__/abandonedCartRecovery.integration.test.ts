import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { cartItems, db, notificationsFeed, products, productVariants, users } from "@workspace/db";

const sent = vi.hoisted(() => ({ pushes: [] as Array<{ userId: string; category?: string; body: string }>, emails: [] as string[] }));

vi.mock("../../lib/push", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/push")>();
  return {
    ...actual,
    sendPushToUser: async (userId: string, payload: { body: string }, category?: string) => {
      sent.pushes.push({ userId, category, body: payload.body });
      return true;
    },
  };
});
vi.mock("../../lib/brandthreadEmail", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/brandthreadEmail")>();
  return { ...actual, sendAbandonedCartEmail: async (o: { to: string }) => { sent.emails.push(o.to); return true; } };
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
const ids = [recent, stale, optedOut, saved, fresh, gone, soldOut, mixed, missing];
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
    const { runCartReminders } = await import("../abandonedCartRecovery");
    await runCartReminders();
    await runCartReminders();

    const mine = sent.pushes.filter((p) => ids.includes(p.userId));
    expect(mine.sort((a, b) => a.userId.localeCompare(b.userId))).toEqual([
      { userId: mixed, category: "cart", body: "Cap is waiting." },
      { userId: optedOut, category: "cart", body: "Hoodie is waiting." },
      { userId: stale, category: "cart", body: "Hoodie is waiting." },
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

  it("reminds the 23h cart once it crosses 24h, then never again in that window", async () => {
    const { runCartReminders } = await import("../abandonedCartRecovery");
    const later = new Date(Date.now() + 2 * 3600_000);
    await runCartReminders(later);
    await runCartReminders(later);
    expect(sent.pushes.filter((p) => p.userId === recent)).toEqual([
      { userId: recent, category: "cart", body: "Logo Tee and 1 more are waiting." },
    ]);
  });

  it("does not claim unavailable variants, including missing variants", async () => {
    const rows = await db.select().from(cartItems).where(inArray(cartItems.userId, [soldOut, missing]));
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.notifiedAbandonedAt === null && row.pushRemindedAt === null)).toBe(true);
  });
});

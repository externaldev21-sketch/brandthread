import crypto from "node:crypto";
import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db, users, products, productVariants, waitlistEntries, publicIdentityApprovals, blocks } from "@workspace/db";
import { eq, inArray } from "drizzle-orm";
import { publicProfileProblem } from "../../lib/publicProfilePolicy";
vi.mock("../../middlewares/requireAuth", () => ({
  requireAuth: (req: any, _res: any, next: () => void) => { req.clerkUserId = req.header("x-test-user-id"); next(); },
}));
import waitlist from "../waitlist";
const suffix = crypto.randomBytes(6).toString("hex");
const buyer = `safety-buyer-${suffix}`, seller = `safety-seller-${suffix}`;
const productIds: string[] = [];
let server: ReturnType<ReturnType<typeof express>["listen"]>, base = "";
let productId: string, emptyId: string, availableId: string;
async function call(method: string, path: string, body: unknown) {
  const response = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", "x-test-user-id": buyer }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}
beforeAll(async () => {
  await db.insert(users).values([buyer, seller].map(clerkId => ({ clerkId, email: `${clerkId}@test.local`, name: "Private Name", displayName: "Harbor Person", brandName: "Harbor Studio", ageBand: "18_plus" })));
  const [p] = await db.insert(products).values({ ownerId: seller, name: "Shirt", status: "active" }).returning();
  productId = p.id; productIds.push(p.id);
  const variants = await db.insert(productVariants).values([
    { productId, sku: `safety-${suffix}-M`, priceCents: 3000, size: "M", color: "Black", stock: 0 },
    { productId, sku: `safety-${suffix}-L`, priceCents: 3000, size: "L", color: "Black", stock: 2 },
  ]).returning();
  emptyId = variants[0].id; availableId = variants[1].id;
  const app = express(); app.use(express.json()); app.use(waitlist);
  await new Promise<void>(resolve => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});
afterAll(async () => {
  await db.delete(waitlistEntries).where(inArray(waitlistEntries.productId, productIds));
  await db.delete(productVariants).where(inArray(productVariants.productId, productIds));
  await db.delete(products).where(inArray(products.id, productIds));
  await db.delete(publicIdentityApprovals).where(eq(publicIdentityApprovals.ownerId, buyer));
  await db.delete(blocks).where(eq(blocks.blockerId, seller));
  await db.delete(users).where(inArray(users.clerkId, [buyer, seller]));
  if (server) await new Promise<void>(resolve => server.close(() => resolve()));
});
describe("public profile text safety", () => {
  it("blocks platform impersonation and reserved names in both public-name fields", async () => {
    for (const field of ["displayName", "brandName"]) {
      expect((await publicProfileProblem(buyer, { [field]: "Brandthread Support" }))?.code).toBe("PROFILE_NAME_RESERVED");
      expect((await publicProfileProblem(buyer, { [field]: "secure-login" }))?.code).toBe("PROFILE_NAME_RESERVED");
    }
  });
  it("requires an exact field-specific brand approval, not a username approval", async () => {
    await db.insert(publicIdentityApprovals).values({ ownerId: buyer, surface: "username", identity: "nike archive", approvedBy: "test-admin" });
    expect((await publicProfileProblem(buyer, { displayName: "Nike Archive" }))?.code).toBe("PROFILE_NAME_APPROVAL_REQUIRED");
    await db.insert(publicIdentityApprovals).values({ ownerId: buyer, surface: "displayName", identity: "nike archive", approvedBy: "test-admin" });
    expect(await publicProfileProblem(buyer, { displayName: "Nike Archive" })).toBeNull();
    expect((await publicProfileProblem(buyer, { brandName: "Nike Archive" }))?.code).toBe("PROFILE_NAME_APPROVAL_REQUIRED");
  });
  it("moderates all three public fields and rejects bios over 500 without truncating legacy data", async () => {
    for (const field of ["displayName", "brandName", "bio"]) {
      expect((await publicProfileProblem(buyer, { [field]: "fuck everyone" }))?.code).toBe("PROFILE_CONTENT_NOT_ALLOWED");
    }
    expect((await publicProfileProblem(buyer, { bio: "a".repeat(501) }))?.code).toBe("BIO_TOO_LONG");
    await db.update(users).set({ bio: "b".repeat(600) }).where(eq(users.clerkId, buyer));
    expect(await publicProfileProblem(buyer, { website: "https://example.test" })).toBeNull();
    const [stored] = await db.select({ bio: users.bio }).from(users).where(eq(users.clerkId, buyer));
    expect(stored.bio).toHaveLength(600);
    expect(await publicProfileProblem(buyer, { bio: stored.bio })).toBeNull();
    expect((await publicProfileProblem(buyer, { bio: "b".repeat(601) }))?.code).toBe("BIO_TOO_LONG");
  });
});
describe("restock waitlist visibility and stock", () => {
  it("joins sold-out variants, rejects available variants, and does not allow product-wide alerts while stock remains", async () => {
    expect((await call("POST", "/join", { productId, variantId: availableId })).body.code).toBe("VARIANT_IN_STOCK");
    expect((await call("POST", "/join", { productId })).status).toBe(400);
    expect((await call("POST", "/join", { productId, variantId: emptyId })).status).toBe(200);
  });
  it("removes both the variant entry and a product-level entry on leave", async () => {
    await db.insert(waitlistEntries).values({ productId, sellerId: seller, userId: buyer, productName: "Shirt", variantId: null });
    expect((await call("DELETE", "/leave", { productId, variantId: emptyId })).status).toBe(200);
    expect(await db.select().from(waitlistEntries).where(eq(waitlistEntries.productId, productId))).toHaveLength(0);
  });
  it("refuses draft, deleted, or blocked products", async () => {
    await db.update(products).set({ status: "draft" }).where(eq(products.id, productId));
    expect((await call("POST", "/join", { productId, variantId: emptyId })).status).toBe(404);
    await db.update(products).set({ status: "active", deletedAt: new Date() }).where(eq(products.id, productId));
    expect((await call("POST", "/join", { productId, variantId: emptyId })).status).toBe(404);
    await db.update(products).set({ deletedAt: null }).where(eq(products.id, productId));
    await db.insert(blocks).values({ blockerId: seller, blockedId: buyer });
    expect((await call("POST", "/join", { productId, variantId: emptyId })).status).toBe(404);
  });
});

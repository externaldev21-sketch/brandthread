import { beforeAll, afterAll, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { db, users, storefronts, products } from "@workspace/db";
import { inArray } from "drizzle-orm";
import { sitemapEntries } from "../sitemap";
const tag = randomBytes(4).toString("hex");
const both = `map-both-${tag}`, locked = `map-locked-${tag}`;
const handle = `map_${tag}`;
let publicProduct = "", lockedProduct = "";
beforeAll(async () => {
  await db.insert(users).values([
    { clerkId: both, name: "Both", email: `${both}@example.test`, username: handle, accountType: "both" },
    { clerkId: locked, name: "Locked", email: `${locked}@example.test`, accountType: "seller" },
  ]);
  await db.insert(storefronts).values({
    ownerId: locked, slug: `locked-${tag}`, title: "Locked", storePasswordHash: "hashed-password",
    storeSettings: { passwordProtected: true },
  });
  const rows = await db.insert(products).values([
    { ownerId: both, name: "Public", status: "active" },
    { ownerId: locked, name: "Protected", status: "active" },
  ]).returning({ id: products.id, ownerId: products.ownerId });
  publicProduct = rows.find(r => r.ownerId === both)!.id;
  lockedProduct = rows.find(r => r.ownerId === locked)!.id;
});
afterAll(async () => {
  await db.delete(products).where(inArray(products.ownerId, [both, locked]));
  await db.delete(storefronts).where(inArray(storefronts.ownerId, [both, locked]));
  await db.delete(users).where(inArray(users.clerkId, [both, locked]));
});
it("indexes both-account sellers and their products, but never password-protected products", async () => {
  const paths = (await sitemapEntries()).map(e => e.path);
  expect(paths.some(p => p.includes(handle))).toBe(true);
  expect(paths.some(p => p.includes(publicProduct))).toBe(true);
  expect(paths.some(p => p.includes(lockedProduct))).toBe(false);
});

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { eq, inArray } from "drizzle-orm";
import { db, users, products, reviews, orders } from "@workspace/db";
import { removeReportedContent } from "../reportTargets";
import { sellerRatingSummary, sellerSalesCount } from "../sellerRating";
import { sellerDetailRatings } from "../storeTrust";

const suffix = randomUUID().slice(0, 8);
const seller = `moderation-seller-${suffix}`;
const buyer = `moderation-buyer-${suffix}`;
let productId: string;
let server: Server;
let base: string;

beforeAll(async () => {
  await db.insert(users).values([
    { clerkId: seller, email: `${seller}@test.local`, name: "Private name", username: `review_${suffix}`,
      brandName: "Bad brand", displayName: "Bad name", role: "seller", accountType: "seller" },
    { clerkId: buyer, email: `${buyer}@test.local`, name: "Buyer", role: "buyer", accountType: "buyer" },
  ]);
  const [product] = await db.insert(products).values({ ownerId: seller, name: "Review fixture", status: "active" })
    .returning({ id: products.id });
  productId = product.id;
  const { default: router } = await import("../../routes/reviews");
  const app = express();
  app.use("/reviews", router);
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await db.delete(reviews).where(eq(reviews.sellerId, seller));
  await db.delete(orders).where(eq(orders.ownerId, seller));
  await db.delete(products).where(eq(products.ownerId, seller));
  await db.delete(users).where(inArray(users.clerkId, [seller, buyer]));
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("moderated reputation", () => {
  it("removes photos, preserves a legitimate rating, and explicitly excludes fake ratings everywhere", async () => {
    const rows = await db.insert(reviews).values([
      { buyerId: buyer, sellerId: seller, productId, rating: 5, shipSpeedRating: 5, accuracyRating: 5,
        body: "Spam", photos: ["/objects/review/spam.jpg"] },
      { buyerId: buyer, sellerId: seller, productId, rating: 1, shipSpeedRating: 1, accuracyRating: 1, body: "Real" },
    ]).returning({ id: reviews.id });
    expect(await removeReportedContent("review", rows[0].id, "moderator")).toBe(true);
    const [hidden] = await db.select().from(reviews).where(eq(reviews.id, rows[0].id));
    expect(hidden.body).toBeNull();
    expect(hidden.photos).toEqual([]);
    expect(hidden.ratingRemovedAt).toBeNull();
    expect(await sellerRatingSummary(seller)).toEqual({ avgRating: 3, totalCount: 2 });
    await removeReportedContent("review", rows[0].id, "moderator", true);
    expect(await sellerRatingSummary(seller)).toEqual({ avgRating: 1, totalCount: 1 });
    expect((await sellerDetailRatings(seller)).shipSpeed).toEqual({ avg: 1, count: 1 });
    const response = await fetch(`${base}/reviews/product/${productId}`);
    expect(response.status).toBe(200);
    const result = await response.json() as { avgRating: number; totalCount: number; reviews: Array<{ id: string }> };
    expect(result).toMatchObject({ avgRating: 1, totalCount: 1 });
    expect(result.reviews.map((r: { id: string }) => r.id)).toEqual([rows[1].id]);
  });

  it("clears profile covers, public media, links, song and authored names", async () => {
    await db.update(users).set({
      coverVideoUrl: "/cover.mp4", coverPosterUrl: "/poster.jpg", coverImageUrl: "/cover.gif",
      avatarUrl: "/avatar.jpg", profileImageUrl: "/photo.jpg", avatarVideoUrl: "/avatar.mp4",
      avatarPosterUrl: "/avatar-poster.jpg", bannerUrl: "/banner.jpg", logoUrl: "/logo.png",
      socialLinks: { instagram: "https://instagram.com/test" }, profileSong: { title: "Song" },
    }).where(eq(users.clerkId, seller));
    await removeReportedContent("profile", seller, "moderator");
    const [profile] = await db.select().from(users).where(eq(users.clerkId, seller));
    for (const key of ["coverVideoUrl", "coverPosterUrl", "coverImageUrl", "avatarUrl", "profileImageUrl",
      "avatarVideoUrl", "avatarPosterUrl", "bannerUrl", "logoUrl", "profileSong"] as const) {
      expect(profile[key]).toBeNull();
    }
    expect(profile.coverVideoModerationStatus).toBe("removed");
    expect(profile.socialLinks).toEqual({});
    expect(profile.displayName).toBe(`@review_${suffix}`);
    expect(profile.brandName).toBe(`@review_${suffix}`);
    expect(profile.name).toBe("Private name");
  });

  it("counts paid and partially refunded sales, but excludes fully refunded and cancelled orders", async () => {
    await db.insert(orders).values([
      { paidAt: new Date(), status: "processing", fundsState: "held", refundedCents: 0 },
      { paidAt: new Date(), status: "delivered", fundsState: "held", refundedCents: 200 },
      { paidAt: new Date(), status: "delivered", fundsState: "refunded", refundedCents: 0 },
      { paidAt: new Date(), status: "delivered", fundsState: "held", refundedCents: 1000 },
      { paidAt: new Date(), status: "cancelled", fundsState: "held", refundedCents: 0 },
      { paidAt: null, status: "processing", fundsState: "held", refundedCents: 0 },
    ].map((row) => ({ ...row, ownerId: seller, buyerId: buyer, orderNumber: `BT-${randomUUID()}`,
      totalCents: 1000, subtotalCents: 1000 })));
    expect(await sellerSalesCount(seller)).toBe(2);
  });
});

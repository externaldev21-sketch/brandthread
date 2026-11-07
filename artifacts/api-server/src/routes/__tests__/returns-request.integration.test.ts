/**
 * Item 108 — buyer return requests against real Postgres:
 *   - evidence photos must be the buyer's own uploads (their /objects/returns/<buyer>/ prefix);
 *   - the stored items come from the order's own order_items (never client-sent prices);
 *   - the seller gets a "return requested" row (buyer as actor, opens /return-detail);
 *   - a second active request for the same order is refused;
 *   - both sides can read it back, with names, and outsiders cannot.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const published = vi.hoisted(() => [] as Array<Record<string, unknown>>);
const sentEmails = vi.hoisted(() => [] as Array<Record<string, unknown>>);

vi.mock("../notifications-feed", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../notifications-feed")>()),
  publishNotification: async (input: Record<string, unknown>) => { published.push(input); },
}));
vi.mock("../../lib/brandthreadEmail", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/brandthreadEmail")>()),
  sendReturnStatusEmail: async (input: Record<string, unknown>) => { sentEmails.push(input); return true; },
}));
vi.mock("../../middlewares/requireAuth", () => ({
  requireAuth: (req: any, _res: unknown, next: () => void) => {
    req.clerkUserId = req.headers["x-test-user"];
    next();
  },
}));

import { db, orderItems, orders, returns, users } from "@workspace/db";
import { eq } from "drizzle-orm";
import { assertReturnDeliveryWindow, sellerReturnWindowDays } from "../../lib/returnEligibility";
import returnsRouter, { evidencePrefix } from "../returns";
import { call, seedBuyer, seedSeller, startApp, uid, waitFor } from "../../lib/money/__tests__/moneyHarness";

let app: { base: string; close: () => Promise<void> };
beforeAll(async () => {
  const { default: buyerRouter } = await import("../buyer");
  app = await startApp((server) => {
    server.use("/api/returns", returnsRouter);
    server.use("/api/buyer", buyerRouter);
  });
});
afterAll(async () => { await app?.close(); });
beforeEach(() => { published.length = 0; sentEmails.length = 0; });

async function seedDeliveredOrder(sellerId: string, buyerId: string) {
  const [order] = await db.insert(orders).values({
    ownerId: sellerId,
    buyerId,
    orderNumber: uid("BT-RET"),
    status: "delivered",
    deliveredAt: new Date(),
    deliveryConfirmedBy: "carrier",
    subtotalCents: 14_800,
    shippingCents: 1_200,
    totalCents: 16_000,
  }).returning();
  const [line] = await db.insert(orderItems).values({
    orderId: order.id, productName: "Ember Heavyweight Hoodie", variantLabel: "Charcoal / M", quantity: 1, priceCents: 14_800,
  }).returning();
  return { order, line };
}

describe("POST /api/returns (buyer return request)", () => {
  it("includes the server's seller-specific window on buyer order detail", async () => {
    const seller = await seedSeller("return-window");
    const buyer = await seedBuyer("return-window");
    await db.update(users).set({ returnPolicy: "Returns accepted within 14 days" }).where(eq(users.clerkId, seller));
    const { order } = await seedDeliveredOrder(seller, buyer);
    const detail = await call(app.base, "GET", `/api/buyer/orders/${order.id}`, buyer);
    expect(detail.status).toBe(200);
    expect(detail.body.returnWindow).toMatchObject({ days: 14, eligible: true });
    expect(detail.body.returnWindow.deadline).toBe(new Date(order.deliveredAt!.getTime() + 14 * 86400000).toISOString());
    await db.update(orders).set({ deliveredAt: new Date(Date.now() - 15 * 86400000) }).where(eq(orders.id, order.id));
    expect((await call(app.base, "GET", `/api/buyer/orders/${order.id}`, buyer)).body.returnWindow)
      .toMatchObject({ eligible: false, reason: "RETURN_WINDOW_CLOSED" });
    await db.update(orders).set({ deliveredAt: null, status: "shipped" }).where(eq(orders.id, order.id));
    expect((await call(app.base, "GET", `/api/buyer/orders/${order.id}`, buyer)).body.returnWindow)
      .toMatchObject({ eligible: false, deadline: null, reason: "RETURN_NOT_DELIVERED" });
  });

  it("does not expose an unexpected database error in a return response", async () => {
    const select = vi.spyOn(db, "select").mockImplementationOnce(() => {
      throw new Error("private database / Stripe diagnostic");
    });
    try {
      const result = await call(app.base, "GET", "/api/returns/buyer", "buyer");
      expect(result.status).toBe(500);
      expect(result.body.error).toBe("Something went wrong. Try again.");
      expect(JSON.stringify(result.body)).not.toContain("private database");
    } finally {
      select.mockRestore();
    }
  });

  it("stores the order's real items, keeps only the buyer's uploaded photos, and tells the seller", async () => {
    const seller = await seedSeller("ret-a");
    await db.update(users).set({ brandName: "Public store", name: "Private seller name" }).where(eq(users.clerkId, seller));
    const buyer = await seedBuyer("ret-a");
    const { order, line } = await seedDeliveredOrder(seller, buyer);
    const photo = `${evidencePrefix(buyer)}photo-1`;

    const created = await call(app.base, "POST", "/api/returns", buyer, {
      orderId: order.id,
      reason: "damaged",
      notes: "Seam split on the left sleeve.",
      evidenceUrls: [photo],
      // A client-sent price is ignored: the order's own line is the truth.
      requestedItems: [{ lineItemId: line.id, productName: "Hoodie", unitPriceCents: 1, quantity: 1 }],
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ status: "pending", reason: "damaged", resolutionRequested: "refund" });
    expect(created.body.requestedItems).toEqual([{
      lineItemId: line.id, productName: "Ember Heavyweight Hoodie", variantTitle: "Charcoal / M", quantity: 1, unitPriceCents: 14_800,
    }]);

    const sellerRow = await waitFor(async () => published.find((n) => n.userId === seller));
    expect(sellerRow).toMatchObject({
      category: "returns",
      type: "return_request_received",
      targetType: "return",
      targetId: created.body.id,
      body: `Order #${order.orderNumber}. Approve or decline it.`,
    });
    expect(String(sellerRow.title)).toMatch(/requested a return$/);
    expect(published.find((n) => n.userId === buyer)).toMatchObject({ type: "return_requested", targetType: "return" });

    // Both sides can read it back with names; nobody else can.
    const asSeller = await call(app.base, "GET", `/api/returns/${created.body.id}`, seller);
    expect(asSeller.status).toBe(200);
    expect(asSeller.body).toMatchObject({ orderNumber: order.orderNumber, sellerName: "Public store", status: "pending" });
    const list = await call(app.base, "GET", "/api/returns/buyer", buyer);
    expect(list.body.find((row: any) => row.id === created.body.id)?.sellerName).toBe("Public store");
    await db.update(users).set({ brandName: null, displayName: null }).where(eq(users.clerkId, seller));
    const nameless = await call(app.base, "GET", `/api/returns/${created.body.id}`, buyer);
    expect(nameless.body.sellerName).not.toBe("Private seller name");
    expect(typeof asSeller.body.buyerName).toBe("string");
    expect((await call(app.base, "GET", `/api/returns/${created.body.id}`, buyer)).status).toBe(200);
    const stranger = await seedBuyer("ret-a-stranger");
    expect((await call(app.base, "GET", `/api/returns/${created.body.id}`, stranger)).status).toBe(403);

    const sellerList = await call(app.base, "GET", "/api/returns", seller);
    expect(sellerList.body.map((r: any) => r.id)).toContain(created.body.id);

    // One active request per order.
    const again = await call(app.base, "POST", "/api/returns", buyer, { orderId: order.id, reason: "damaged" });
    expect(again.status).toBe(409);
  });

  it("refuses evidence that is not the buyer's own upload", async () => {
    const seller = await seedSeller("ret-b");
    const buyer = await seedBuyer("ret-b");
    const other = await seedBuyer("ret-b-other");
    const { order } = await seedDeliveredOrder(seller, buyer);
    for (const evidenceUrls of [
      ["file:///var/mobile/photo.jpg"],
      ["blob:http://localhost/abc"],
      [`${evidencePrefix(other)}theirs`],
      ["/objects/uploads/someone-elses-file"],
      Array.from({ length: 6 }, (_, i) => `${evidencePrefix(buyer)}p${i}`),
    ]) {
      const res = await call(app.base, "POST", "/api/returns", buyer, { orderId: order.id, reason: "damaged", evidenceUrls });
      expect(res.status).toBe(400);
    }
    expect(published).toHaveLength(0);
  });

  it("only the buyer of a delivered order can request a return", async () => {
    const seller = await seedSeller("ret-c");
    const buyer = await seedBuyer("ret-c");
    const { order } = await seedDeliveredOrder(seller, buyer);
    expect((await call(app.base, "POST", "/api/returns", seller, { orderId: order.id, reason: "damaged" })).status).toBe(403);
    const [pending] = await db.insert(orders).values({
      ownerId: seller, buyerId: buyer, orderNumber: uid("BT-RET"), status: "pending", subtotalCents: 1_000, totalCents: 1_000,
    }).returning();
    expect((await call(app.base, "POST", "/api/returns", buyer, { orderId: pending.id, reason: "damaged" })).status).toBe(400);
  });

  it.each(["shipped", "fulfilled", "delivered"])("rejects %s orders without a delivery confirmation date", async (status) => {
    const seller = await seedSeller("ret-before");
    const buyer = await seedBuyer("ret-before");
    const { order } = await seedDeliveredOrder(seller, buyer);
    await db.update(orders).set({ status, deliveredAt: null }).where(eq(orders.id, order.id));
    const response = await call(app.base, "POST", "/api/returns", buyer, { orderId: order.id, reason: "damaged" });
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: "RETURN_NOT_DELIVERED" });
  });

  it.each([null, "Returns within 14 days.", "45-day returns"])("enforces the delivery-based window for policy %s", async (policy) => {
    const seller = await seedSeller("ret-window");
    const buyer = await seedBuyer("ret-window");
    await db.update(users).set({ returnPolicy: policy }).where(eq(users.clerkId, seller));
    const { order } = await seedDeliveredOrder(seller, buyer);
    const days = sellerReturnWindowDays(policy);
    await db.update(orders).set({ deliveredAt: new Date(Date.now() - (days + 1) * 86_400_000) }).where(eq(orders.id, order.id));
    const expired = await call(app.base, "POST", "/api/returns", buyer, { orderId: order.id, reason: "damaged" });
    expect(expired.status).toBe(400);
    expect(expired.body).toMatchObject({ code: "RETURN_WINDOW_CLOSED" });
    expect(expired.body.error).toContain(`${days}-day`);
    await db.update(orders).set({
      createdAt: new Date(Date.now() - 100 * 86_400_000),
      deliveredAt: new Date(Date.now() - (days - 1) * 86_400_000),
    }).where(eq(orders.id, order.id));
    expect((await call(app.base, "POST", "/api/returns", buyer, { orderId: order.id, reason: "damaged" })).status).toBe(201);
  });

  it("rejects empty, unknown, duplicate and invalid-quantity selections rather than returning everything", async () => {
    const seller = await seedSeller("ret-invalid");
    const buyer = await seedBuyer("ret-invalid");
    const { order, line } = await seedDeliveredOrder(seller, buyer);
    for (const requestedItems of [
      [], [{ lineItemId: "unknown" }], [{ lineItemId: line.id }, { lineItemId: "unknown" }],
      [{ lineItemId: line.id }, { lineItemId: line.id }],
      [{ lineItemId: line.id, quantity: 0 }], [{ lineItemId: line.id, quantity: -1 }],
      [{ lineItemId: line.id, quantity: 1.5 }], [{ lineItemId: line.id, quantity: 2 }],
    ]) {
      const response = await call(app.base, "POST", "/api/returns", buyer, { orderId: order.id, reason: "damaged", requestedItems });
      expect(response.status, JSON.stringify(requestedItems)).toBe(400);
    }
    expect(await db.select().from(returns).where(eq(returns.orderId, order.id))).toHaveLength(0);
  });

  it("allows later returns of remaining quantities and other lines, but not already returned units", async () => {
    const seller = await seedSeller("ret-remaining");
    const buyer = await seedBuyer("ret-remaining");
    const { order, line } = await seedDeliveredOrder(seller, buyer);
    await db.update(orderItems).set({ quantity: 3 }).where(eq(orderItems.id, line.id));
    const [other] = await db.insert(orderItems).values({
      orderId: order.id, productName: "Cap", quantity: 1, priceCents: 1_000,
    }).returning();
    const first = await call(app.base, "POST", "/api/returns", buyer, {
      orderId: order.id, reason: "damaged", requestedItems: [{ lineItemId: line.id, quantity: 1 }],
    });
    expect(first.status).toBe(201);
    expect(first.body.requestedItems).toMatchObject([{ lineItemId: line.id, quantity: 1, unitPriceCents: 14_800 }]);
    await db.update(returns).set({ status: "refunded" }).where(eq(returns.id, first.body.id));
    const excessive = await call(app.base, "POST", "/api/returns", buyer, {
      orderId: order.id, reason: "damaged", requestedItems: [{ lineItemId: line.id, quantity: 3 }],
    });
    expect(excessive.status).toBe(400);
    const second = await call(app.base, "POST", "/api/returns", buyer, {
      orderId: order.id, reason: "damaged", requestedItems: [{ lineItemId: line.id, quantity: 2 }],
    });
    expect(second.status).toBe(201);
    await db.update(returns).set({ status: "refunded" }).where(eq(returns.id, second.body.id));
    const repeated = await call(app.base, "POST", "/api/returns", buyer, {
      orderId: order.id, reason: "damaged", requestedItems: [{ lineItemId: line.id, quantity: 1 }],
    });
    expect(repeated.status).toBe(400);
    const remaining = await call(app.base, "POST", "/api/returns", buyer, { orderId: order.id, reason: "damaged" });
    expect(remaining.status).toBe(201);
    expect(remaining.body.requestedItems).toMatchObject([{ lineItemId: other.id, quantity: 1 }]);
  });

  it("allows a denied request to be retried and serializes concurrent submissions", async () => {
    const seller = await seedSeller("ret-concurrent");
    const buyer = await seedBuyer("ret-concurrent");
    const { order } = await seedDeliveredOrder(seller, buyer);
    const first = await call(app.base, "POST", "/api/returns", buyer, { orderId: order.id, reason: "damaged" });
    await db.update(returns).set({ status: "denied" }).where(eq(returns.id, first.body.id));
    const responses = await Promise.all(Array.from({ length: 2 }, () =>
      call(app.base, "POST", "/api/returns", buyer, { orderId: order.id, reason: "damaged" })));
    expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
  });

  it("requires a prepaid label and tracking for refund-on-scan approval", async () => {
    const seller = await seedSeller("ret-scan");
    const buyer = await seedBuyer("ret-scan");
    const { order } = await seedDeliveredOrder(seller, buyer);
    const created = await call(app.base, "POST", "/api/returns", buyer, { orderId: order.id, reason: "damaged" });
    const url = `/api/returns/${created.body.id}/status`;
    const approve = () => call(app.base, "PATCH", url, seller, { status: "approved", refundOnScan: true });
    expect((await approve()).body).toMatchObject({ code: "RETURN_LABEL_REQUIRED" });
    await db.update(returns).set({ returnLabelId: crypto.randomUUID(), returnLabelUrl: "https://example.test/label.pdf" })
      .where(eq(returns.id, created.body.id));
    expect((await approve()).status).toBe(400);
    await db.update(returns).set({ returnTrackingNumber: "TRACK123" }).where(eq(returns.id, created.body.id));
    const approved = await approve();
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ status: "approved", refundOnScan: true });
    await waitFor(async () => published.find((notification) => notification.type === "return_approved"));
    expect(published.find((notification) => notification.type === "return_approved")?.body)
      .toBe("Send it back with the prepaid label in the app. You'll be refunded when it reaches the seller.");
    await waitFor(async () => sentEmails.find((email) => email.status === "approved"));
    expect(sentEmails.find((email) => email.status === "approved")).toMatchObject({ prepaidLabel: true });
  });

  it("still publishes buyer notifications without an email address", async () => {
    const seller = await seedSeller("ret-no-email");
    const buyer = await seedBuyer("ret-no-email");
    await db.update(users).set({ email: "" }).where(eq(users.clerkId, buyer));
    const { order } = await seedDeliveredOrder(seller, buyer);
    const created = await call(app.base, "POST", "/api/returns", buyer, { orderId: order.id, reason: "damaged" });
    expect(created.status).toBe(201);
    await waitFor(async () => published.find((notification) => notification.userId === buyer));
    expect(published.find((notification) => notification.userId === buyer)).toMatchObject({ type: "return_requested" });
    const denied = await call(app.base, "PATCH", `/api/returns/${created.body.id}/status`, seller, { status: "denied" });
    expect(denied.status).toBe(200);
    await waitFor(async () => published.find((notification) => notification.userId === buyer && notification.type === "return_denied"));
    expect(sentEmails.filter((email) => email.orderNumber === order.orderNumber)).toHaveLength(0);
    // Do not leave a globally unique empty email behind for other job fixtures.
    await db.update(users).set({ email: `${buyer}@money-tests.invalid` }).where(eq(users.clerkId, buyer));
  });
});

describe("return-window policy", () => {
  it("reads explicit return windows without mistaking shipping days for the window", () => {
    expect(sellerReturnWindowDays("Ships in 5 days. Returns within 14 days.")).toBe(14);
    expect(sellerReturnWindowDays("14-day returns")).toBe(14);
    expect(sellerReturnWindowDays("Return window: 45 days")).toBe(45);
    expect(sellerReturnWindowDays("Ships in 5 days. Contact us about returns.")).toBe(30);
  });
  it("closes at exactly 30 days after delivery and ignores seller-only confirmations", () => {
    const order = { status: "delivered", deliveredAt: new Date("2026-01-01T12:00:00Z"), deliveryConfirmedBy: "buyer" };
    const deadline = order.deliveredAt.getTime() + 30 * 86_400_000;
    expect(() => assertReturnDeliveryWindow(order, 30, deadline - 1)).not.toThrow();
    expect(() => assertReturnDeliveryWindow(order, 30, deadline)).toThrow("closed");
    expect(() => assertReturnDeliveryWindow({ ...order, deliveryConfirmedBy: "seller" }, 30, deadline - 1)).toThrow("confirmed");
  });
});

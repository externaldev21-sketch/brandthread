import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import express from "express";
import crypto from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { db, users, products } from "@workspace/db";
import { eq } from "drizzle-orm";
import { localDateKey } from "../../lib/userTimezone";
import { getSellerVacationStatus } from "../../lib/sellerAvailability";

const state = vi.hoisted(() => ({ id: "" }));
vi.mock("../../middlewares/requireAuth", () => ({
  requireAuth: (req: any, _res: any, next: () => void) => { req.clerkUserId = state.id; next(); },
}));
vi.mock("../../middlewares/requireRole", () => ({
  teamContext: () => (_req: any, _res: any, next: () => void) => next(),
  requireRole: () => (_req: any, _res: any, next: () => void) => next(),
}));
const id = `calendar-${crypto.randomUUID()}`;
let productId = "";
let server: Server;
let base = "";
const put = (path: string, body: unknown) => fetch(`${base}${path}`, {
  method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
beforeAll(async () => {
  state.id = id;
  await db.insert(users).values({ clerkId: id, email: `${id}@test.local`, name: "Calendar seller", role: "seller",
    accountType: "seller", timezone: "America/Los_Angeles" });
  const [product] = await db.insert(products).values({ ownerId: id, name: "Calendar preorder", status: "active", isPreOrder: true }).returning({ id: products.id });
  productId = product.id;
  const app = express();
  app.use(express.json());
  app.use("/vacation", (await import("../vacation")).default);
  app.use("/preorder", (await import("../preorder-terms")).default);
  server = app.listen(0);
  await new Promise<void>(resolve => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>(resolve => server?.close(() => resolve()));
  await db.delete(products).where(eq(products.id, productId));
  await db.delete(users).where(eq(users.clerkId, id));
});
describe("seller-local date endpoints", () => {
  it("stores the local return instant and returns the selected calendar date", async () => {
    const response = await put("/vacation", { vacationMode: true, vacationUntil: "2030-07-10" });
    expect(response.status).toBe(200);
    expect((await response.json() as { vacationUntil: string }).vacationUntil).toBe("2030-07-10");
    const [stored] = await db.select({ until: users.vacationUntil }).from(users).where(eq(users.clerkId, id));
    expect(stored.until?.toISOString()).toBe("2030-07-10T07:00:00.000Z");
    expect((await (await fetch(`${base}/vacation`)).json() as { vacationUntil: string }).vacationUntil).toBe("2030-07-10");
    expect((await getSellerVacationStatus(id, new Date("2030-07-10T06:59:59Z"))).active).toBe(true);
    expect((await getSellerVacationStatus(id, new Date("2030-07-10T07:00:00Z"))).active).toBe(false);
  });
  it("does not silently activate an already-elapsed return date", async () => {
    const today = localDateKey(new Date(), "America/Los_Angeles");
    expect((await put("/vacation", { vacationMode: true, vacationUntil: today })).status).toBe(400);
    expect((await put("/vacation", { vacationMode: true, vacationUntil: "2030-02-30" })).status).toBe(400);
  });
  it("accepts tomorrow's seller-calendar ship date", async () => {
    const tomorrow = new Date(`${localDateKey(new Date(), "America/Los_Angeles")}T00:00:00Z`);
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const result = await put(`/preorder/${productId}`, { shipBy: tomorrow.toISOString().slice(0, 10) });
    expect(result.status).toBe(200);
  });
});

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { db, sellerTaxConfig, users } from "@workspace/db";
import { eq } from "drizzle-orm";

const state = vi.hoisted(() => ({ seller: "", platform: false, calculate: vi.fn() }));
vi.mock("../../middlewares/requireAuth", () => ({
  requireAuth: (req: any, _res: any, next: any) => { req.clerkUserId = state.seller; next(); },
}));
vi.mock("../../lib/stripe", () => ({
  stripe: { tax: { calculations: { create: state.calculate } } },
}));
vi.mock("../../lib/sellerTaxSwitches", async (original) => ({
  ...(await original<typeof import("../../lib/sellerTaxSwitches")>()),
  loadSellerTaxSwitches: async () => state.platform
    ? { automaticTax: true, shippingTax: true, liability: "platform" }
    : { automaticTax: true, shippingTax: false },
}));

let server: Server;
let base: string;
beforeAll(async () => {
  state.seller = `test-tax-preview-${randomUUID()}`;
  await db.insert(users).values({ clerkId: state.seller, email: `${state.seller}@example.test`, name: "Test", accountType: "seller" });
  const { default: router } = await import("../taxes");
  const app = express();
  app.use(express.json());
  app.use("/api/taxes", router);
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await db.delete(sellerTaxConfig).where(eq(sellerTaxConfig.sellerId, state.seller));
  await db.delete(users).where(eq(users.clerkId, state.seller));
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
});
async function preview() {
  const response = await fetch(`${base}/api/taxes/calculate`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ lineItems: [{ amountCents: 6000, productId: "p" }], shippingCents: 800,
      shippingAddress: { street: "1 Main St", city: "Austin", state: "TX", zip: "78701", country: "US" } }),
  });
  expect(response.status).toBe(200);
  return response.json();
}
describe("tax preview uses checkout responsibility", () => {
  it("calculates on the platform even without a seller Stripe account", async () => {
    state.platform = true;
    state.calculate.mockResolvedValue({ tax_amount_exclusive: 561, tax_breakdown: [] });
    expect(await preview()).toMatchObject({ taxAmountCents: 561 });
    expect(state.calculate).toHaveBeenLastCalledWith(expect.objectContaining({ shipping_cost: { amount: 800 } }), {});
  });
  it("preserves seller liability and shipping opt-out when marketplace collection is off", async () => {
    state.platform = false;
    await db.update(users).set({ stripeAccountId: "acct_test_seller" }).where(eq(users.clerkId, state.seller));
    state.calculate.mockClear();
    await preview();
    expect(state.calculate).toHaveBeenCalledWith(expect.not.objectContaining({ shipping_cost: expect.anything() }),
      { stripeAccount: "acct_test_seller" });
  });
});

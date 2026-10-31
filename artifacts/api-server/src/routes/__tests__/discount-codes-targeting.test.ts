import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

const state = vi.hoisted(() => ({
  current: undefined as Record<string, unknown> | undefined,
  writes: [] as Record<string, unknown>[],
}));
vi.mock("../../middlewares/requireAuth", () => ({
  requireAuth: (req: any, _res: unknown, next: () => void) => {
    req.clerkUserId = "seller";
    req.log = { error: vi.fn() };
    next();
  },
}));
vi.mock("../../middlewares/requireRole", () => ({
  requirePermission: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../lib/discounts", () => ({
  validateDiscountCode: vi.fn(), DiscountValidationError: class extends Error {},
}));
vi.mock("../../ws/liveHub", () => ({ broadcastToRoom: vi.fn() }));
vi.mock("drizzle-orm", () => ({
  eq: (column: string, value: unknown) => ({ column, value }),
  inArray: (column: string, value: unknown) => ({ column, value }),
  and: (...conditions: unknown[]) => conditions,
  desc: vi.fn(),
}));
vi.mock("@workspace/db", () => {
  const codes = { id: "id", sellerId: "sellerId", appliesTo: "appliesTo", productIds: "productIds", collectionIds: "collectionIds" };
  const products = { id: "id", ownerId: "ownerId" };
  const collections = { id: "id", ownerId: "ownerId" };
  const productRows = [{ id: "p1", ownerId: "seller" }, { id: "p2", ownerId: "seller" }, { id: "foreign-p", ownerId: "other" }];
  const collectionRows = [{ id: "c1", ownerId: "seller" }, { id: "c2", ownerId: "seller" }, { id: "foreign-c", ownerId: "other" }];
  const write = (values: Record<string, unknown>) => {
    state.writes.push(values);
    return [{ id: "d1", active: true, ...state.current, ...values }];
  };
  return {
    discountCodes: codes, products, shopifyImportCollections: collections,
    discountCodeUses: {}, liveStreams: {}, users: {},
    db: {
      transaction: async (callback: (tx: unknown) => unknown) => {
        const { db } = await import("@workspace/db");
        return callback(db);
      },
      select: () => ({
        from: (table: unknown) => ({
          where: (conditions: Array<{ column: string; value: unknown }>) => {
            const rows = table === products ? productRows : table === collections ? collectionRows : state.current ? [state.current] : [];
            const found = rows.filter(row => conditions.every(({ column, value }) =>
              Array.isArray(value) ? value.includes(row[column as keyof typeof row]) : row[column as keyof typeof row] === value));
            return Object.assign(Promise.resolve(found), {
              limit: () => Object.assign(Promise.resolve(found.slice(0, 1)), {
                for: async () => found.slice(0, 1),
              }),
            });
          },
        }),
      }),
      insert: () => ({ values: (values: Record<string, unknown>) => ({ returning: async () => write(values) }) }),
      update: () => ({ set: (values: Record<string, unknown>) => ({
        where: () => ({ returning: async () => write(values) }),
      }) }),
    },
  };
});

let server: Server;
let base: string;
beforeAll(async () => {
  const { default: router } = await import("../discount-codes");
  const app = express();
  app.use(express.json());
  app.use("/api/discount-codes", router);
  await new Promise<void>(resolve => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/discount-codes`;
});
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));
beforeEach(() => {
  state.current = { id: "d1", sellerId: "seller", appliesTo: "entire_store", productIds: [], collectionIds: [] };
  state.writes = [];
});
async function send(method: string, body: unknown) {
  const response = await fetch(`${base}${method === "PATCH" ? "/d1" : "/"}`, {
    method, headers: { "content-type": "application/json" },
    body: JSON.stringify(method === "POST" ? { code: "SAVE", type: "percentage", value: 10, ...body as object } : body),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

describe.each(["POST", "PATCH"])("%s discount targeting", method => {
  it.each([
    { appliesTo: "specific_products" },
    { appliesTo: "specific_products", productIds: [] },
    { appliesTo: "specific_products", productIds: null },
    { appliesTo: "collections" },
    { appliesTo: "collections", collectionIds: [] },
    { appliesTo: "collections", collectionIds: null },
    { productIds: ["foreign-p"] },
    { productIds: ["p1", "foreign-p"] },
    { productIds: ["missing"] },
    { collectionIds: ["foreign-c"] },
    { appliesTo: "collections", collectionIds: ["c1", "foreign-c"] },
    { appliesTo: "collections", collectionIds: ["missing"] },
  ])("rejects invalid targeting without saving: %j", async body => {
    // Create's collision lookup must not find the existing edit fixture.
    if (method === "POST") state.current = undefined;
    const result = await send(method, body);
    expect(result.status).toBe(400);
    expect(result.body.error).toMatch(/Select at least one|don't belong to this store/);
    expect(state.writes).toHaveLength(0);
  });
  it.each([
    { appliesTo: "specific_products", productIds: ["p1", "p2"] },
    { appliesTo: "collections", collectionIds: ["c1", "c2"] },
    { appliesTo: "specific_products", productIds: ["p1", "p1"] },
    { appliesTo: "collections", collectionIds: ["c1", "c1"] },
    { appliesTo: "entire_store", productIds: [], collectionIds: [] },
  ])("saves valid seller-owned targeting: %j", async body => {
    if (method === "POST") state.current = undefined;
    const result = await send(method, body);
    expect(result.status).toBe(method === "POST" ? 201 : 200);
    expect(state.writes).toHaveLength(1);
    expect(result.body).toMatchObject(body);
  });
});

describe("PATCH effective targeting", () => {
  it.each([
    { appliesTo: "specific_products", productIds: ["p1"], collectionIds: [], edit: { productIds: [] } },
    { appliesTo: "specific_products", productIds: ["p1"], collectionIds: [], edit: { productIds: null } },
    { appliesTo: "collections", productIds: [], collectionIds: ["c1"], edit: { collectionIds: [] } },
    { appliesTo: "collections", productIds: [], collectionIds: ["c1"], edit: { collectionIds: null } },
  ])("rejects clearing the current scope's list: %j", async ({ edit, ...current }) => {
    Object.assign(state.current!, current);
    expect((await send("PATCH", edit)).status).toBe(400);
    expect(state.writes).toHaveLength(0);
  });
  it("uses stored lists when only scope changes", async () => {
    state.current!.productIds = ["p1"];
    expect((await send("PATCH", { appliesTo: "specific_products" })).status).toBe(200);
    state.current!.collectionIds = ["c1"];
    expect((await send("PATCH", { appliesTo: "collections" })).status).toBe(200);
  });
  it("allows replacing a list without repeating the current scope", async () => {
    Object.assign(state.current!, { appliesTo: "specific_products", productIds: ["p1"] });
    expect((await send("PATCH", { productIds: ["p2"] })).status).toBe(200);
    Object.assign(state.current!, { appliesTo: "collections", collectionIds: ["c1"] });
    expect((await send("PATCH", { collectionIds: ["c2"] })).status).toBe(200);
  });
  it("allows switching to entire store and clearing both lists", async () => {
    Object.assign(state.current!, { appliesTo: "specific_products", productIds: ["p1"] });
    expect((await send("PATCH", { appliesTo: "entire_store", productIds: [], collectionIds: [] })).status).toBe(200);
  });
  it.each([undefined, { id: "d1", sellerId: "other" }])("returns 404 for absent or foreign discount codes", async current => {
    state.current = current;
    expect((await send("PATCH", { productIds: ["p1"] })).status).toBe(404);
    expect(state.writes).toHaveLength(0);
  });
  it("keeps unrelated pause edits usable on a legacy empty scope", async () => {
    state.current!.appliesTo = "specific_products";
    expect((await send("PATCH", { active: false })).status).toBe(200);
  });
});

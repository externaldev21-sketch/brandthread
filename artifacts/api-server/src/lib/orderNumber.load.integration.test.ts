/**
 * Real PostgreSQL benchmark. Never uses the app database: Vitest's bootstrap
 * supplies an isolated database. Run with ORDER_NUMBER_BENCHMARK_MODE=before
 * to reproduce the former allocator; default exercises the production fix.
 * 25ms is explicitly simulated save-step work, NOT measured provider latency.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { eq, sql } from "drizzle-orm";
import { db, drops, orders, orderItems, pool } from "@workspace/db";

vi.mock("./stripe", async (original) => {
  const actual = await original<typeof import("./stripe")>();
  const { fake } = await import("./money/__tests__/fakeStripe");
  return { ...actual, stripe: fake.stripe, requireStripe: () => fake.stripe };
});
vi.mock("./push", async (original) => ({
  ...await original<typeof import("./push")>(), sendPushToUser: async () => {},
}));
vi.mock("../middlewares/requireAuth", () => ({
  requireAuth: (req: any, _res: unknown, next: () => void) => {
    req.clerkUserId = req.headers["x-test-user"]; next();
  },
}));
vi.mock("../middlewares/requireRole", async (original) => ({
  ...await original<Record<string, unknown>>(),
  teamContext: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  requireRole: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  requirePermission: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("./orderNumber", async (original) => {
  const actual = await original<typeof import("./orderNumber")>();
  if (process.env.ORDER_NUMBER_BENCHMARK_MODE !== "before") return actual;
  const { sql } = await import("drizzle-orm");
  return {
    ...actual,
    // Reproduce the removed allocator in the real caller transactions for
    // repeatable baseline measurement; never enabled in application code.
    withOrderNumber: async (tx: Tx, insert: (sp: Tx, number: string) => Promise<unknown>) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"order_number:global"}))`);
      const number = await actual.generateOrderNumber(async (candidate) => {
        const r = await tx.execute(sql`SELECT 1 FROM orders WHERE order_number = ${candidate} LIMIT 1`);
        return r.rows.length > 0;
      });
      return insert(tx, number);
    },
  };
});

import { generateOrderNumber } from "./orderNumber";
import * as numberApi from "./orderNumber";
import ordersRouter from "../routes/orders";
import { call, pay, seedBuyer, seedDrop, seedProduct, seedSeller, startApp } from "./money/__tests__/moneyHarness";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Trace = { requested?: number; acquired?: number };
const traceContext = new AsyncLocalStorage<Trace>();
const dialect = new PgDialect();
const mode = process.env.ORDER_NUMBER_BENCHMARK_MODE === "before" ? "before" : "after";
let app: Awaited<ReturnType<typeof startApp>>;
let seller: string;
let buyer: string;
let scenario = "";
const samples: Record<string, { waitMs: number; tailMs: number }[]> = {};

function percentile(values: number[], p: number) {
  return Number([...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1]!.toFixed(2));
}

beforeAll(async () => {
  process.env.PAYOUT_MODE = "hold";
  seller = await seedSeller("order-number-load");
  buyer = await seedBuyer("order-number-load");
  app = await startApp((server) => {
    server.use("/api/orders", ordersRouter);
  });
  const transact = db.transaction.bind(db);
  vi.spyOn(db, "transaction").mockImplementation(async (callback, config) => {
    const trace: Trace = {};
    return traceContext.run(trace, async () => {
      const result = await transact(async (tx) => callback(new Proxy(tx, {
        get(target, property) {
          if (property === "execute") return async (query: Parameters<Tx["execute"]>[0]) => {
            const text = dialect.sqlToQuery(query as ReturnType<typeof sql>).sql;
            const globalLock = text.includes("pg_advisory_xact_lock")
              && dialect.sqlToQuery(query as ReturnType<typeof sql>).params.includes("order_number:global");
            if (globalLock) trace.requested = performance.now();
            const answer = await target.execute(query);
            if (globalLock) trace.acquired = performance.now();
            return answer;
          };
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      })), config);
      if (trace.acquired !== undefined) {
        (samples[scenario] ??= []).push({
          waitMs: trace.acquired - trace.requested!, tailMs: performance.now() - trace.acquired,
        });
      }
      return result;
    });
  });
});
afterAll(async () => { vi.restoreAllMocks(); await app?.close(); });

describe("order-number concurrency and measured transaction tails", () => {
  it("measures both actual order-creating callers, including commit", async () => {
    const drop = await seedDrop(seller);
    const product = await seedProduct(seller, { priceCents: 1000, dropId: drop.id, stock: 100 });
    scenario = "manual";
    for (let i = 0; i < 10; i++) {
      const response = await call(app.base, "POST", "/api/orders", seller, {
        dropId: drop.id, items: [{
          variantId: product.variantId, productName: product.productName, quantity: 1,
        }],
      });
      expect(response, JSON.stringify(response)).toMatchObject({ status: 201 });
    }
    scenario = "paid-webhook";
    for (let i = 0; i < 10; i++) {
      expect((await pay({
        sellerId: seller, buyerId: buyer, dropId: drop.id, chargeModel: "held",
        items: [{ variantId: product.variantId, productName: product.productName, priceCents: product.priceCents, quantity: 1 }],
      })).order.id).toBeTruthy();
    }
    for (const name of ["manual", "paid-webhook"]) {
      const rows = samples[name] ?? [];
      if (mode === "before") expect(rows).toHaveLength(10);
      else expect(rows).toHaveLength(0);
      process.stdout.write("ORDER_NUMBER_CALLER " + JSON.stringify({
        mode, caller: name, samples: rows.length, globalLock: rows.length > 0,
        ...(rows.length ? {
          lockWaitP50Ms: percentile(rows.map((r) => r.waitMs), .5),
          lockWaitP95Ms: percentile(rows.map((r) => r.waitMs), .95),
          lockHeldP50Ms: percentile(rows.map((r) => r.tailMs), .5),
          lockHeldP95Ms: percentile(rows.map((r) => r.tailMs), .95),
        } : {}),
      }) + "\n");
    }
  }, 60_000);

  for (const saveStepMs of [0, 25]) {
    it(`creates 200 orders concurrently on one drop (${saveStepMs}ms simulated save work)`, async () => {
      const drop = await seedDrop(seller);
      scenario = `burst-${saveStepMs}`;
      const durations: number[] = [];
      const start = performance.now();
      const created = await Promise.all(Array.from({ length: 200 }, async () => {
        const submitted = performance.now();
        const order = await db.transaction(async (tx) => {
          const values = { ownerId: seller, dropId: drop.id, status: "pending", totalCents: 1000, subtotalCents: 1000 };
          let order: typeof orders.$inferSelect;
          if (mode === "before") {
            // Exact former algorithm, retained only here to make the
            // before/after load comparison independently reproducible.
            await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"order_number:global"}))`);
            const number = await generateOrderNumber(async (candidate) => {
              const r = await tx.execute(sql`SELECT 1 FROM orders WHERE order_number = ${candidate} LIMIT 1`);
              return r.rows.length > 0;
            });
            [order] = await tx.insert(orders).values({ ...values, orderNumber: number }).returning();
          } else {
            [order] = await numberApi.withOrderNumber(tx, (sp, orderNumber) =>
              sp.insert(orders).values({ ...values, orderNumber }).returning());
          }
          if (saveStepMs) await tx.execute(sql`SELECT pg_sleep(${saveStepMs / 1000})`);
          await tx.insert(orderItems).values({
            orderId: order.id, productName: "Load-test item", quantity: 1, priceCents: 1000,
          });
          await tx.update(drops).set({
            orderCount: sql`${drops.orderCount} + 1`,
            totalCollectedCents: sql`${drops.totalCollectedCents} + 1000`,
          }).where(eq(drops.id, drop.id));
          return order;
        });
        durations.push(performance.now() - submitted);
        return order;
      }));
      const elapsedMs = performance.now() - start;
      expect(new Set(created.map((r) => r.orderNumber)).size).toBe(200);
      expect(created.every((r) => /^BT-[1-9]\d{3,8}$/.test(r.orderNumber))).toBe(true);
      const [fresh] = await db.select().from(drops).where(eq(drops.id, drop.id));
      expect(fresh.orderCount).toBe(200);
      const rows = samples[scenario] ?? [];
      process.stdout.write("ORDER_NUMBER_LOAD " + JSON.stringify({
        mode, count: created.length, saveStepMs, poolMax: pool.options.max,
        elapsedMs: Number(elapsedMs.toFixed(2)),
        ordersPerSecond: Number((200_000 / elapsedMs).toFixed(2)),
        latencyP50Ms: percentile(durations, .5), latencyP95Ms: percentile(durations, .95),
        ...(rows.length ? {
          lockHeldP50Ms: percentile(rows.map((r) => r.tailMs), .5),
          lockHeldP95Ms: percentile(rows.map((r) => r.tailMs), .95),
          lockWaitP95Ms: percentile(rows.map((r) => r.waitMs), .95),
        } : {}),
      }) + "\n");
    }, 60_000);
  }
});

describe.skipIf(mode === "before")("database-enforced order-number retries", () => {
  async function occupy(number: string) {
    const [existing] = await db.select().from(orders).where(eq(orders.orderNumber, number));
    if (existing) return existing;
    const [order] = await db.insert(orders).values({
      ownerId: seller, orderNumber: number, totalCents: 1, subtotalCents: 1,
    }).returning();
    return order;
  }
  async function available(digits: number) {
    const min = 10 ** (digits - 1);
    for (let n = min + 1; n < min + 1000; n++) {
      const [existing] = await db.select({ id: orders.id }).from(orders).where(eq(orders.orderNumber, `BT-${n}`));
      if (!existing) return n;
    }
    throw new Error("Test candidate range unexpectedly occupied");
  }
  const values = () => ({ ownerId: seller, totalCents: 1, subtotalCents: 1 });

  it("rolls back the failed attempt without losing surrounding transaction work", async () => {
    const taken = await occupy("BT-1000");
    const free = await available(4);
    let attempts = 0;
    let draws = 0;
    const label = `collision-savepoint-${taken.id}`;
    await db.transaction(async (tx) => {
      await tx.update(orders).set({ notes: "before collision" }).where(eq(orders.id, taken.id));
      const [created] = await numberApi.withOrderNumber(tx, async (sp, orderNumber) => {
        attempts++;
        await sp.insert(orderItems).values({
          orderId: taken.id, productName: label, quantity: 1, priceCents: 1,
        });
        return sp.insert(orders).values({ ...values(), orderNumber }).returning();
      }, () => draws++ === 0 ? 0 : (free - 1000 + .25) / 9000);
      expect(created.orderNumber).toBe(`BT-${free}`);
      await tx.update(orders).set({ notes: "after collision" }).where(eq(orders.id, taken.id));
    });
    expect(attempts).toBe(2);
    expect(await db.select().from(orderItems).where(eq(orderItems.productName, label))).toHaveLength(1);
    const [retained] = await db.select().from(orders).where(eq(orders.id, taken.id));
    expect(retained.notes).toBe("after collision");
  });

  it("grows a digit after four actual unique violations", async () => {
    await occupy("BT-1000");
    const free = await available(5);
    let draws = 0;
    const [created] = await db.transaction((tx) => numberApi.withOrderNumber(tx, (sp, orderNumber) =>
      sp.insert(orders).values({ ...values(), orderNumber }).returning(),
    () => draws++ < 4 ? 0 : (free - 10000 + .25) / 90000));
    expect(draws).toBe(5);
    expect(created.orderNumber).toBe(`BT-${free}`);
  });

  it("retries concurrent collisions across sellers without a platform-wide lock", async () => {
    const otherSeller = await seedSeller("order-number-other");
    const created = await Promise.all(Array.from({ length: 50 }, (_, i) => {
      let draws = 0;
      return db.transaction((tx) => numberApi.withOrderNumber(tx, (sp, orderNumber) =>
        sp.insert(orders).values({ ...values(), ownerId: i % 2 ? seller : otherSeller, orderNumber }).returning(),
      () => draws++ === 0 ? 0 : Math.random()));
    }));
    expect(new Set(created.flat().map((order) => order.orderNumber)).size).toBe(50);
  });

  it("does not retry a different unique constraint and leaves the outer transaction usable", async () => {
    const taken = await occupy("BT-1000");
    const free = await available(4);
    let attempts = 0;
    await db.transaction(async (tx) => {
      await expect(numberApi.withOrderNumber(tx, (sp, orderNumber) => {
        attempts++;
        return sp.insert(orders).values({ ...values(), id: taken.id, orderNumber }).returning();
      }, () => (free - 1000 + .25) / 9000)).rejects.toMatchObject({
        cause: { code: "23505", constraint: "orders_pkey" },
      });
      expect((await tx.execute(sql`SELECT 42 AS answer`)).rows[0]).toMatchObject({ answer: 42 });
    });
    expect(attempts).toBe(1);
  });

  it("bounds retries at 24 and restores the outer transaction on exhaustion", async () => {
    for (let digits = 4; digits <= 9; digits++) await occupy(`BT-${10 ** (digits - 1)}`);
    let attempts = 0;
    await db.transaction(async (tx) => {
      await expect(numberApi.withOrderNumber(tx, (sp, orderNumber) => {
        attempts++;
        return sp.insert(orders).values({ ...values(), orderNumber }).returning();
      }, () => 0)).rejects.toThrow("Could not find a free order number");
      expect((await tx.execute(sql`SELECT 42 AS answer`)).rows[0]).toMatchObject({ answer: 42 });
    });
    expect(attempts).toBe(24);
  });
});

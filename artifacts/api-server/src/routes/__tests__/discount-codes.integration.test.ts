import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import crypto from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { eq, inArray, like } from "drizzle-orm";
import {
  db, pool, discountCodes, discountCodeUses, products, shopifyImportCollections, shopifyImportJobs, users,
} from "@workspace/db";
import { recordDiscountCodeUse, validateDiscountCode, DiscountValidationError } from "../../lib/discounts";

vi.mock("../../middlewares/requireAuth", () => ({
  requireAuth: (req: any, _res: any, next: () => void) => {
    req.clerkUserId = req.header("x-test-user-id");
    next();
  },
}));
vi.mock("../../middlewares/requireRole", () => ({
  requirePermission: () => (_req: any, _res: any, next: () => void) => next(),
}));

const sfx = crypto.randomBytes(5).toString("hex");
const id = (name: string) => `dcx-${sfx}-${name}`;
const SELLER = id("seller");
const OTHER_SELLER = id("other");
const BUYER = id("buyer");
const BUYER2 = id("buyer2");
const PRODUCT_IDS = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
const COLLECTION_IDS = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
const IMPORT_JOB_IDS = [crypto.randomUUID(), crypto.randomUUID()];

const targetingCases = [
  { scope: "specific_products", field: "productIds", ids: PRODUCT_IDS, label: "product" },
  { scope: "collections", field: "collectionIds", ids: COLLECTION_IDS, label: "collection" },
] as const;

let server: Server;
let base = "";
const PRODUCT = PRODUCT_IDS[0]!;
const COLLECTION = COLLECTION_IDS[0]!;

async function call(method: string, path: string, as: string, body?: unknown) {
  const r = await fetch(`${base}/api/discount-codes${path}`, {
    method,
    headers: { "Content-Type": "application/json", "x-test-user-id": as },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() as any };
}

const validate = (code: string, as: string, subtotalCents = 5000) =>
  call("GET", `/validate?code=${encodeURIComponent(code)}&sellerId=${encodeURIComponent(SELLER)}&subtotalCents=${subtotalCents}`, as);

async function redeem(codeId: string, customerKey: string) {
  await recordDiscountCodeUse(db, {
    discountCodeId: codeId, sellerId: SELLER, customerKey, orderId: crypto.randomUUID(), appliedAmountCents: 500,
  });
}

const iso = (msFromNow: number) => new Date(Date.now() + msFromNow).toISOString();
const HOUR = 3_600_000;

beforeAll(async () => {
  await db.insert(users).values([SELLER, OTHER_SELLER, BUYER, BUYER2].map((clerkId) => ({
    clerkId, email: `${clerkId}@test.local`, name: clerkId === BUYER ? "Ada Buyer" : clerkId,
    displayName: clerkId === BUYER ? "Ada Buyer" : clerkId,
    role: "buyer", accountType: clerkId === SELLER || clerkId === OTHER_SELLER ? "seller" : "buyer",
  })));
  await db.insert(products).values(PRODUCT_IDS.map((productId, index) => ({
    id: productId, ownerId: index === 2 ? OTHER_SELLER : SELLER, name: id(`product-${index}`),
  })));
  await db.insert(shopifyImportJobs).values([SELLER, OTHER_SELLER].map((ownerId, index) => ({
    id: IMPORT_JOB_IDS[index]!, ownerId, sourceUrl: "https://discount-fixture.myshopify.com",
  })));
  await db.insert(shopifyImportCollections).values(COLLECTION_IDS.map((collectionId, index) => ({
    id: collectionId, ownerId: index === 2 ? OTHER_SELLER : SELLER,
    importJobId: IMPORT_JOB_IDS[index === 2 ? 1 : 0]!,
    sourceUrl: "https://discount-fixture.myshopify.com",
    sourceCollectionId: id(`collection-${index}`), title: id(`Collection ${index}`),
  })));
  const { default: router } = await import("../discount-codes");
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => { req.log = { error: () => {}, info: () => {}, warn: () => {} }; next(); });
  app.use("/api/discount-codes", router);
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  if (server) await new Promise<void>((r) => server.close(() => r()));
  await db.delete(discountCodeUses).where(like(discountCodeUses.sellerId, `dcx-${sfx}-%`));
  await db.delete(discountCodes).where(like(discountCodes.sellerId, `dcx-${sfx}-%`));
  await db.delete(shopifyImportCollections).where(inArray(shopifyImportCollections.id, COLLECTION_IDS));
  await db.delete(shopifyImportJobs).where(inArray(shopifyImportJobs.id, IMPORT_JOB_IDS));
  await db.delete(products).where(inArray(products.id, PRODUCT_IDS));
  await db.delete(users).where(inArray(users.clerkId, [SELLER, OTHER_SELLER, BUYER, BUYER2]));
});

async function storedCode(codeId: string) {
  const [row] = await db.select().from(discountCodes).where(eq(discountCodes.id, codeId));
  expect(row).toBeDefined();
  return row!;
}

const sellerCodes = () => db.select().from(discountCodes)
  .where(eq(discountCodes.sellerId, SELLER)).orderBy(discountCodes.id);

it("validates code characters on create and edit and preserves used codes", async () => {
  const created = await call("POST", "/", SELLER, { code: "  valid-code_1 ", type: "fixed", value: 5 });
  expect(created.status).toBe(201);
  expect(created.body.code).toBe("VALID-CODE_1");
  for (const code of ["X", "A".repeat(33), "TWO WORDS", "SAVE🎉", "SAVE!"]) {
    const create = await call("POST", "/", SELLER, { code, type: "fixed", value: 5 });
    const edit = await call("PATCH", `/${created.body.id}`, SELLER, { code });
    expect(create.status).toBe(400);
    expect(edit.status).toBe(400);
    expect(create.body.error).toBe("Use 3–32 letters, numbers, dashes or underscores.");
    expect(edit.body.error).toBe(create.body.error);
  }
  const edited = await call("PATCH", `/${created.body.id}`, SELLER, { code: "new-code_2" });
  expect(edited.body.code).toBe("NEW-CODE_2");
  await redeem(created.body.id, BUYER);
  const refused = await call("DELETE", `/${created.body.id}`, SELLER);
  expect(refused.status).toBe(400);
  expect(refused.body.error).toBe("This code has been used, so it can't be deleted. Pause it instead.");
  expect((await db.select().from(discountCodeUses).where(eq(discountCodeUses.discountCodeId, created.body.id)))).toHaveLength(1);
  const unused = await call("POST", "/", SELLER, { code: "UNUSED-DELETE", type: "fixed", value: 5 });
  expect((await call("DELETE", `/${unused.body.id}`, SELLER)).status).toBe(200);
});

async function createTargetingCode(targeting: Record<string, unknown>) {
  const result = await call("POST", "/", SELLER, {
    code: crypto.randomUUID().slice(0, 32), type: "percentage", value: 10, ...targeting,
  });
  expect(result.status).toBe(201);
  return result.body.id as string;
}

it("edits legacy codes without revalidating an unchanged code", async () => {
  const codeId = await createTargetingCode({});
  const legacy = "OLD CODE 🎉";
  await db.update(discountCodes).set({ code: legacy }).where(eq(discountCodes.id, codeId));
  for (const body of [{ minOrderCents: 1234 }, { code: legacy, active: false }]) {
    const edited = await call("PATCH", `/${codeId}`, SELLER, body);
    expect(edited.status).toBe(200);
    expect(edited.body.code).toBe(legacy);
  }
  expect((await storedCode(codeId)).minOrderCents).toBe(1234);
  const invalid = await call("PATCH", `/${codeId}`, SELLER, { code: "ANOTHER INVALID!" });
  expect(invalid.status).toBe(400);
  expect(invalid.body.error).toBe("Use 3–32 letters, numbers, dashes or underscores.");
  expect((await storedCode(codeId)).code).toBe(legacy);
  const changed = await call("PATCH", `/${codeId}`, SELLER, { code: " valid-new_1 " });
  expect(changed.status).toBe(200);
  expect(changed.body.code).toBe("VALID-NEW_1");
});

it("auto-generated codes satisfy the same code format", async () => {
  const generated = await call("POST", "/", SELLER, { type: "percentage", value: 10 });
  expect(generated.status).toBe(201);
  expect(generated.body.code).toMatch(/^[A-Z0-9_-]{3,32}$/);
});

describe.each(targetingCases)("discount targeting: $label ownership in the database", ({ scope, field, ids }) => {
  const [owned, replacement, foreign] = ids;
  // Well-formed UUIDs exercise missing-row ownership checks, not input parsing.
  const missing = crypto.randomUUID();
  const ownershipError = `One or more ${field} don't belong to this store`;
  const emptyError = scope === "specific_products"
    ? "Select at least one product for a specific-products discount code"
    : "Select at least one collection for a collections discount code";
  const invalidLists = [
    { name: "empty", list: [], error: emptyError },
    { name: "null", list: null, error: emptyError },
    { name: "foreign", list: [foreign], error: ownershipError },
    { name: "missing", list: [missing], error: ownershipError },
    { name: "mixed owned and foreign", list: [owned, foreign], error: ownershipError },
    { name: "mixed owned and missing", list: [owned, missing], error: ownershipError },
  ];

  it.each([
    { name: "omitted", list: undefined, error: emptyError },
    ...invalidLists,
  ])("POST rejects $name lists without inserting a code", async ({ list, error }) => {
    const before = await sellerCodes();
    const result = await call("POST", "/", SELLER, {
      code: crypto.randomUUID().slice(0, 32), type: "percentage", value: 10, appliesTo: scope, [field]: list,
    });
    expect(result.status).toBe(400);
    expect(result.body.error).toBe(error);
    expect(await sellerCodes()).toEqual(before);
  });

  it.each(["POST", "PATCH"])("%s rejects foreign and missing IDs even outside the active scope", async method => {
    const codeId = await createTargetingCode({ appliesTo: "entire_store" });
    const before = await sellerCodes();
    for (const list of [[foreign], [missing], [owned, foreign], [owned, missing]]) {
      const result = await call(method, method === "POST" ? "/" : `/${codeId}`, SELLER, {
        ...(method === "POST" ? { code: crypto.randomUUID().slice(0, 32), type: "percentage", value: 10 } : {}),
        [field]: list,
      });
      expect(result.status).toBe(400);
      expect(result.body.error).toBe(ownershipError);
      expect(await sellerCodes()).toEqual(before);
    }
  });

  describe.each([false, true])("PATCH with explicit scope: %s", includeScope => {
    it.each(invalidLists)("rejects $name lists and preserves the complete saved row", async ({ list, error }) => {
      const codeId = await createTargetingCode({ appliesTo: scope, [field]: [owned] });
      const before = await storedCode(codeId);
      const result = await call("PATCH", `/${codeId}`, SELLER, {
        ...(includeScope ? { appliesTo: scope } : {}), [field]: list,
        active: false,
      });
      expect(result.status).toBe(400);
      expect(result.body.error).toBe(error);
      expect(await storedCode(codeId)).toEqual(before);
    });
  });

  it.each([
    { name: "empty", list: [], error: emptyError },
    { name: "foreign", list: [foreign], error: ownershipError },
    { name: "missing", list: [missing], error: ownershipError },
  ])("PATCH scope-only rejects stored $name lists without changing targeting", async ({ list, error }) => {
    const codeId = await createTargetingCode({ appliesTo: "entire_store" });
    // Simulate pre-validation legacy rows; the API must recheck stored IDs.
    await db.update(discountCodes).set({ [field]: list }).where(eq(discountCodes.id, codeId));
    const before = await storedCode(codeId);
    const result = await call("PATCH", `/${codeId}`, SELLER, { appliesTo: scope });
    expect(result.status).toBe(400);
    expect(result.body.error).toBe(error);
    expect(await storedCode(codeId)).toEqual(before);
  });

  it("persists valid owner lists through POST, combined PATCH, list-only PATCH and scope-only PATCH", async () => {
    const codeId = await createTargetingCode({ appliesTo: scope, [field]: [owned, replacement] });
    expect(await storedCode(codeId)).toMatchObject({ appliesTo: scope, [field]: [owned, replacement] });

    for (const edit of [
      { appliesTo: scope, [field]: [owned] },
      { [field]: [replacement] },
      { appliesTo: "entire_store" },
      { appliesTo: scope },
    ]) {
      const before = await storedCode(codeId);
      const result = await call("PATCH", `/${codeId}`, SELLER, edit);
      expect(result.status).toBe(200);
      const expected = {
        appliesTo: edit.appliesTo ?? before.appliesTo,
        productIds: before.productIds, collectionIds: before.collectionIds,
        ...edit,
      };
      expect(result.body).toMatchObject(expected);
      expect(await storedCode(codeId)).toMatchObject(expected);
    }
  });

  it("accepts duplicate owner IDs without treating them as missing rows", async () => {
    const codeId = await createTargetingCode({ appliesTo: scope, [field]: [owned, owned] });
    expect(await storedCode(codeId)).toMatchObject({ appliesTo: scope, [field]: [owned, owned] });
    const result = await call("PATCH", `/${codeId}`, SELLER, { [field]: [replacement, replacement] });
    expect(result.status).toBe(200);
    expect(await storedCode(codeId)).toMatchObject({ appliesTo: scope, [field]: [replacement, replacement] });
  });

  it("allows switching to entire store while clearing previously scoped lists", async () => {
    const codeId = await createTargetingCode({ appliesTo: scope, [field]: [owned] });
    const targeting = { appliesTo: "entire_store", productIds: [], collectionIds: [] };
    const result = await call("PATCH", `/${codeId}`, SELLER, targeting);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject(targeting);
    expect(await storedCode(codeId)).toMatchObject(targeting);
  });
});

describe.each([
  { scope: "specific_products", field: "productIds", targetId: PRODUCT, error: "Select at least one product for a specific-products discount code" },
  { scope: "collections", field: "collectionIds", targetId: COLLECTION, error: "Select at least one collection for a collections discount code" },
])("concurrent $scope targeting edits", ({ scope, field, targetId, error }) => {
  it.each([
    { clearFirst: false, empty: [] },
    { clearFirst: true, empty: [] },
    { clearFirst: false, empty: null },
    { clearFirst: true, empty: null },
  ])("keeps the persisted scope valid: %j", async ({ clearFirst, empty }) => {
    const created = await call("POST", "/", SELLER, {
      code: crypto.randomUUID().slice(0, 32), type: "percentage", value: 10, [field]: [targetId],
    });
    expect(created.status).toBe(201);
    const path = `/${created.body.id}`;
    const edits = [{ appliesTo: scope }, { [field]: empty }];
    if (clearFirst) edits.reverse();

    // Hold the row until BOTH requests are blocked. Without the PATCH read
    // lock both validate the old row and wait at UPDATE, reproducing the race.
    // With it they wait at SELECT and the second validates the first's commit.
    const locker = await pool.connect();
    const requests: ReturnType<typeof call>[] = [];
    let results: Awaited<ReturnType<typeof call>>[] = [];
    try {
      await locker.query("BEGIN");
      await locker.query('SELECT id FROM discount_codes WHERE id = $1 FOR UPDATE', [created.body.id]);
      const { rows: [{ pid }] } = await locker.query("SELECT pg_backend_pid() AS pid");
      for (const edit of edits) {
        requests.push(call("PATCH", path, SELLER, edit));
        await expect.poll(async () => {
          await locker.query("SELECT pg_stat_clear_snapshot()");
          const { rows } = await locker.query(`
            WITH RECURSIVE blocked AS (
              SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))
              UNION
              SELECT a.pid FROM pg_stat_activity a JOIN blocked b ON b.pid = ANY(pg_blocking_pids(a.pid))
            )
            SELECT count(*)::int AS count FROM blocked
          `, [pid]);
          return rows[0].count;
        }, { timeout: 3_000, interval: 20 }).toBe(requests.length);
      }
    } finally {
      // Release on assertion failure too, and drain requests before cleanup.
      await locker.query("ROLLBACK");
      locker.release();
      results = await Promise.all(requests);
    }
    // PostgreSQL need not grant competing row locks in arrival order.
    expect(results.map(r => r.status).sort()).toEqual([200, 400]);
    expect(results.find(r => r.status === 400)!.body.error).toBe(error);
    const [saved] = await db.select().from(discountCodes).where(eq(discountCodes.id, created.body.id));
    const winner = results.findIndex(r => r.status === 200);
    if (!("appliesTo" in edits[winner])) {
      expect(saved.appliesTo).toBe("entire_store");
      expect(saved[field as "productIds" | "collectionIds"]).toEqual([]);
    } else {
      expect(saved.appliesTo).toBe(scope);
      expect(saved[field as "productIds" | "collectionIds"]).toEqual([targetId]);
    }
    // A separate, unrelated edit neither revalidates nor overwrites targeting.
    expect((await call("PATCH", path, SELLER, { active: false })).status).toBe(200);
    const [paused] = await db.select().from(discountCodes).where(eq(discountCodes.id, created.body.id));
    expect(paused).toMatchObject({ active: false, appliesTo: saved.appliesTo, [field]: saved[field as "productIds" | "collectionIds"] });
  }, 15_000);
});

describe.each([
  {
    type: "percentage",
    invalidValues: [0, 0.5, 101],
    validValues: [1, 100],
    error: "value must be between 1 and 100 for percentage codes",
  },
  {
    type: "fixed",
    invalidValues: [0],
    validValues: [0.01, 150],
    error: "value must be greater than 0 for fixed codes",
  },
])("discount amounts: PATCH stored $type codes", ({ type, invalidValues, validValues, error }) => {
  async function createAmountCode() {
    const created = await call("POST", "/", SELLER, {
      code: crypto.randomUUID().slice(0, 32), type, value: 10,
    });
    expect(created.status).toBe(201);
    return created.body.id as string;
  }

  it.each(invalidValues)("rejects value %s with a clear 400 and preserves the complete row", async value => {
    const codeId = await createAmountCode();
    const before = await storedCode(codeId);
    // Omit type so validation must use the saved type, not a request field.
    const result = await call("PATCH", `/${codeId}`, SELLER, { value, active: false });
    expect(result.status).toBe(400);
    expect(result.body.error).toBe(error);
    expect(await storedCode(codeId)).toEqual(before);
  });

  it.each(validValues)("persists valid value %s", async value => {
    const codeId = await createAmountCode();
    const result = await call("PATCH", `/${codeId}`, SELLER, { value });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ id: codeId, sellerId: SELLER, type });
    expect(Number(result.body.value)).toBe(value);
    const saved = await storedCode(codeId);
    expect(saved).toMatchObject({ sellerId: SELLER, type });
    expect(Number(saved.value)).toBe(value);
  });

  it("rejects another seller's amount edit without changing the row", async () => {
    const codeId = await createAmountCode();
    const before = await storedCode(codeId);
    const result = await call("PATCH", `/${codeId}`, OTHER_SELLER, { value: validValues[0] });
    expect(result.status).toBe(404);
    expect(result.body.error).toBe("Discount code not found");
    expect(await storedCode(codeId)).toEqual(before);
  });
});

describe("discount codes: limits and active dates", () => {
  it("creates a code with total + per-customer limits, a start/end time and the seller's time zone", async () => {
    const startsAt = iso(-HOUR);
    const expiresAt = iso(48 * HOUR);
    const r = await call("POST", "/", SELLER, {
      code: "limit3", type: "percentage", value: 10, maxUses: 3, maxUsesPerCustomer: 2,
      startsAt, expiresAt, scheduleTimeZone: "America/New_York",
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      code: "LIMIT3", maxUses: 3, maxUsesPerCustomer: 2, scheduleTimeZone: "America/New_York", status: "active",
    });
    expect(new Date(r.body.startsAt).toISOString()).toBe(startsAt);
    expect(new Date(r.body.expiresAt).toISOString()).toBe(expiresAt);
  });

  it("keeps minute precision on the stored instants (not just the date)", async () => {
    const startsAt = "2031-03-09T14:30:00.000Z";
    const r = await call("POST", "/", SELLER, { code: "MINUTE", type: "fixed", value: 5, startsAt });
    expect(r.status).toBe(201);
    const [row] = await db.select().from(discountCodes).where(eq(discountCodes.id, r.body.id));
    expect(row!.startsAt!.toISOString()).toBe(startsAt);
    expect(r.body.status).toBe("scheduled");
  });

  it("rejects bad dates, an end before the start, a bad time zone and a zero limit with 400s", async () => {
    const bad = [
      { startsAt: "not a date" },
      { expiresAt: "2026-13-45" },
      { startsAt: iso(2 * HOUR), expiresAt: iso(HOUR) },
      { startsAt: iso(HOUR), expiresAt: iso(HOUR) },
      { scheduleTimeZone: "Mars/Olympus_Mons" },
      { maxUses: 0 },
      { maxUsesPerCustomer: 0 },
    ];
    for (const extra of bad) {
      const r = await call("POST", "/", SELLER, { type: "percentage", value: 10, ...extra });
      expect(r.status, JSON.stringify(extra)).toBe(400);
    }
  });

  it("checks the end stays after the start when only one side is edited", async () => {
    const created = await call("POST", "/", SELLER, { code: "EDITWIN", type: "percentage", value: 10, startsAt: iso(HOUR), expiresAt: iso(5 * HOUR) });
    expect(created.status).toBe(201);
    const tooEarly = await call("PATCH", `/${created.body.id}`, SELLER, { expiresAt: iso(30 * 60_000) });
    expect(tooEarly.status).toBe(400);
    const ok = await call("PATCH", `/${created.body.id}`, SELLER, { expiresAt: iso(6 * HOUR), scheduleTimeZone: "Asia/Kolkata" });
    expect(ok.status).toBe(200);
    expect(ok.body.scheduleTimeZone).toBe("Asia/Kolkata");
    const other = await call("PATCH", `/${created.body.id}`, OTHER_SELLER, { expiresAt: iso(7 * HOUR) });
    expect(other.status).toBe(404);
  });

  it.each([false, true])("rejects conflicting concurrent date edits (end submitted first: %s)", async (endFirst) => {
    const startsAt = "2031-01-01T01:00:00.000Z";
    const expiresAt = "2031-01-01T05:00:00.000Z";
    const laterStart = "2031-01-01T04:00:00.000Z";
    const earlierEnd = "2031-01-01T02:00:00.000Z";
    const created = await call("POST", "/", SELLER, {
      code: crypto.randomUUID().slice(0, 32), type: "percentage", value: 10, startsAt, expiresAt,
    });
    expect(created.status).toBe(201);
    // Each edit is valid against the original window, but not against the other edit.
    const edits = [{ startsAt: laterStart }, { expiresAt: earlierEnd }];
    if (endFirst) edits.reverse();

    const locker = await pool.connect();
    const requests: ReturnType<typeof call>[] = [];
    let results: Awaited<ReturnType<typeof call>>[] = [];
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM discount_codes WHERE id = $1 FOR UPDATE", [created.body.id]);
      const { rows: [{ pid }] } = await locker.query("SELECT pg_backend_pid() AS pid");
      for (const edit of edits) {
        requests.push(call("PATCH", `/${created.body.id}`, SELLER, edit));
        // Observe both waiters (including indirect blockers) before releasing
        // the row. Without the route's read lock, both reach UPDATE with stale
        // validated dates; with it, the second revalidates the winner's dates.
        await expect.poll(async () => {
          await locker.query("SELECT pg_stat_clear_snapshot()");
          const { rows } = await locker.query(`
            WITH RECURSIVE blocked AS (
              SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))
              UNION
              SELECT a.pid FROM pg_stat_activity a JOIN blocked b ON b.pid = ANY(pg_blocking_pids(a.pid))
            )
            SELECT count(*)::int AS count FROM blocked
          `, [pid]);
          return rows[0].count;
        }, { timeout: 3_000, interval: 20 }).toBe(requests.length);
      }
    } finally {
      await locker.query("ROLLBACK");
      locker.release();
      results = await Promise.all(requests);
    }

    // Lock acquisition order is not guaranteed, so either edit may win.
    expect(results.map(r => r.status).sort()).toEqual([200, 400]);
    expect(results.find(r => r.status === 400)!.body.error).toBe("expiresAt must be after startsAt");
    const winner = edits[results.findIndex(r => r.status === 200)];
    const saved = await storedCode(created.body.id);
    expect(saved.startsAt!.toISOString()).toBe(winner.startsAt ?? startsAt);
    expect(saved.expiresAt!.toISOString()).toBe(winner.expiresAt ?? expiresAt);
    expect(saved.expiresAt!.getTime()).toBeGreaterThan(saved.startsAt!.getTime());
  }, 15_000);

  it("rejects a code that starts in the future, then accepts it once the start moves to now", async () => {
    const created = await call("POST", "/", SELLER, { code: "LATER", type: "percentage", value: 15, startsAt: iso(HOUR) });
    expect(created.body.status).toBe("scheduled");
    const early = await validate("LATER", BUYER);
    expect(early.status).toBe(400);
    expect(early.body.error).toBe("NOT_STARTED");
    await call("PATCH", `/${created.body.id}`, SELLER, { startsAt: iso(-60_000) });
    const now = await validate("later", BUYER);
    expect(now.status).toBe(200);
    expect(now.body.appliedAmountCents).toBe(750);
  });

  it("rejects an expired code", async () => {
    const created = await call("POST", "/", SELLER, { code: "GONE", type: "percentage", value: 10, startsAt: iso(-2 * HOUR), expiresAt: iso(-60_000) });
    expect(created.body.status).toBe("expired");
    const r = await validate("GONE", BUYER);
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("EXPIRED");
  });

  it("is valid from the start instant and expired from the end instant (boundaries)", async () => {
    const startsAt = new Date("2031-01-01T05:00:00.000Z");
    const expiresAt = new Date("2031-01-02T05:00:00.000Z");
    await call("POST", "/", SELLER, { code: "EDGE", type: "percentage", value: 10, startsAt: startsAt.toISOString(), expiresAt: expiresAt.toISOString() });
    const run = (now: Date) => validateDiscountCode({
      sellerId: SELLER, code: "EDGE", customerKey: BUYER, cartSubtotalCents: 1000,
      lines: [{ productId: "*", priceCents: 1000, quantity: 1 }], now,
    });
    await expect(run(new Date(startsAt.getTime() - 1))).rejects.toMatchObject({ code: "NOT_STARTED" });
    await expect(run(startsAt)).resolves.toMatchObject({ appliedAmountCents: 100 });
    await expect(run(new Date(expiresAt.getTime() - 1))).resolves.toMatchObject({ appliedAmountCents: 100 });
    await expect(run(expiresAt)).rejects.toBeInstanceOf(DiscountValidationError);
    await expect(run(expiresAt)).rejects.toMatchObject({ code: "EXPIRED" });
  });

  it("rejects a code once its total limit is used up", async () => {
    const created = await call("POST", "/", SELLER, { code: "TWOTOTAL", type: "fixed", value: 5, maxUses: 2 });
    await redeem(created.body.id, BUYER);
    expect((await validate("TWOTOTAL", BUYER2)).status).toBe(200);
    await redeem(created.body.id, BUYER2);
    const r = await validate("TWOTOTAL", id("fresh"));
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("MAX_USES_REACHED");
    const list = await call("GET", "/", SELLER);
    expect(list.body.find((c: any) => c.id === created.body.id)).toMatchObject({ usesCount: 2, status: "exhausted" });
  });

  it("enforces a per-customer limit above one, per customer", async () => {
    const created = await call("POST", "/", SELLER, { code: "TWOEACH", type: "percentage", value: 20, maxUsesPerCustomer: 2 });
    await redeem(created.body.id, BUYER);
    expect((await validate("TWOEACH", BUYER)).status).toBe(200);
    await redeem(created.body.id, BUYER);
    const third = await validate("TWOEACH", BUYER);
    expect(third.status).toBe(400);
    expect(third.body.error).toBe("CUSTOMER_LIMIT_REACHED");
    expect((await validate("TWOEACH", BUYER2)).status).toBe(200);
  });

  it("still honours the legacy one-use-per-customer flag", async () => {
    const created = await call("POST", "/", SELLER, { code: "ONCE", type: "percentage", value: 20, oneUsePerCustomer: true });
    await redeem(created.body.id, BUYER);
    const again = await validate("ONCE", BUYER);
    expect(again.status).toBe(400);
    expect(again.body.error).toBe("ALREADY_USED_BY_CUSTOMER");
  });

  it("clears the per-customer limit when edited back to null", async () => {
    const created = await call("POST", "/", SELLER, { code: "CLEARME", type: "percentage", value: 20, maxUsesPerCustomer: 1 });
    await redeem(created.body.id, BUYER);
    expect((await validate("CLEARME", BUYER)).body.error).toBe("CUSTOMER_LIMIT_REACHED");
    const r = await call("PATCH", `/${created.body.id}`, SELLER, { maxUsesPerCustomer: null, oneUsePerCustomer: false });
    expect(r.status).toBe(200);
    expect(r.body.maxUsesPerCustomer).toBeNull();
    expect((await validate("CLEARME", BUYER)).status).toBe(200);
  });

  it("lists a code's redemptions newest first with who redeemed it, to its seller only", async () => {
    const created = await call("POST", "/", SELLER, { code: "LEDGER", type: "fixed", value: 5 });
    await redeem(created.body.id, BUYER);
    await new Promise((r) => setTimeout(r, 15));
    await redeem(created.body.id, "guest:shopper@example.test");
    const r = await call("GET", `/${created.body.id}/uses`, SELLER);
    expect(r.status).toBe(200);
    expect(r.body).toHaveLength(2);
    expect(r.body[0]).toMatchObject({ customerKey: "guest:shopper@example.test", customerName: "shopper@example.test", appliedAmountCents: 500 });
    expect(r.body[1]).toMatchObject({ customerKey: BUYER, customerName: "Ada Buyer" });
    expect((await call("GET", `/${created.body.id}/uses`, OTHER_SELLER)).status).toBe(404);
  });
});

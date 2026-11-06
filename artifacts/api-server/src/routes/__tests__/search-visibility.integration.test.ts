/**
 * Real HTTP + Postgres account-discovery regression coverage. Only the Clerk
 * session boundary is mocked; ranking, privacy predicates and paging run in SQL.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { eq, inArray, or } from "drizzle-orm";
import { db, follows, users, userSettings } from "@workspace/db";

vi.mock("@clerk/express", () => ({
  getAuth: (req: any) => ({ userId: req.header("x-test-user-id") || null }),
}));
vi.mock("../../middlewares/requireAuth", () => ({
  requireAuth: (req: any, res: any, next: () => void) => {
    req.clerkUserId = req.header("x-test-user-id");
    if (!req.clerkUserId) return res.sendStatus(401);
    next();
  },
}));
vi.mock("../notifications-feed", () => ({
  publishNotification: async () => undefined,
}));

const suffix = crypto.randomBytes(6).toString("hex");
const term = `vis${suffix}`;
const id = (key: string) => `search-vis-${key}-${suffix}`;
const viewer = id("viewer");
const cases = [
  { key: "default-buyer", accountType: "buyer", privacySettings: {}, visible: true },
  { key: "default-seller", accountType: "seller", privacySettings: {}, visible: true },
  { key: "current-off", accountType: "both", privacySettings: { searchable: false }, visible: false },
  { key: "current-on", accountType: "both", privacySettings: { searchable: true }, visible: true },
  { key: "legacy-off", accountType: "both", privacySettings: {}, legacy: false, visible: false },
  { key: "legacy-on", accountType: "both", privacySettings: {}, legacy: true, visible: true },
  { key: "current-off-wins", accountType: "both", privacySettings: { searchable: false }, legacy: true, visible: false },
  { key: "current-on-wins", accountType: "both", privacySettings: { searchable: true }, legacy: false, visible: true },
] as const;
const ids = [viewer, ...cases.map((c) => id(c.key))];
let server: Server | undefined;
let base: string;

beforeAll(async () => {
  await db.insert(users).values([
    { clerkId: viewer, email: `${viewer}@test.local`, name: "Viewer", accountType: "buyer", role: "buyer" },
    ...cases.map((c) => ({
      clerkId: id(c.key), email: `${id(c.key)}@test.local`, name: "Private name",
      displayName: `${term} ${c.key}`, brandName: `${term} ${c.key}`,
      username: `${term}_${c.key.replaceAll("-", "_")}`,
      role: c.accountType === "seller" ? "seller" : "buyer",
      accountType: c.accountType, privacySettings: c.privacySettings,
    })),
  ]);
  await db.insert(userSettings).values(cases.flatMap((c) =>
    "legacy" in c ? [{ userId: id(c.key), settings: { socialPrivacy: { searchable: c.legacy } } }] : [],
  ));
  // Being a follower does not bypass the account's discovery opt-out.
  await db.insert(follows).values(cases.map((c) => ({ followerId: viewer, followingId: id(c.key) })));

  const [{ default: unified }, { default: social }] = await Promise.all([
    import("../search-unified"), import("../social"),
  ]);
  const app = express();
  app.use((req, _res, next) => { (req as any).log = { error: console.error }; next(); });
  app.use("/api/public", unified);
  app.use("/api/social", social);
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  await db.delete(follows).where(or(inArray(follows.followerId, ids), inArray(follows.followingId, ids)));
  await db.delete(userSettings).where(inArray(userSettings.userId, ids));
  await db.delete(users).where(inArray(users.clerkId, ids));
});

async function get(path: string, as: string | null) {
  const response = await fetch(`${base}${path}`, { headers: as ? { "x-test-user-id": as } : {} });
  const body = await response.json() as any;
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body;
}

async function search(type: string, as: string | null, extra = "") {
  return get(`/api/public/search/all?q=${term}&type=${type}${extra}`, as);
}

function expected(section: "people" | "brands") {
  return cases.filter((c) => c.visible && c.accountType !== (section === "people" ? "seller" : "buyer"))
    .map((c) => id(c.key)).sort();
}

describe.each([
  { label: "signed out", as: null },
  { label: "signed in (following the accounts)", as: viewer },
])("unified account search: $label", ({ as }) => {
  it.each(["people", "brands"] as const)("honors current and legacy privacy in %s before paging", async (section) => {
    const all = await search(section, as, "&limit=50");
    expect(all.sections[section].items.map((row: any) => row.id).sort()).toEqual(expected(section));
    const seen: string[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page: { items: Array<{ id: string }>; hasMore: boolean; nextOffset: number | null } =
        (await search(section, as, `&limit=1&offset=${offset}`)).sections[section];
      seen.push(...page.items.map((row: any) => row.id));
      expect(page.hasMore).toBe(page.nextOffset !== null);
      if (page.nextOffset !== null) expect(page.nextOffset).toBe(offset + 1);
      expect(seen.length).toBeLessThanOrEqual(expected(section).length);
      offset = page.nextOffset;
    }
    expect(seen).toEqual(all.sections[section].items.map((row: any) => row.id));
  });

  it("applies the same policy to the Top overview", async () => {
    const top = await search("top", as);
    for (const section of ["people", "brands"] as const) {
      const all = await search(section, as, "&limit=50");
      expect(top.sections[section].items).toEqual(all.sections[section].items.slice(0, 3));
      expect(top.sections[section].hasMore).toBe(expected(section).length > 3);
    }
  });

  it("reflects opt-out and opt-in on the next search in both sections", async () => {
    const target = id("current-on");
    try {
      for (const searchable of [false, true]) {
        await db.update(users).set({ privacySettings: { searchable } }).where(eq(users.clerkId, target));
        const top = await search("top", as);
        for (const section of ["people", "brands"]) {
          const items = (await search(section, as, "&limit=50")).sections[section].items;
          expect(items.some((row: any) => row.id === target)).toBe(searchable);
          expect(top.sections[section].items).toEqual(items.slice(0, 3));
          expect(top.sections[section].hasMore).toBe(items.length > 3);
        }
      }
    } finally {
      await db.update(users).set({ privacySettings: { searchable: true } }).where(eq(users.clerkId, target));
    }
  });
});

it("keeps social account search consistent with both unified sections", async () => {
  const social = await get(`/api/social/search?q=${term}&limit=50`, viewer);
  const people = (await search("people", viewer, "&limit=50")).sections.people.items;
  const brands = (await search("brands", viewer, "&limit=50")).sections.brands.items;
  expect(social.map((row: any) => row.userId).sort())
    .toEqual([...new Set([...people, ...brands].map((row: any) => row.id))].sort());
});

it("preserves existing self-discovery behavior rather than adding an owner exception", async () => {
  const self = id("current-on");
  expect((await search("people", self, "&limit=50")).sections.people.items.some((row: any) => row.id === self)).toBe(false);
  expect((await search("brands", self, "&limit=50")).sections.brands.items.some((row: any) => row.id === self)).toBe(true);
  const hiddenSelf = id("current-off");
  expect((await search("brands", hiddenSelf, "&limit=50")).sections.brands.items.some((row: any) => row.id === hiddenSelf)).toBe(false);
});

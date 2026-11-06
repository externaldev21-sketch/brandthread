/**
 * GET /api/social/followers|following?userId= — another profile's lists (the
 * follower/following screens opened from a public profile), block-aware, with
 * the viewer's own follow state per row and each row's account type (so the
 * app opens the right profile screen).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { inArray, or } from "drizzle-orm";
import { blocks, db, followRequests, follows, users } from "@workspace/db";

vi.mock("../../middlewares/requireAuth", () => ({
  requireAuth: (req: any, _res: any, next: () => void) => {
    req.clerkUserId = req.header("x-test-user-id");
    next();
  },
}));

vi.mock("../notifications-feed", () => ({
  publishNotification: async () => undefined,
}));

const suffix = crypto.randomBytes(6).toString("hex");
const seller = `fl-seller-${suffix}`;
const fanA = `fl-fan-a-${suffix}`;
const fanB = `fl-fan-b-${suffix}`;
const viewer = `fl-viewer-${suffix}`;
const blocked = `fl-blocked-${suffix}`;
const searchOwner = `fl-search-owner-${suffix}`;
// Seed each SQL-special character in each public field independently. Ordinary
// accounts below are decoys that an unescaped LIKE wildcard would also match.
const literalSearchPeople = ["%", "_", "\\"].flatMap((character, index) => [
  {
    clerkId: `fl-literal-label-${index}-${suffix}`,
    name: `PrivateLiteralLabel${index}${suffix}`,
    displayName: `Literal ${character} Label`,
    username: `literalLabel${index}${suffix}`,
  },
  {
    clerkId: `fl-literal-handle-${index}-${suffix}`,
    name: `PrivateLiteralHandle${index}${suffix}`,
    displayName: `Literal Handle ${index}`,
    username: `literal${character}handle${suffix}`,
  },
]);
const searchPeople = [
  { clerkId: `fl-empty-${suffix}`, name: `PrivateEmpty${suffix}`, displayName: "", username: `publicempty${suffix}` },
  { clerkId: `fl-null-${suffix}`, name: `PrivateNull${suffix}`, displayName: null, username: `publicnull${suffix}` },
  { clerkId: `fl-named-${suffix}`, name: `PrivateNamed${suffix}`, displayName: `Public Label ${suffix}`, username: `publicnamed${suffix}` },
  ...literalSearchPeople,
];
const privateOwner = `fl-private-owner-${suffix}`;
const approvedViewer = `fl-approved-${suffix}`;
const blockSearchOwner = `fl-block-search-owner-${suffix}`;
const blockSearchPeople = [
  { clerkId: `fl-visible-${suffix}`, username: `boundary${suffix}visible` },
  { clerkId: `fl-blocked-by-viewer-${suffix}`, username: `boundary${suffix}outbound` },
  { clerkId: `fl-blocking-viewer-${suffix}`, username: `boundary${suffix}inbound` },
];
const userIds = [
  seller, fanA, fanB, viewer, blocked, searchOwner, privateOwner, approvedViewer, blockSearchOwner,
  ...searchPeople.map((person) => person.clerkId),
  ...blockSearchPeople.map((person) => person.clerkId),
];
let sellerUuid = "";
let server: Server;
let base = "";

function get(path: string, as: string) {
  return fetch(`${base}${path}`, { headers: { "x-test-user-id": as } });
}

beforeAll(async () => {
  const rows = await db.insert(users).values([
    { clerkId: seller, email: `${seller}@test.local`, name: "FL Seller", displayName: "FL Seller", role: "seller", accountType: "seller" },
    { clerkId: fanA, email: `${fanA}@test.local`, name: "Fan A", displayName: "Fan A", role: "buyer", accountType: "buyer" },
    { clerkId: fanB, email: `${fanB}@test.local`, name: "Fan B", displayName: "Fan B", role: "buyer", accountType: "buyer" },
    { clerkId: viewer, email: `${viewer}@test.local`, name: "Viewer", displayName: "Viewer", role: "buyer", accountType: "buyer" },
    { clerkId: blocked, email: `${blocked}@test.local`, name: "Blocked", displayName: "Blocked", role: "buyer", accountType: "buyer" },
    { clerkId: searchOwner, email: `${searchOwner}@test.local`, name: "Search Owner", role: "buyer", accountType: "buyer" },
    { clerkId: privateOwner, email: `${privateOwner}@test.local`, name: "Private Owner", role: "buyer", accountType: "buyer", isPrivate: true },
    { clerkId: approvedViewer, email: `${approvedViewer}@test.local`, name: "Approved Viewer", role: "buyer", accountType: "buyer" },
    { clerkId: blockSearchOwner, email: `${blockSearchOwner}@test.local`, name: "Block Search Owner", role: "buyer", accountType: "buyer" },
    ...blockSearchPeople.map((person) => ({ ...person, email: `${person.clerkId}@test.local`, name: "Boundary Person", role: "buyer", accountType: "buyer" })),
    ...searchPeople.map((person) => ({ ...person, email: `${person.clerkId}@test.local`, role: "buyer", accountType: "buyer" })),
  ]).returning({ id: users.id, clerkId: users.clerkId });
  sellerUuid = rows.find((row) => row.clerkId === seller)!.id;

  await db.insert(follows).values([
    { followerId: fanA, followingId: seller },
    { followerId: fanB, followingId: seller },
    { followerId: seller, followingId: fanA },
    { followerId: viewer, followingId: fanA },
    { followerId: approvedViewer, followingId: privateOwner },
    { followerId: searchPeople[0].clerkId, followingId: privateOwner },
    { followerId: privateOwner, followingId: searchPeople[0].clerkId },
    ...blockSearchPeople.flatMap((person) => [
      { followerId: person.clerkId, followingId: blockSearchOwner },
      { followerId: blockSearchOwner, followingId: person.clerkId },
    ]),
    ...searchPeople.flatMap((person, index) => {
      // Distinct, interleaved timestamps make pages deterministic and put
      // nonmatches ahead of/between matches in both lists' newest-first order.
      const position = index < 3 ? index * 2 : (index - 3) * 2 + 1;
      const createdAt = new Date(Date.UTC(2026, 0, 1) + position * 1_000);
      return [
        { followerId: person.clerkId, followingId: searchOwner, createdAt },
        { followerId: searchOwner, followingId: person.clerkId, createdAt },
      ];
    }),
  ]);
  await db.insert(followRequests).values({ requesterId: viewer, targetId: privateOwner });
  await db.insert(blocks).values([
    { blockerId: seller, blockedId: blocked },
    { blockerId: viewer, blockedId: blockSearchPeople[1].clerkId },
    { blockerId: blockSearchPeople[2].clerkId, blockedId: viewer },
  ]);

  const { default: socialRouter } = await import("../social");
  const app = express();
  app.use(express.json());
  app.use("/api/social", socialRouter);
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

describe.each(["followers", "following"])("%s public-identity search", (list) => {
  describe.each([
    { label: "own list", as: searchOwner, query: "" },
    { label: "another profile's list", as: viewer, query: `userId=${searchOwner}` },
  ])("$label", ({ as, query }) => {
    async function search(term?: string, page?: { limit: number; offset: number }) {
      const params = new URLSearchParams(query);
      if (term !== undefined) params.set("q", term);
      if (page) {
        params.set("limit", String(page.limit));
        params.set("offset", String(page.offset));
      }
      const response = await get(`/api/social/${list}?${params}`, as);
      expect(response.status).toBe(200);
      return response.json() as Promise<any[]>;
    }

    it("keeps accounts with blank public names visible without exposing private names", async () => {
      const rows = await search();
      expect(rows.map((row) => row.userId).sort()).toEqual(searchPeople.map((person) => person.clerkId).sort());
      for (const person of searchPeople) {
        expect(JSON.stringify(rows)).not.toContain(person.name);
      }
    });

    it.each(searchPeople)("does not find $clerkId by its distinct private name", async (person) => {
      expect(await search(person.name.toLowerCase())).toEqual([]);
    });

    it.each(searchPeople)("still finds $clerkId by its public handle", async (person) => {
      const rows = await search(person.username.toUpperCase());
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        userId: person.clerkId,
        username: person.username,
        name: person.displayName || `@${person.username}`,
      });
      expect(JSON.stringify(rows)).not.toContain(person.name);
    });

    it("still finds an account by its public display name", async () => {
      const rows = await search(searchPeople[2].displayName!.toLowerCase());
      expect(rows.map((row) => row.userId)).toEqual([searchPeople[2].clerkId]);
    });
    it.each([
      { field: "display name", term: "bLiC LaB" },
      { field: "username", term: "bLiCnAm" },
    ])("matches a case-insensitive partial public $field", async ({ term }) => {
      const rows = await search(term);
      expect(rows.map((row) => row.userId)).toEqual([searchPeople[2].clerkId]);
    });

    it("filters in SQL before applying limit and offset", async () => {
      const expectedIds = [searchPeople[2].clerkId, searchPeople[1].clerkId, searchPeople[0].clerkId];
      const ids = async (limit: number, offset: number) =>
        (await search("pUbLiC", { limit, offset })).map((row) => row.userId);

      expect(await ids(2, 0)).toEqual(expectedIds.slice(0, 2));
      expect(await ids(2, 2)).toEqual(expectedIds.slice(2));
      expect(await ids(2, 3)).toEqual([]);
      for (const offset of [0, 1, 2]) {
        expect(await ids(1, offset)).toEqual([expectedIds[offset]]);
      }
    });

    it.each(["%", "_", "\\"])("treats %j as a literal in public names and handles", async (term) => {
      const expectedIds = literalSearchPeople
        .filter((person) => person.displayName.includes(term) || person.username.includes(term))
        .map((person) => person.clerkId)
        .sort();
      const rows = await search(term);
      expect(rows.map((row) => row.userId).sort()).toEqual(expectedIds);
      expect(rows).toHaveLength(2);
    });

    it.each(["%%", "__", "\\\\"])("does not broaden an unmatched literal query %j", async (term) => {
      expect(await search(term, { limit: 1, offset: 0 })).toEqual([]);
    });
  });
});

describe.each(["followers", "following"])("%s search access boundaries", (list) => {
  async function search(owner: string, term: string, as: string) {
    const params = new URLSearchParams({ userId: owner, q: term });
    const response = await get(`/api/social/${list}?${params}`, as);
    expect(response.status).toBe(200);
    return response.json() as Promise<any[]>;
  }

  it.each([
    { label: "a non-follower", as: blocked },
    { label: "a pending follower", as: viewer },
  ])("hides matching private-profile list members from $label", async ({ as }) => {
    expect(await search(privateOwner, searchPeople[0].username, as)).toEqual([]);
  });

  it("preserves matching private-profile results for an approved follower", async () => {
    const rows = await search(privateOwner, searchPeople[0].username, approvedViewer);
    expect(rows.map((row) => row.userId)).toEqual([searchPeople[0].clerkId]);
    expect(rows[0].username).toBe(searchPeople[0].username);
  });

  it.each([
    { label: "blocked by the viewer", person: blockSearchPeople[1] },
    { label: "blocking the viewer", person: blockSearchPeople[2] },
  ])("excludes a listed person $label even with an exact public-handle match", async ({ person }) => {
    expect(await search(blockSearchOwner, person.username, viewer)).toEqual([]);
    // The matching relationship really exists; an unrelated viewer can find it.
    const permitted = await search(blockSearchOwner, person.username, approvedViewer);
    expect(permitted.map((row) => row.userId)).toEqual([person.clerkId]);
  });

  it("keeps permitted public matches while filtering both block directions", async () => {
    const rows = await search(blockSearchOwner, `boundary${suffix}`, viewer);
    expect(rows.map((row) => row.userId)).toEqual([blockSearchPeople[0].clerkId]);
    expect(rows[0].username).toBe(blockSearchPeople[0].username);
  });

  it("does not let a search bypass a block by the list owner", async () => {
    const params = new URLSearchParams({ userId: seller, q: "Fan A" });
    expect((await get(`/api/social/${list}?${params}`, blocked)).status).toBe(404);
  });
});
afterAll(async () => {
  await db.delete(followRequests).where(or(inArray(followRequests.requesterId, userIds), inArray(followRequests.targetId, userIds)));
  await db.delete(follows).where(or(inArray(follows.followerId, userIds), inArray(follows.followingId, userIds)));
  await db.delete(blocks).where(inArray(blocks.blockerId, userIds));
  await db.delete(users).where(inArray(users.clerkId, userIds));
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("another profile's follower / following lists", () => {
  it("lists the profile's followers (not the viewer's) with account type and the viewer's follow state", async () => {
    const response = await get(`/api/social/followers?userId=${seller}`, viewer);
    expect(response.status).toBe(200);
    const rows = await response.json() as any[];
    const byId = new Map(rows.map((row) => [row.userId, row]));
    expect([...byId.keys()].sort()).toEqual([fanA, fanB].sort());
    expect(byId.get(fanA)).toMatchObject({ accountType: "buyer", isFollowing: true });
    expect(byId.get(fanB)).toMatchObject({ accountType: "buyer", isFollowing: false });
  });

  it("resolves the users.id alias and serves the following list too", async () => {
    const rows = await get(`/api/social/following?userId=${sellerUuid}`, viewer).then((r) => r.json() as Promise<any[]>);
    expect(rows.map((row) => row.userId)).toEqual([fanA]);
    expect(rows[0].isFollowing).toBe(true);
  });

  it("still returns the viewer's own list without userId", async () => {
    const rows = await get(`/api/social/following`, fanA).then((r) => r.json() as Promise<any[]>);
    expect(rows.map((row) => row.userId)).toEqual([seller]);
    expect(rows[0]).toMatchObject({ accountType: "seller", isFollowing: true });
  });

  it("hides a profile's lists from someone it blocked", async () => {
    expect((await get(`/api/social/followers?userId=${seller}`, blocked)).status).toBe(404);
  });
});

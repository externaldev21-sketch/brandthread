import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { and, eq, inArray, or } from "drizzle-orm";
import { db, users, follows, conversations, conversationParticipants } from "@workspace/db";
import { applyTeenPrivacyDefaults, teenVisibleTo } from "../../lib/teenPrivacy";

vi.mock("@clerk/express", () => ({ getAuth: (req: any) => ({ userId: req.header("x-test-user-id") || null }) }));
vi.mock("../../middlewares/requireAuth", () => ({
  requireAuth: (req: any, res: any, next: () => void) => {
    req.clerkUserId = req.header("x-test-user-id");
    return req.clerkUserId ? next() : res.sendStatus(401);
  },
}));
vi.mock("../notifications-feed", () => ({ publishNotification: async () => {} }));

const tag = crypto.randomUUID().slice(0, 8);
const teen = `teen-${tag}`, adult = `adult-${tag}`, peer = `peer-${tag}`;
const ids = [teen, adult, peer];
const createdChats: string[] = [];
let server: Server;
let base: string;

beforeAll(async () => {
  await db.insert(users).values(ids.map((id) => ({
    clerkId: id, email: `${id}@test.local`, name: id, displayName: `TeenFind${tag}`,
    username: id, accountType: "buyer", role: "buyer",
    ageBand: id === adult ? "18_plus" : "13_17",
  })));
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { (req as any).log = { error: vi.fn(), warn: vi.fn() }; next(); });
  app.use("/api/public", (await import("../search-unified")).default);
  app.use("/api/social", (await import("../social")).default);
  app.use("/api/conversations", (await import("../conversations")).default);
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await db.delete(conversations).where(inArray(conversations.id, createdChats));
  await db.delete(follows).where(or(inArray(follows.followerId, ids), inArray(follows.followingId, ids)));
  await db.delete(users).where(inArray(users.clerkId, ids));
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function chat(as: string, type = "buyer_to_buyer") {
  const response = await fetch(`${base}/api/conversations`, {
    method: "POST", headers: { "content-type": "application/json", "x-test-user-id": as },
    body: JSON.stringify({ type, participant: { userId: teen, name: "Teen" }, myInfo: { name: "Sender" } }),
  });
  const body = await response.json() as { id?: string };
  if (body.id) createdChats.push(body.id);
  return response.status;
}

describe("teen defaults and directional protections", () => {
  it("makes a legacy or new teen private once, without undoing later choices", async () => {
    await applyTeenPrivacyDefaults(teen);
    let [row] = await db.select().from(users).where(eq(users.clerkId, teen));
    expect(row.isPrivate).toBe(true);
    expect(row.privacySettings).toMatchObject({ whoCanSeePosts: "friends", teenDefaultsApplied: true });
    await db.update(users).set({ isPrivate: false }).where(eq(users.clerkId, teen));
    await applyTeenPrivacyDefaults(teen);
    [row] = await db.select().from(users).where(eq(users.clerkId, teen));
    expect(row.isPrivate).toBe(false);
    await applyTeenPrivacyDefaults(adult);
    expect((await db.select().from(users).where(eq(users.clerkId, adult)))[0].isPrivate).toBe(false);
  });

  it("search/suggestions require the teen to follow the viewer, not the reverse", async () => {
    await db.insert(follows).values({ followerId: adult, followingId: teen });
    expect(await db.select().from(users).where(and(eq(users.clerkId, teen), teenVisibleTo(adult)))).toHaveLength(0);
    const response = await fetch(`${base}/api/public/search/all?q=TeenFind${tag}&type=people`, {
      headers: { "x-test-user-id": adult },
    });
    const result = await response.json() as any;
    expect(response.status).toBe(200);
    expect(result.sections.people.items.map((item: any) => item.id)).not.toContain(teen);
    const suggestions = await fetch(`${base}/api/social/suggested`, { headers: { "x-test-user-id": adult } });
    expect((await suggestions.json() as any[]).map((row) => row.id ?? row.userId)).not.toContain(teen);
    expect(await db.select().from(users).where(and(eq(users.clerkId, teen), teenVisibleTo(null)))).toHaveLength(0);
  });

  it("blocks adult initiation regardless of chat type or the teen's ordinary DM setting", async () => {
    expect(await chat(adult)).toBe(403);
    expect(await chat(adult, "buyer_to_seller")).toBe(403);
    // Teen peers are not covered by the adult-specific restriction.
    expect(await chat(peer)).toBeLessThan(300);
  });

  it("permits discovery and an adult DM when the teen follows that adult", async () => {
    await db.insert(follows).values({ followerId: teen, followingId: adult });
    expect(await db.select().from(users).where(and(eq(users.clerkId, teen), teenVisibleTo(adult)))).toHaveLength(1);
    const result = await (await fetch(`${base}/api/public/search/all?q=TeenFind${tag}&type=people`, {
      headers: { "x-test-user-id": adult },
    })).json() as any;
    expect(result.sections.people.items.map((item: any) => item.id)).toContain(teen);
    expect(await chat(adult)).toBeLessThan(300);
  });
});

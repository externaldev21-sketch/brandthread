import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db, users, accountProfiles, underageEmailBlocks, underageErasureJobs } from "@workspace/db";
import { eq, inArray, sql } from "drizzle-orm";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const clerk = vi.hoisted(() => ({ deleted: [] as string[], fails: false, actor: "", alias: "" }));
vi.mock("@clerk/express", () => ({
  getAuth: () => ({ userId: clerk.actor }),
  clerkClient: { users: {
    getUser: async (id: string) => ({
      emailAddresses: [{ emailAddress: clerk.alias || `${id}@underage-test.example`, verification: { status: "verified" } }],
    }),
    deleteUser: async (id: string) => {
      if (clerk.fails) throw Object.assign(new Error("Clerk unavailable"), { status: 503 });
      clerk.deleted.push(id);
    },
  } },
}));
vi.mock("../middlewares/requireAuth", async (original) => {
  const actual = await original<typeof import("../middlewares/requireAuth")>();
  return { ...actual, requireAuth: (req: any, _res: unknown, next: () => void) => {
    req.clerkUserId = clerk.actor; next();
  } };
});
import {
  eraseUnderageAccount, runUnderagePurge, isUnderageEmailBlocked,
  mayEmailAfterAgeCheck, underageEmailHash,
} from "./underagePrivacy";
import { checkUnderageErasureHealth } from "./underageErasureMonitor";

const child = `underage-test-${randomUUID()}`;
const sibling = `${child}-seller`;
const retry = `${child}-retry`;
const ids = [child, sibling, retry];
const email = (id: string) => `${id}@underage-test.example`;
let server: Server;
let base: string;

beforeAll(async () => {
  await db.insert(users).values(ids.map((clerkId) => ({
    clerkId, email: email(clerkId), name: "Private signup name",
    ageBand: "under_13", underageBlockedAt: new Date(),
  })));
  await db.insert(accountProfiles).values([
    { loginClerkId: child, profileClerkId: child, role: "buyer" },
    { loginClerkId: child, profileClerkId: sibling, role: "seller" },
  ]);
  const { default: authRouter } = await import("../routes/auth");
  const app = express();
  app.use(express.json());
  app.use("/api/auth", authRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.delete(accountProfiles).where(inArray(accountProfiles.profileClerkId, ids));
  await db.delete(users).where(inArray(users.clerkId, ids));
  await db.delete(underageEmailBlocks).where(inArray(underageEmailBlocks.emailHash, ids.map((id) => underageEmailHash(email(id)))));
  await db.delete(underageErasureJobs).where(inArray(underageErasureJobs.clerkId, ids));
});
describe("real database underage erasure", () => {
  it("purges a child and linked seller from the real schema and retains only hashes/dates", async () => {
    expect(await mayEmailAfterAgeCheck(email(child))).toBe(false);
    await eraseUnderageAccount(child);
    expect(await db.select().from(users).where(inArray(users.clerkId, [child, sibling]))).toEqual([]);
    expect(await db.select().from(accountProfiles).where(eq(accountProfiles.loginClerkId, child))).toEqual([]);
    expect(await db.select().from(underageErasureJobs).where(eq(underageErasureJobs.clerkId, child))).toEqual([]);
    expect(clerk.deleted).toEqual([child, sibling]);
    const hashes = await db.select().from(underageEmailBlocks).where(eq(underageEmailBlocks.emailHash, underageEmailHash(email(child))));
    expect(hashes).toHaveLength(1);
    expect(Object.keys(hashes[0]).sort()).toEqual(["blockedAt", "emailHash"]);
    expect(await isUnderageEmailBlocked(email(child).toUpperCase())).toBe(true);
    expect(await mayEmailAfterAgeCheck(email(child))).toBe(false);
  });
  it("retries a failed Clerk deletion without a restore window, then clears the identity and queue", async () => {
    clerk.fails = true;
    await expect(eraseUnderageAccount(retry)).rejects.toThrow("Clerk unavailable");
    const [pending] = await db.select().from(users).where(eq(users.clerkId, retry));
    expect(pending.deletedAt).toBeInstanceOf(Date);
    expect(pending.name).toBe("Deleted user");
    expect(pending.email).not.toBe(email(retry));
    expect(await db.select().from(underageErasureJobs).where(eq(underageErasureJobs.clerkId, retry))).toHaveLength(1);
    // Backdate both sources independently; retries must never reset the clock.
    await db.execute(sql`UPDATE underage_erasure_jobs SET queued_at = now() - interval '19 hours'
      WHERE clerk_id = ${retry}`);
    await db.execute(sql`UPDATE users SET underage_blocked_at = now() - interval '20 hours'
      WHERE clerk_id = ${retry}`);
    expect(await runUnderagePurge()).toMatchObject({ failed: 1 });
    const unhealthy = await checkUnderageErasureHealth();
    expect(unhealthy.status).toBe("critical");
    expect(unhealthy.oldestAgeSeconds).toBeGreaterThanOrEqual(20 * 3600);
    expect(unhealthy.pendingCount).toBe(1);
    const [stillPending] = await db.select().from(users).where(eq(users.clerkId, retry));
    expect(stillPending.underageBlockedAt?.getTime()).toBeLessThanOrEqual(Date.now() - 20 * 3600_000);
    clerk.fails = false;
    const result = await runUnderagePurge();
    expect(result.failed).toBe(0);
    expect(await db.select().from(users).where(eq(users.clerkId, retry))).toEqual([]);
    expect(await checkUnderageErasureHealth()).toMatchObject({ status: "ok", pendingCount: 0 });
  });
  it("auth sync rejects and deletes a re-signup on the same email even with a different birthday", async () => {
    clerk.actor = `${child}-new-signup`;
    clerk.alias = email(child).toUpperCase();
    const response = await fetch(`${base}/api/auth/sync`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "New signup", dateOfBirth: "1990-01-01" }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      code: "AGE_UNDER_13", error: "You must be at least 13 to use Brandthread.",
    });
    expect(clerk.deleted).toContain(clerk.actor);
    expect(await db.select().from(users).where(eq(users.clerkId, clerk.actor))).toEqual([]);
    clerk.alias = "";
  });
  it("expires the block at 30 days without retaining the original address", async () => {
    await db.execute(sql`UPDATE underage_email_blocks SET blocked_at = now() - interval '30 days'
      WHERE email_hash = ${underageEmailHash(email(child))}`);
    expect(await isUnderageEmailBlocked(email(child))).toBe(false);
    await runUnderagePurge();
    expect(await db.select().from(underageEmailBlocks).where(eq(underageEmailBlocks.emailHash, underageEmailHash(email(child))))).toEqual([]);
  });
});

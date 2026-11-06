import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { db, users, adminAuditLog } from "@workspace/db";
import { eq, inArray, sql } from "drizzle-orm";

vi.mock("../../middlewares/requireAuth", () => ({
  requireAuth: (req: any, res: any, next: any) => {
    req.clerkUserId = req.header("x-test-user");
    if (!req.clerkUserId) return res.sendStatus(401);
    next();
  },
}));
const { default: flags } = await import("../feature-flags");
const { default: release, consumeBuyerAddressListFailure } = await import("../release-test-control");
const tag = randomBytes(5).toString("hex");
const admin = `flag-admin-${tag}`, moderator = `flag-mod-${tag}`, suspended = `flag-suspended-${tag}`;
const key = `safety${tag}`;
let server: Server, base: string;
beforeAll(async () => {
  await db.insert(users).values([
    { clerkId: admin, name: "Admin", email: `${admin}@example.test`, role: "admin" },
    { clerkId: moderator, name: "Moderator", email: `${moderator}@example.test`, role: "moderator" },
    { clerkId: suspended, name: "Suspended", email: `${suspended}@example.test`, role: "admin", suspendedAt: new Date() },
  ]);
  const app = express(); app.use(express.json()); app.use("/flags", flags); app.use("/release", release);
  server = app.listen(0); await new Promise<void>(r => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  await db.execute(sql`DELETE FROM feature_flags WHERE key = ${key}`);
  await db.delete(users).where(inArray(users.clerkId, [admin, moderator, suspended]));
  await new Promise<void>(r => server.close(() => r()));
});
const put = (id?: string) => fetch(`${base}/flags/${key}`, {
  method: "PUT", headers: { "content-type": "application/json", ...(id ? { "x-test-user": id } : {}) },
  body: JSON.stringify({ enabled: true }),
});
describe("feature flag administration", () => {
  it("rejects anonymous, moderator, and suspended admin changes", async () => {
    expect((await put()).status).toBe(401);
    expect((await put(moderator)).status).toBe(403);
    expect((await put(suspended)).status).toBe(403);
  });
  it("records the actor and flag change in the append-only audit", async () => {
    expect((await put(admin)).status).toBe(200);
    const rows = await db.select().from(adminAuditLog).where(eq(adminAuditLog.targetId, key));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorClerkId: admin, action: "feature_flag.update", metadata: { enabled: true } });
    expect((await fetch(`${base}/flags`)).status).toBe(200);
  });
});
describe("release cleanup boundaries", () => {
  it("is conditionally unmounted and also refuses production requests", async () => {
    const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    expect(source).toContain('if (process.env.NODE_ENV !== "production") {\n  router.use("/release-test-control", releaseTestControlRouter);');
    vi.stubEnv("NODE_ENV", "production"); vi.stubEnv("RELEASE_TEST_CONTROL_TOKEN", "fixture-only");
    const r = await fetch(`${base}/release/buyer-addresses/cleanup`, {
      method: "POST", headers: { "content-type": "application/json", "x-release-test-control-token": "fixture-only" },
      body: JSON.stringify({ buyerId: "release_test_safe" }),
    });
    expect(r.status).toBe(404);
    expect(await consumeBuyerAddressListFailure("release_test_safe")).toBe(false);
    expect(await consumeBuyerAddressListFailure(admin)).toBe(false);
  });
  it.each(["prepare", "arm-failure", "cleanup"])("rejects real-account identifiers for %s", async path => {
    vi.stubEnv("RELEASE_TEST_CONTROL_TOKEN", "fixture-only");
    const r = await fetch(`${base}/release/buyer-addresses/${path}`, {
      method: "POST", headers: { "content-type": "application/json", "x-release-test-control-token": "fixture-only" },
      body: JSON.stringify({ buyerId: admin, email: "fixture@example.test", labels: ["Test"] }),
    });
    expect(r.status).toBe(400);
    expect(await db.select().from(users).where(eq(users.clerkId, admin))).toHaveLength(1);
  });
});

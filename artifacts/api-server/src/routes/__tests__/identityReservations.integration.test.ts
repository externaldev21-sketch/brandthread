import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { eq, inArray } from "drizzle-orm";
import { db, publicIdentityApprovals, users } from "@workspace/db";
import router from "../admin/identityReservations";
import { requireAdmin } from "../admin/guard";
import { validateApprovedHandle, validateApprovedSubdomain } from "../../lib/publicIdentityApproval";

const prefix = `identity-${randomUUID()}`;
const admin = `${prefix}-admin`, owner = `${prefix}-owner`, other = `${prefix}-other`;
let server: Server;
let base: string;
async function request(method: string, path: string, as: string, body?: unknown) {
  const response = await fetch(`${base}${path}`, {
    method, headers: { "Content-Type": "application/json", "x-test-user": as },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() as any };
}
const grant = { ownerId: owner, surface: "username", identity: "nike" };
beforeAll(async () => {
  await db.insert(users).values([
    { clerkId: admin, email: `${admin}@test.invalid`, name: "Admin", role: "admin" },
    { clerkId: owner, email: `${owner}@test.invalid`, name: "Owner", username: "securityteam" },
    { clerkId: other, email: `${other}@test.invalid`, name: "Other" },
  ]);
  const app = express();
  app.use(express.json(), (req: any, _res, next) => {
    req.clerkUserId = req.header("x-test-user");
    req.log = { error: () => {} };
    next();
  }, requireAdmin, router);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.on("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  await db.delete(publicIdentityApprovals).where(eq(publicIdentityApprovals.ownerId, owner));
  await db.delete(users).where(inArray(users.clerkId, [admin, owner, other]));
});

describe("admin-only public brand identity approvals", () => {
  it("rejects unsigned and ordinary users, even with a forged approval field", async () => {
    expect((await request("POST", "/approvals", "", grant)).status).toBe(401);
    expect((await request("POST", "/approvals", owner, { ...grant, brandApproved: true })).status).toBe(403);
    expect((await validateApprovedHandle(owner, "nike")).problem?.code).toBe("APPROVAL_REQUIRED");
  });
  it("grants only the exact account/name/surface and records the actor", async () => {
    expect((await request("POST", "/approvals", admin, grant)).status).toBe(200);
    expect((await validateApprovedHandle(owner, "@NIKE")).problem).toBeNull();
    expect((await validateApprovedHandle(other, "nike")).problem?.code).toBe("APPROVAL_REQUIRED");
    expect((await validateApprovedHandle(owner, "nike_store")).problem?.code).toBe("APPROVAL_REQUIRED");
    expect((await validateApprovedSubdomain(owner, "nike")).ok).toBe(false);
    const [saved] = await db.select().from(publicIdentityApprovals).where(eq(publicIdentityApprovals.ownerId, owner));
    expect(saved?.approvedBy).toBe(admin);
  });
  it("grants a subdomain separately and supports revocation", async () => {
    expect((await request("POST", "/approvals", admin, { ...grant, surface: "subdomain" })).status).toBe(200);
    expect((await validateApprovedSubdomain(owner, "nike")).ok).toBe(true);
    expect((await request("DELETE", "/approvals", admin, grant)).status).toBe(200);
    expect((await validateApprovedHandle(owner, "nike")).problem?.code).toBe("APPROVAL_REQUIRED");
  });
  it("cannot approve platform or impersonation names", async () => {
    for (const identity of ["brandthread", "officialnike", "adminteam", "supportteam"]) {
      expect((await request("POST", "/approvals", admin, { ...grant, identity })).status).toBe(400);
    }
  });
  it("audits existing conflicts without modifying their identity", async () => {
    const audit = await request("GET", "/audit", admin);
    expect(audit.status).toBe(200);
    expect(audit.body.matches).toContainEqual(expect.objectContaining({ ownerId: owner, identity: "securityteam", reason: "reserved" }));
    const [saved] = await db.select({ username: users.username }).from(users).where(eq(users.clerkId, owner));
    expect(saved?.username).toBe("securityteam");
  });
});

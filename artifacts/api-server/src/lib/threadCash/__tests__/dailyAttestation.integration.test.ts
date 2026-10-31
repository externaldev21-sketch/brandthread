/** Real Express + DB + wallet, with provider cryptography explicitly mocked.
 * Real malformed-provider rejection is covered in attestationProviders.test.
 * This is not evidence of a signed-device Apple/Google round trip. */
import { randomUUID } from "node:crypto";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db, threadCashHeartbeats } from "@workspace/db";
import { eq, sql } from "drizzle-orm";
import { allowThreadCashRewards, seedRewardsGmv } from "../../../testUtils/threadCashRewards";
import { getBalanceCents } from "../wallet";
vi.mock("node-app-attest", () => ({
  verifyAttestation: vi.fn((p: any) => {
    if (p.attestation.toString() !== "test-attestation" || p.allowDevelopmentEnvironment !== false || p.bundleIdentifier !== "com.brandthread.mobile") throw new Error("invalid");
    return { keyId: p.keyId, publicKey: "test-public-key" };
  }),
  verifyAssertion: vi.fn((p: any) => {
    const signCount = Number(p.assertion.toString());
    if (!Number.isFinite(signCount) || p.publicKey !== "test-public-key" || signCount <= p.signCount) throw new Error("invalid");
    return { signCount };
  }),
}));
vi.mock("../../../middlewares/requireAuth", () => ({
  requireAuth: (req: any, res: any, next: any) => {
    req.clerkUserId = req.headers["x-test-user"];
    if (!req.clerkUserId) { res.status(401).json({ error: "Sign in" }); return; }
    next();
  },
}));
let server: Server, base: string, restore: () => void, clock: number;
beforeAll(async () => {
  vi.stubEnv("APPLE_TEAM_ID", "TESTTEAM");
  restore = allowThreadCashRewards();
  const app = express(); app.use(express.json());
  app.use("/tc", (await import("../../../routes/thread-cash")).default);
  app.use((e: any, _req: any, res: any, _next: any) => res.status(500).json({ error: e.message }));
  await new Promise<void>(resolve => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/tc`;
});
afterAll(async () => { restore(); vi.unstubAllEnvs(); await new Promise<void>(r => server.close(() => r())); });
beforeEach(async () => { clock = Date.now(); vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(clock); await seedRewardsGmv(); });
afterEach(() => vi.useRealTimers());
async function post(user: string, path: string, body: any) {
  const response = await fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "x-test-user": user }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}
async function register(user = `tc-attest-${randomUUID()}`) {
  const challenge = await post(user, "/daily/attestation/challenge", { action: "register", platform: "ios" });
  expect(challenge.status).toBe(200);
  const keyId = randomUUID();
  const proof = { platform: "ios", installId: challenge.body.installId, challengeId: challenge.body.challengeId, keyId, attestation: Buffer.from("test-attestation").toString("base64") };
  expect((await post(user, "/daily/attestation/register", proof)).status).toBe(200);
  return { user, keyId, installId: proof.installId, counter: 0, proof };
}
async function proofFor(device: Awaited<ReturnType<typeof register>>, action: "heartbeat" | "claim") {
  const challenge = await post(device.user, "/daily/attestation/challenge", { platform: "ios", installId: device.installId, action });
  expect(challenge.status).toBe(200);
  return { platform: "ios", installId: device.installId, keyId: device.keyId, challengeId: challenge.body.challengeId, assertion: Buffer.from(String(++device.counter)).toString("base64") };
}
const advance = (ms: number) => { clock += ms; vi.setSystemTime(clock); };
describe("daily reward attestation boundary", () => {
  it("rejects scripted legacy pings, arbitrary ids, activeSeconds and the retired check-in endpoint", async () => {
    const user = `tc-script-${randomUUID()}`;
    expect((await post(user, "/daily/heartbeat", { activeSeconds: 999999 })).status).toBe(403);
    expect((await post(user, "/daily/claim", { timezone: "UTC", deviceId: randomUUID(), activeSeconds: 999999 })).status).toBe(403);
    expect((await post(user, "/check-in", { deviceId: randomUUID() })).status).toBe(410);
    expect(await getBalanceCents(db, user)).toBe(0);
  });
  it("binds challenge to account, action and install, and consumes it once", async () => {
    const device = await register();
    const proof = await proofFor(device, "heartbeat");
    expect((await post(`other-${randomUUID()}`, "/daily/heartbeat", { proof })).status).toBe(403);
    expect((await post(device.user, "/daily/claim", { proof, timezone: "UTC" })).status).toBe(403);
    expect((await post(device.user, "/daily/heartbeat", { proof: { ...proof, installId: randomUUID() } })).status).toBe(403);
    expect((await post(device.user, "/daily/heartbeat", { proof })).status).toBe(200);
    expect((await post(device.user, "/daily/heartbeat", { proof })).status).toBe(403);
  });
  it("does not count six freshly signed pings sent in one second", async () => {
    const device = await register();
    for (let i = 0; i < 6; i++) {
      const proof = await proofFor(device, "heartbeat");
      expect((await post(device.user, "/daily/heartbeat", { proof, activeSeconds: 999999 })).body.activeSeconds).toBe(0);
    }
    const proof = await proofFor(device, "claim");
    const claim = await post(device.user, "/daily/claim", { timezone: "UTC", proof, activeSeconds: 999999 });
    expect(claim.body.code).toBe("THREAD_CASH_NOT_ENOUGH_ACTIVE_TIME");
    const [row] = await db.select().from(threadCashHeartbeats).where(eq(threadCashHeartbeats.buyerId, device.user));
    expect(row.heartbeatCount).toBe(1);
  });
  it("accepts seven actual server-observed minutes with fresh proofs and no activeSeconds", async () => {
    const device = await register();
    for (let i = 0; i <= 7; i++) {
      if (i) advance(60_000);
      const result = await post(device.user, "/daily/heartbeat", { proof: await proofFor(device, "heartbeat") });
      expect(result.status).toBe(200);
      expect(result.body.activeSeconds).toBe(i * 60);
    }
    const result = await post(device.user, "/daily/claim", { timezone: "UTC", proof: await proofFor(device, "claim") });
    expect(result.status).toBe(200);
    expect(result.body.earnedCents).toBeGreaterThan(0);
    expect(await getBalanceCents(db, device.user)).toBe(result.body.earnedCents + result.body.streakBonusCents);
  });
  it("rejects stale challenges, revoked installs and assertion counter replay", async () => {
    const device = await register();
    const expired = await proofFor(device, "heartbeat");
    advance(121_000);
    expect((await post(device.user, "/daily/heartbeat", { proof: expired })).status).toBe(403);
    const valid = await proofFor(device, "heartbeat");
    expect((await post(device.user, "/daily/heartbeat", { proof: valid })).status).toBe(200);
    const replay = await proofFor(device, "heartbeat");
    replay.assertion = valid.assertion;
    expect((await post(device.user, "/daily/heartbeat", { proof: replay })).status).toBe(403);
    await db.execute(sql`UPDATE thread_cash_installs SET revoked_at = now() WHERE id = ${device.installId}::uuid`);
    expect((await post(device.user, "/daily/attestation/challenge", { platform: "ios", action: "heartbeat", installId: device.installId })).status).toBe(403);
  });
});

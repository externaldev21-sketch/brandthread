/**
 * Password reset (Resend-backed, Clerk-settled) integration coverage.
 *
 * Real DB rows for `password_reset_codes`; Clerk and the mailer are mocked
 * only at the boundary. Covers: unknown-email non-leak, MAIL_NOT_CONFIGURED,
 * wrong code, expired code, single-use, and the happy path through to the
 * Clerk password update.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import crypto from "node:crypto";
import { db, passwordResetCodes } from "@workspace/db";
import { eq, sql } from "drizzle-orm";

const suffix = crypto.randomBytes(6).toString("hex");
const email = `password-reset-${suffix}@test.local`;
const clerkUserId = `password-reset-test-${suffix}`;

const state = vi.hoisted(() => ({
  mailerConfigured: true,
  lastSentCode: "",
  sendCalls: [] as Array<{ to: string; code: string }>,
  updateUserCalls: [] as Array<{ userId: string; password: string; signOutOfOtherSessions?: boolean }>,
  failUpdate: false,
  policyError: null as string | null,
}));

vi.mock("../../lib/mailer", () => ({
  isMailerConfigured: () => state.mailerConfigured,
  sendPasswordResetEmail: vi.fn(async (options: { to: string; code: string }) => {
    state.lastSentCode = options.code;
    state.sendCalls.push(options);
    return true;
  }),
  sendVerifyEmailEmail: vi.fn(async () => true),
}));

vi.mock("@clerk/express", () => ({
  getAuth: () => ({ userId: null, sessionId: null }),
  clerkClient: {
    users: {
      getUserList: vi.fn(async ({ emailAddress }: { emailAddress: string[] }) => {
        const wanted = emailAddress[0];
        return { data: wanted === email ? [{ id: clerkUserId }] : [] };
      }),
      updateUser: vi.fn(async (userId: string, options: { password: string; signOutOfOtherSessions?: boolean }) => {
        if (state.policyError) throw { errors: [{ code: state.policyError, message: "Rejected by password policy" }] };
        if (state.failUpdate) throw new Error("Simulated Clerk outage");
        state.updateUserCalls.push({ userId, ...options });
        return { id: userId };
      }),
    },
  },
}));

let server: Server;
let base = "";

async function requestReset(body: unknown) {
  const response = await fetch(`${base}/api/auth/password-reset/request`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

async function confirmReset(body: unknown) {
  const response = await fetch(`${base}/api/auth/password-reset/confirm`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

beforeAll(async () => {
  // The "authentication" rate-limit bucket is real, DB-backed, and keyed by
  // IP for these unauthenticated routes. Clear it first so a re-run within
  // the same 10-minute window (or a prior test file that also hit /auth/*)
  // never starts this file already partway to the limit.
  await db.execute(sql`DELETE FROM rate_limit_buckets WHERE bucket_key LIKE 'authentication:%'`);
  await db.execute(sql`DELETE FROM rate_limit_buckets WHERE bucket_key LIKE 'password-reset-email:%'`);

  const { default: authRouter } = await import("../auth");
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    req.log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
    next();
  });
  app.use("/api/auth", authRouter);

  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await db.delete(passwordResetCodes).where(eq(passwordResetCodes.email, email));
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(async () => {
  await db.delete(passwordResetCodes).where(eq(passwordResetCodes.email, email));
  await db.execute(sql`DELETE FROM rate_limit_buckets WHERE bucket_key LIKE 'authentication:%'`);
  await db.execute(sql`DELETE FROM rate_limit_buckets WHERE bucket_key LIKE 'password-reset-email:%'`);
  state.mailerConfigured = true;
  state.lastSentCode = "";
  state.sendCalls = [];
  state.updateUserCalls = [];
  state.failUpdate = false;
  state.policyError = null;
});

describe("POST /api/auth/password-reset/request", () => {
  it("silently limits one email to three codes per rolling 15 minutes", async () => {
    const results: Array<{ status: number; body: Record<string, unknown> }> = [];
    for (let n = 0; n < 5; n++) results.push(await requestReset({ email }));
    expect(results.every(result => result.status === 200)).toBe(true);
    expect(results.every(result => JSON.stringify(result.body) === JSON.stringify(results[0].body))).toBe(true);
    expect(state.sendCalls).toHaveLength(3);
    expect(await db.select().from(passwordResetCodes).where(eq(passwordResetCodes.email, email))).toHaveLength(3);
  });
  it("expires excess legacy active codes before issuing another code", async () => {
    await db.insert(passwordResetCodes).values(Array.from({ length: 4 }, (_, index) => ({
      email, clerkId: clerkUserId, codeHash: `legacy-${index}`,
      createdAt: new Date(Date.now() - 16 * 60_000 - index * 1000),
      expiresAt: new Date(Date.now() + 60_000),
    })));
    await requestReset({ email });
    const rows = await db.select().from(passwordResetCodes).where(eq(passwordResetCodes.email, email));
    expect(rows.filter(row => !row.usedAt && row.expiresAt > new Date())).toHaveLength(3);
    expect(state.sendCalls).toHaveLength(1);
  });
  it("also caps legacy active codes when the rolling issuance limit is already reached", async () => {
    await db.insert(passwordResetCodes).values(Array.from({ length: 4 }, (_, index) => ({
      email, clerkId: clerkUserId, codeHash: `recent-legacy-${index}`,
      createdAt: new Date(Date.now() - 10_000 - index * 1000), expiresAt: new Date(Date.now() + 60_000),
    })));
    expect((await requestReset({ email })).status).toBe(200);
    expect(state.sendCalls).toHaveLength(0);
    const rows = await db.select().from(passwordResetCodes).where(eq(passwordResetCodes.email, email));
    expect(rows.filter(row => !row.usedAt && row.expiresAt > new Date())).toHaveLength(3);
  });
  it.each([
    ["form_password_pwned", "data breach"],
    ["form_password_not_strong_enough", "stronger password"],
    ["form_password_strength_insufficient", "stronger password"],
    ["form_password_length_too_short", "8 characters"],
    ["form_password_size_in_bytes_exceeded", "too long"],
    ["form_password_custom_policy", "Rejected by password policy"],
  ])("maps %s to a correctable 400 without consuming codes or guess attempts", async (code, message) => {
    await requestReset({ email });
    const validCode = state.lastSentCode;
    const wrongCode = validCode === "111111" ? "222222" : "111111";
    for (let i = 0; i < 4; i++) {
      expect((await confirmReset({ email, code: wrongCode, newPassword: "a-new-password" })).body.code).toBe("INVALID_CODE");
    }
    state.policyError = code;
    for (let i = 0; i < 6; i++) {
      const result = await confirmReset({ email, code: validCode, newPassword: "a-new-password" });
      expect(result.status).toBe(400);
      expect(result.body.code).toBe("PASSWORD_REJECTED");
      expect(result.body.error).toContain(message);
    }
    const [row] = await db.select().from(passwordResetCodes).where(eq(passwordResetCodes.email, email));
    expect(row.usedAt).toBeNull();
    const budget = await db.execute(sql`SELECT request_count FROM rate_limit_buckets WHERE bucket_key = ${`password-reset-attempt:${row.id}`}`);
    expect(Number(budget.rows[0]?.request_count)).toBe(4);
    state.policyError = null;
    expect((await confirmReset({ email, code: validCode, newPassword: "a-different-password" })).status).toBe(200);
    expect(state.updateUserCalls).toHaveLength(1);
    expect(state.updateUserCalls[0]).toMatchObject({ signOutOfOtherSessions: true });
  });
  it("responds with the same generic success shape for an unknown email", async () => {
    const result = await requestReset({ email: `nobody-${suffix}@test.local` });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ ok: true });
    expect(state.sendCalls).toHaveLength(0);
  });

  it("returns a typed MAIL_NOT_CONFIGURED error and never claims an email was sent", async () => {
    state.mailerConfigured = false;
    const result = await requestReset({ email });
    expect(result.status).toBe(422);
    expect(result.body.code).toBe("MAIL_NOT_CONFIGURED");
    expect(state.sendCalls).toHaveLength(0);
  });

  it("issues and emails a hashed, single-use code for a known account", async () => {
    const result = await requestReset({ email });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ ok: true });
    expect(state.sendCalls).toHaveLength(1);
    expect(state.lastSentCode).toMatch(/^\d{6}$/);

    const [row] = await db.select().from(passwordResetCodes).where(eq(passwordResetCodes.email, email));
    expect(row).toBeTruthy();
    expect(row.codeHash).not.toBe(state.lastSentCode);
    expect(row.codeHash).toBe(crypto.createHash("sha256").update(state.lastSentCode).digest("hex"));
    expect(row.usedAt).toBeNull();
  });
});

describe("POST /api/auth/password-reset/confirm", () => {
  it("accepts the older code after resending and consumes every code for that email", async () => {
    await requestReset({ email });
    const older = state.lastSentCode;
    await requestReset({ email });
    const newer = state.lastSentCode;
    const result = await confirmReset({ email, code: older, newPassword: "older-code-password" });
    expect(result.status).toBe(200);
    const rows = await db.select().from(passwordResetCodes).where(eq(passwordResetCodes.email, email));
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.usedAt !== null)).toBe(true);
    expect((await confirmReset({ email, code: newer, newPassword: "do-not-reset-again" })).body.code).toBe("INVALID_CODE");
    expect(state.updateUserCalls).toHaveLength(1);
  });

  it("accepts the newest code too and invalidates its older siblings", async () => {
    await requestReset({ email });
    const older = state.lastSentCode;
    await requestReset({ email });
    expect((await confirmReset({ email, code: state.lastSentCode, newPassword: "newest-code-password" })).status).toBe(200);
    expect((await confirmReset({ email, code: older, newPassword: "do-not-reset-again" })).status).toBe(400);
    expect(state.updateUserCalls).toHaveLength(1);
  });

  it("reports an older expired code as expired even while a fresh code is available", async () => {
    await requestReset({ email });
    const older = state.lastSentCode;
    await db.update(passwordResetCodes).set({ expiresAt: new Date(Date.now() - 1) }).where(eq(passwordResetCodes.email, email));
    // Ensure distinct codes rather than depending on random six-digit draws.
    await db.insert(passwordResetCodes).values({
      email, clerkId: clerkUserId,
      codeHash: crypto.createHash("sha256").update(older === "123456" ? "654321" : "123456").digest("hex"),
      expiresAt: new Date(Date.now() + 15 * 60_000),
    });
    const result = await confirmReset({ email, code: older, newPassword: "a-new-password" });
    expect(result.body.code).toBe("CODE_EXPIRED");
    expect(state.updateUserCalls).toHaveLength(0);
  });

  it("enforces the 15-minute issue window even if expiresAt is incorrectly later", async () => {
    await requestReset({ email });
    await db.update(passwordResetCodes).set({
      createdAt: new Date(Date.now() - 16 * 60_000), expiresAt: new Date(Date.now() + 60_000),
    }).where(eq(passwordResetCodes.email, email));
    expect((await confirmReset({ email, code: state.lastSentCode, newPassword: "a-new-password" })).body.code).toBe("CODE_EXPIRED");
    expect(state.updateUserCalls).toHaveLength(0);
  });

  it("keeps per-code attempt limits after a resend without exhausting the fresh code", async () => {
    await requestReset({ email });
    const older = state.lastSentCode;
    const [olderRow] = await db.select().from(passwordResetCodes).where(eq(passwordResetCodes.email, email));
    const wrong = older === "111111" ? "222222" : "111111";
    for (let i = 0; i < 5; i++) {
      expect((await confirmReset({ email, code: wrong, newPassword: "a-new-password" })).body.code).toBe("INVALID_CODE");
    }
    await requestReset({ email });
    // Force a distinct fresh code so the test is not probabilistic.
    const fresh = older === "333333" ? "444444" : "333333";
    const rows = await db.select().from(passwordResetCodes).where(eq(passwordResetCodes.email, email));
    const latest = rows.find((row) => row.id !== olderRow.id)!;
    await db.update(passwordResetCodes).set({ codeHash: crypto.createHash("sha256").update(fresh).digest("hex") }).where(eq(passwordResetCodes.id, latest.id));
    expect((await confirmReset({ email, code: older, newPassword: "a-new-password" })).body.code).toBe("TOO_MANY_ATTEMPTS");
    expect((await confirmReset({ email, code: fresh, newPassword: "a-new-password" })).status).toBe(200);
  });

  it("charges wrong guesses against all active codes, not just the latest", async () => {
    await requestReset({ email });
    const older = state.lastSentCode;
    await requestReset({ email });
    const wrong = ["111111", "222222", "333333"].find((code) => !state.sendCalls.some((sent) => sent.code === code))!;
    for (let i = 0; i < 5; i++) await confirmReset({ email, code: wrong, newPassword: "a-new-password" });
    expect((await confirmReset({ email, code: older, newPassword: "a-new-password" })).body.code).toBe("TOO_MANY_ATTEMPTS");
    expect(state.updateUserCalls).toHaveLength(0);
  });

  it("allows only one concurrent completion even using two different valid codes", async () => {
    await requestReset({ email });
    const older = state.lastSentCode;
    await requestReset({ email });
    const results = await Promise.all([older, state.lastSentCode].map((code) =>
      confirmReset({ email, code, newPassword: "one-concurrent-password" })));
    expect(results.map((result) => result.status).sort()).toEqual([200, 400]);
    expect(state.updateUserCalls).toHaveLength(1);
  });

  it("does not consume codes when Clerk fails to change the password", async () => {
    await requestReset({ email });
    const code = state.lastSentCode;
    state.failUpdate = true;
    expect((await confirmReset({ email, code, newPassword: "a-new-password" })).status).toBe(502);
    const rows = await db.select().from(passwordResetCodes).where(eq(passwordResetCodes.email, email));
    expect(rows.every((row) => row.usedAt === null)).toBe(true);
    state.failUpdate = false;
    expect((await confirmReset({ email, code, newPassword: "a-new-password" })).status).toBe(200);
  });

  it("rejects a wrong code", async () => {
    await requestReset({ email });
    const wrongCode = state.lastSentCode === "111111" ? "222222" : "111111";
    const result = await confirmReset({ email, code: wrongCode, newPassword: "a-new-password" });
    expect(result.status).toBe(400);
    expect(result.body.code).toBe("INVALID_CODE");
    expect(state.updateUserCalls).toHaveLength(0);
  });

  it("rejects an expired code", async () => {
    await requestReset({ email });
    await db.update(passwordResetCodes)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(passwordResetCodes.email, email));

    const result = await confirmReset({ email, code: state.lastSentCode, newPassword: "a-new-password" });
    expect(result.status).toBe(400);
    expect(result.body.code).toBe("CODE_EXPIRED");
    expect(state.updateUserCalls).toHaveLength(0);
  });

  it("rejects weak passwords before touching the code", async () => {
    await requestReset({ email });
    const result = await confirmReset({ email, code: state.lastSentCode, newPassword: "short" });
    expect(result.status).toBe(400);
    expect(result.body.code).toBe("WEAK_PASSWORD");
    expect(state.updateUserCalls).toHaveLength(0);
  });

  it("resets the password through Clerk on the happy path, then rejects reuse of the same code", async () => {
    await requestReset({ email });
    const code = state.lastSentCode;

    const success = await confirmReset({ email, code, newPassword: "a-brand-new-password" });
    expect(success.status).toBe(200);
    expect(success.body).toEqual({ ok: true });
    expect(state.updateUserCalls).toEqual([{ userId: clerkUserId, password: "a-brand-new-password", signOutOfOtherSessions: true }]);

    const reuse = await confirmReset({ email, code, newPassword: "yet-another-password" });
    expect(reuse.status).toBe(400);
    expect(reuse.body.code).toBe("INVALID_CODE");
    expect(state.updateUserCalls).toHaveLength(1);
  });
});

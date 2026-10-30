/** Exercise the real login route and reauth verifier without deleting real accounts. */
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  factorVerificationAge: null as [number, number] | null,
  sessionId: null as string | null,
  sessionCreatedAt: 0,
  authThrows: false,
  passwordEnabled: false,
  provider: "oauth_apple",
  scheduled: [] as string[],
}));
const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  revokeAllSessions: vi.fn(async () => 0),
}));

vi.mock("@clerk/express", () => ({
  getAuth: () => {
    if (state.authThrows) throw new Error("missing Clerk context");
    return { factorVerificationAge: state.factorVerificationAge, sessionId: state.sessionId };
  },
  clerkClient: {
    users: {
      getUser: async () => ({
        passwordEnabled: state.passwordEnabled,
        externalAccounts: [{ provider: state.provider, providerUserId: "provider-sub" }],
      }),
    },
    sessions: { getSession: mocks.getSession },
  },
}));
vi.mock("@workspace/db", async () => {
  const schema = await import("@workspace/db/schema");
  return { ...schema, db: {} };
});
vi.mock("../../lib/accountDeletion", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/accountDeletion")>(),
  getDeletionBlockers: async () => [],
  scheduleAccountDeletion: async (id: string) => {
    state.scheduled.push(id);
    return new Date("2027-01-01T00:00:00Z");
  },
  revokeAllSessions: mocks.revokeAllSessions,
}));
vi.mock("../../lib/accountProfiles", () => ({
  groupProfiles: async () => ({
    login: "login-user",
    profiles: [
      { profileClerkId: "login-user", deletedAt: null },
      { profileClerkId: "seller-profile", deletedAt: null },
    ],
  }),
}));
vi.mock("../../lib/mailer", () => ({
  isMailerConfigured: () => false,
  sendAccountDeletionCodeEmail: vi.fn(),
}));
vi.mock("../../lib/appleSignInRevoke", () => ({ revokeAppleSignInAfterDeletion: vi.fn(async () => {}) }));
vi.mock("../../middlewares/requireAuth", () => ({
  requireAuth: (req: any, _res: any, next: any) => { req.clerkUserId = "login-user"; next(); },
}));
vi.mock("../../middlewares/rateLimit", () => ({
  rateLimit: () => (_req: any, _res: any, next: any) => next(),
}));

import accountsRouter from "../accounts";

let server: Server;
let base: string;
beforeAll(() => {
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    req.log = { warn: vi.fn(), error: vi.fn() };
    next();
  });
  app.use("/api/accounts", accountsRouter);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server?.close(); });
beforeEach(() => {
  Object.assign(state, {
    factorVerificationAge: null, sessionId: null, sessionCreatedAt: 0,
    authThrows: false, passwordEnabled: false, provider: "oauth_apple", scheduled: [],
  });
  vi.clearAllMocks();
  mocks.getSession.mockImplementation(async () => ({ createdAt: state.sessionCreatedAt }));
});
async function deleteLogin(extra: Record<string, unknown> = {}) {
  return fetch(`${base}/api/accounts/login`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirmation: "DELETE", ...extra }),
  });
}

describe("password-less login deletion reauthentication", () => {
  it.each(["oauth_apple", "oauth_google"])("accepts recent factor verification for %s without email delivery", async (provider) => {
    state.provider = provider;
    state.factorVerificationAge = [2, -1];
    const response = await deleteLogin();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, profiles: 2 });
    expect(state.scheduled).toEqual(["login-user", "seller-profile"]);
    expect(mocks.revokeAllSessions).toHaveBeenCalledTimes(2);
  });

  it("accepts a recent trusted session when factor ages are absent", async () => {
    state.sessionId = "session-recent";
    state.sessionCreatedAt = Date.now() - 60_000;
    expect((await deleteLogin()).status).toBe(200);
    expect(mocks.getSession).toHaveBeenCalledWith("session-recent");
  });

  it.each(["missing", "stale", "unavailable", "body-only"])("rejects %s proof without scheduling any profile", async (proof) => {
    if (proof === "stale") {
      state.factorVerificationAge = [11, -1];
      state.sessionId = "session-stale";
      state.sessionCreatedAt = Date.now() - 30 * 60_000;
    }
    if (proof === "unavailable") state.authThrows = true;
    const body = proof === "body-only" ? { factorVerificationAge: [0, -1], sessionId: "forged" } : {};
    const response = await deleteLogin(body);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: "REAUTH_REQUIRED" });
    expect(state.scheduled).toEqual([]);
    expect(mocks.revokeAllSessions).not.toHaveBeenCalled();
  });

  it("still requires a password for a password-enabled account", async () => {
    state.passwordEnabled = true;
    state.factorVerificationAge = [0, -1];
    expect((await deleteLogin()).status).toBe(401);
    expect(state.scheduled).toEqual([]);
  });
});

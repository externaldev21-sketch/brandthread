import { beforeEach, describe, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({
  userId: "child" as string | null,
  user: null as null | { ageBand: string | null; blockedAt?: Date; deletedAt?: Date },
  fails: false,
}));
vi.mock("@clerk/express", () => ({ getAuth: () => ({ userId: h.userId }) }));
vi.mock("@workspace/db", () => ({
  users: { clerkId: "clerk_id" },
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => {
    if (h.fails) throw new Error("database unavailable");
    return h.user ? [h.user] : [];
  } }) }) }) },
}));
vi.mock("../lib/underagePrivacy", () => ({ UNDER_13_MESSAGE: "You must be at least 13 to use Brandthread." }));
import { requireAgeAnswer } from "./requireAgeAnswer";

async function request(path: string, method = "GET") {
  const next = vi.fn();
  const response = { code: 0, body: null as any, status(code: number) { this.code = code; return this; }, json(body: any) { this.body = body; } };
  await requireAgeAnswer({ path, method } as any, response as any, next);
  return { next, response };
}
beforeEach(() => { h.userId = "child"; h.user = null; h.fails = false; });
describe("mandatory age answer", () => {
  it.each(["/social/feed", "/products", "/auth/onboarding/complete", "/accounts/switch", "/conversations"])(
    "blocks %s even if a client skips the birthday screen", async (path) => {
      const { next, response } = await request(path);
      expect(response.body.code).toBe("AGE_REQUIRED");
      expect(next).not.toHaveBeenCalled();
    },
  );
  it.each(["/auth/sync", "/auth/me", "/auth/age", "/auth/account", "/auth/account/deletion-check"])(
    "preserves age/bootstrap and deletion access at %s", async (path) => {
      expect((await request(path)).next).toHaveBeenCalledWith();
    },
  );
  it("rejects known underage accounts", async () => {
    h.user = { ageBand: "under_13" };
    expect((await request("/orders")).response.body.code).toBe("AGE_UNDER_13");
  });
  it.each(["13_17", "18_plus"])("accepts a verified %s account", async (ageBand) => {
    h.user = { ageBand };
    expect((await request("/social/feed")).next).toHaveBeenCalledWith();
  });
  it("never falls open when the database fails", async () => {
    h.fails = true;
    expect((await request("/social/feed")).next).toHaveBeenCalledWith(expect.any(Error));
  });
  it("does not change public unauthenticated endpoints", async () => {
    h.userId = null;
    expect((await request("/public/waitlist")).next).toHaveBeenCalledWith();
  });
  it("never requires age before whole-login deletion or public email-link erasure", async () => {
    expect((await request("/accounts/login", "DELETE")).next).toHaveBeenCalledWith();
    expect((await request("/public/account-deletion/confirm", "POST")).next).toHaveBeenCalledWith();
    expect((await request("/accounts", "GET")).next).toHaveBeenCalledWith();
    expect((await request("/accounts", "POST")).response.body.code).toBe("AGE_REQUIRED");
  });
});

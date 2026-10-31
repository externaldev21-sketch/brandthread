import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  execute: vi.fn(), info: vi.fn(), error: vi.fn(),
}));
vi.mock("@workspace/db", () => ({ db: { execute: h.execute } }));
vi.mock("./underagePrivacy", async () => {
  const { sql } = await import("drizzle-orm");
  return { pendingUnderageErasures: sql`SELECT clerk_id, queued_at, age_unknown FROM pending_test` };
});
vi.mock("./logger", () => ({ logger: { info: h.info, error: h.error } }));
import { checkUnderageErasureHealth } from "./underageErasureMonitor";

function backlog(age: number | null, count = 1, unknown = 0) {
  h.execute.mockResolvedValue({ rows: [{
    pending_count: count, unknown_age_count: unknown, oldest_age_seconds: age,
  }] });
}
beforeEach(() => { vi.clearAllMocks(); });

describe("privacy-safe underage erasure monitoring", () => {
  it.each([
    [0, "ok"], [12 * 3600 - 1, "ok"], [12 * 3600, "warning"],
    [18 * 3600 - 1, "warning"], [18 * 3600, "critical"],
    [24 * 3600 - 1, "critical"], [24 * 3600, "overdue"],
  ])("classifies an oldest age of %i seconds as %s", async (age, status) => {
    backlog(age);
    expect(await checkUnderageErasureHealth()).toMatchObject({ status, oldestAgeSeconds: age });
    expect(h.error).toHaveBeenCalledTimes(status === "ok" ? 0 : 1);
    if (status !== "ok") {
      expect(h.error.mock.calls[0][0].err).toBeInstanceOf(Error); // Sentry bridge
      expect(h.error.mock.calls[0][0].errorCode).toBe(`UNDERAGE_ERASURE_${status.toUpperCase()}`);
    }
  });

  it("emits an empty recovery heartbeat after provider recovery", async () => {
    backlog(19 * 3600, 3);
    expect((await checkUnderageErasureHealth()).status).toBe("critical");
    backlog(null, 0);
    expect(await checkUnderageErasureHealth()).toEqual({
      pendingCount: 0, unknownAgeCount: 0, oldestAgeSeconds: null, status: "ok",
    });
    expect(h.info).toHaveBeenCalledWith(expect.objectContaining({ status: "ok", pendingCount: 0 }),
      "Underage erasure monitor heartbeat");
  });

  it("treats missing legacy timestamps as urgent, never as fresh work", async () => {
    backlog(null, 1, 1);
    expect((await checkUnderageErasureHealth()).status).toBe("unknown_age");
  });

  it("never leaks provider/database payloads and recovers after database failure", async () => {
    h.execute.mockRejectedValue(new Error("name=Child email=child@example.test DOB=2020-01-01 subject=user_child"));
    expect(await checkUnderageErasureHealth()).toMatchObject({
      status: "unavailable", pendingCount: null, oldestAgeSeconds: null,
    });
    const [fields, message] = h.error.mock.calls[0];
    expect(`${JSON.stringify(fields)} ${message} ${fields.err.stack}`).not.toMatch(/child|2020-01-01|user_child/i);
    backlog(13 * 3600);
    expect((await checkUnderageErasureHealth()).status).toBe("warning");
  });

  it("bounds a stalled database check without declaring the queue healthy", async () => {
    vi.useFakeTimers();
    try {
      h.execute.mockReturnValue(new Promise(() => {}));
      const result = checkUnderageErasureHealth();
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await result).status).toBe("unavailable");
    } finally { vi.useRealTimers(); }
  });
});

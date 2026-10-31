import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  commands: [] as { text: string; params: unknown[] }[],
  blocked: false,
  unverified: false,
  queued: [] as { clerk_id: string }[],
  clerkFails: false,
  databaseFails: false,
  deleted: [] as string[],
  purged: [] as string[],
  localDeleted: [] as string[],
  profiles: ["child"],
}));
vi.mock("@clerk/express", () => ({
  clerkClient: { users: {
    getUser: async () => ({ emailAddresses: [{ emailAddress: "Child@example.test" }] }),
    deleteUser: async (id: string) => {
      if (h.clerkFails) throw Object.assign(new Error("unavailable"), { status: 503 });
      h.deleted.push(id);
    },
  } },
}));
vi.mock("./accountProfiles", () => ({ personProfileIds: async () => h.profiles }));
vi.mock("./accountDeletion", () => ({
  purgeAccount: async (id: string) => { h.purged.push(id); return true; },
}));
vi.mock("./logger", () => ({ logger: { error: vi.fn() } }));
vi.mock("@workspace/db", () => ({
  users: { clerkId: "clerk_id" },
  db: {
    execute: async (query: unknown) => {
      if (h.databaseFails) throw new Error("query params: user_child child@example.test");
      const { PgDialect } = await import("drizzle-orm/pg-core");
      const compiled = new PgDialect().sqlToQuery(query as any);
      h.commands.push({ text: compiled.sql, params: compiled.params });
      if (compiled.sql.startsWith("SELECT 1 FROM underage_email_blocks")) return { rows: h.blocked ? [{}] : [] };
      if (compiled.sql.startsWith("SELECT 1 FROM users")) return { rows: h.unverified ? [{}] : [] };
      if (compiled.sql.startsWith("SELECT clerk_id FROM (")) return { rows: h.queued };
      return { rows: [] };
    },
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ email: "child@example.test" }] }) }) }),
    update: () => ({ set: () => ({ where: async () => {} }) }),
    delete: () => ({ where: async () => { h.localDeleted.push("child"); } }),
  },
}));
import {
  blockUnderageEmails, eraseUnderageAccount, isUnderageEmailBlocked,
  mayEmailAfterAgeCheck, runUnderagePurge, underageEmailHash,
} from "./underagePrivacy";

beforeEach(() => {
  h.commands = []; h.blocked = false; h.unverified = false; h.queued = [];
  h.clerkFails = false; h.databaseFails = false; h.deleted = []; h.purged = []; h.localDeleted = [];
  h.profiles = ["child"];
});

describe("under-13 privacy", () => {
  it("normalizes email case/whitespace to a one-way SHA-256 digest", () => {
    expect(underageEmailHash(" Child@Example.test ")).toBe(underageEmailHash("child@example.test"));
    expect(underageEmailHash("child@example.test")).toMatch(/^[0-9a-f]{64}$/);
    expect(underageEmailHash("other@example.test")).not.toBe(underageEmailHash("child@example.test"));
  });
  it("persists hashes only, deduplicates aliases and never extends a live block", async () => {
    await blockUnderageEmails(["Child@example.test", "child@example.test"]);
    expect(h.commands).toHaveLength(1);
    expect(h.commands[0].params).toEqual([underageEmailHash("child@example.test")]);
    expect(h.commands[0].text).toContain("ELSE underage_email_blocks.blocked_at END");
  });
  it("only blocks addresses within 30 days, including repeat signups with a changed DOB", async () => {
    h.blocked = true;
    expect(await isUnderageEmailBlocked("child@example.test")).toBe(true);
    expect(h.commands[0].text).toContain("blocked_at > now() - interval '30 days'");
    h.blocked = false;
    expect(await isUnderageEmailBlocked("child@example.test")).toBe(false);
  });
  it("suppresses all non-auth email before age verification and to blocked emails", async () => {
    h.unverified = true;
    expect(await mayEmailAfterAgeCheck("child@example.test")).toBe(false);
    h.unverified = false; h.blocked = true;
    expect(await mayEmailAfterAgeCheck("child@example.test")).toBe(false);
    h.blocked = false;
    expect(await mayEmailAfterAgeCheck("adult@example.test")).toBe(true);
  });
  it("durably queues first, purges Brandthread, deletes Clerk, then removes the identity row", async () => {
    await eraseUnderageAccount("child");
    expect(h.commands[0].text).toContain("INSERT INTO underage_erasure_jobs");
    expect(h.purged).toEqual(["child"]);
    expect(h.deleted).toEqual(["child"]);
    expect(h.localDeleted).toHaveLength(1);
    expect(h.commands.at(-1)?.text).toContain("DELETE FROM underage_erasure_jobs");
  });
  it("deletes both profiles of a single login, rather than leaving a seller identity", async () => {
    h.profiles = ["child", "child-seller"];
    await eraseUnderageAccount("child");
    expect(h.purged).toEqual(h.profiles);
    expect(h.deleted).toEqual(h.profiles);
  });
  it("keeps durable retry state when Clerk is down, without keeping local personal data", async () => {
    h.clerkFails = true;
    await expect(eraseUnderageAccount("child")).rejects.toThrow("unavailable");
    expect(h.purged).toEqual(["child"]);
    expect(h.localDeleted).toHaveLength(0);
    expect(h.commands.some((q) => q.text.startsWith("DELETE FROM underage_erasure_jobs"))).toBe(false);
  });
  it("expires hashes and retries previously flagged accounts as well as queued failures", async () => {
    h.queued = [{ clerk_id: "child" }];
    expect(await runUnderagePurge()).toEqual({ purged: 1, failed: 0 });
    expect(h.commands[0].text).toContain("blocked_at <= now() - interval '30 days'");
    expect(h.commands[1].text).toContain("underage_blocked_at IS NOT NULL");
    expect(h.deleted).toEqual(["child"]);
  });
  it("reports a failed retry rather than treating the child as erased", async () => {
    h.queued = [{ clerk_id: "child" }]; h.clerkFails = true;
    expect(await runUnderagePurge()).toEqual({ purged: 0, failed: 1 });
    h.clerkFails = false;
    expect(await runUnderagePurge()).toEqual({ purged: 1, failed: 0 });
  });
  it("replaces database errors with a fixed safe error at the scheduler boundary", async () => {
    h.databaseFails = true;
    await expect(runUnderagePurge()).rejects.toThrow(/^Underage erasure retry unavailable$/);
    h.databaseFails = false;
    expect(await runUnderagePurge()).toEqual({ purged: 0, failed: 0 });
  });
  it("deduplicates pending subjects and keeps the oldest timestamp before applying the batch cap", async () => {
    await runUnderagePurge();
    const query = h.commands[1].text;
    expect(query).toContain("min(queued_at)");
    expect(query).toContain("GROUP BY clerk_id");
    expect(query).toContain("LIMIT 100");
  });
});

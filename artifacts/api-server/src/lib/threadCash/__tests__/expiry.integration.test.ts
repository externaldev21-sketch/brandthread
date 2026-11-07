/**
 * Thread Cash expiry against a real database (skipped without one, like every
 * *.integration.test.ts here): the job appends idempotent `expiry` entries,
 * spends are FIFO, warnings go out once, and the per-order cap is enforced.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db, notificationsFeed, threadCashConfig, threadCashEntries, threadCashExpiryWarnings, threadCashExpirySchedule, users } from "@workspace/db";
import { runThreadCashExpiry, getExpirySummary, candidateBuyers, refreshExpirySchedules } from "../expiry";
import { getBalanceCents, redeemThreadCash } from "../wallet";

const DAY = 86_400_000;
const ids: string[] = [];

async function makeBuyer(): Promise<string> {
  const clerkId = `tc-expiry-test-${crypto.randomUUID()}`;
  ids.push(clerkId);
  await db.insert(users).values({ clerkId, email: `${clerkId}@test.example`, name: "Expiry Test" });
  return clerkId;
}

async function credit(buyerId: string, amountCents: number, daysAgo: number, source = "daily_checkin", funding: "promo" | "paid" = "promo") {
  await db.insert(threadCashEntries).values({
    buyerId, amountCents, source, funding, referenceId: crypto.randomUUID(),
    createdAt: new Date(Date.now() - daysAgo * DAY),
  });
}

async function setConfig(expiryDays: number | null, maxRedemptionPerOrderCents: number | null = null) {
  await db.insert(threadCashConfig).values({ id: "default", expiryDays, maxRedemptionPerOrderCents })
    .onConflictDoUpdate({ target: threadCashConfig.id, set: { expiryDays, maxRedemptionPerOrderCents } });
}

beforeEach(() => setConfig(null));
afterEach(async () => {
  await setConfig(null);
  while (ids.length > 0) {
    const id = ids.pop()!;
    await db.delete(threadCashEntries).where(eq(threadCashEntries.buyerId, id));
    await db.delete(threadCashExpiryWarnings).where(eq(threadCashExpiryWarnings.buyerId, id));
    await db.delete(notificationsFeed).where(eq(notificationsFeed.userId, id));
    await db.delete(users).where(eq(users.clerkId, id));
  }
});

describe("thread cash expiry job", () => {
  it("does not select spent reward lots even with paid funds remaining", async () => {
    await setConfig(30);
    const buyer = await makeBuyer();
    await credit(buyer, 100, 40);
    await credit(buyer, 500, 39, "topup", "paid");
    await db.insert(threadCashEntries).values({
      buyerId: buyer, amountCents: -100, source: "redemption",
      createdAt: new Date(Date.now() - 35 * DAY),
    });
    const candidates = await candidateBuyers(null, new Date(Date.now() - 30 * DAY));
    expect(candidates).not.toContain(buyer);
    const [schedule] = await db.select().from(threadCashExpirySchedule).where(eq(threadCashExpirySchedule.buyerId, buyer));
    expect(schedule).toMatchObject({ dirty: false, nextExpiryAt: null });
    await runThreadCashExpiry();
    expect(await getBalanceCents(db, buyer)).toBe(500);
  });

  it("clears completed expiry work and wakes only when the ledger changes", async () => {
    await setConfig(30);
    const buyer = await makeBuyer();
    await credit(buyer, 100, 40);
    await runThreadCashExpiry();
    expect(await candidateBuyers(null, new Date())).not.toContain(buyer);
    const [clean] = await db.select().from(threadCashExpirySchedule).where(eq(threadCashExpirySchedule.buyerId, buyer));
    await refreshExpirySchedules();
    expect(await db.select().from(threadCashExpirySchedule).where(eq(threadCashExpirySchedule.buyerId, buyer))).toEqual([clean]);
    await credit(buyer, 25, 40);
    expect(await candidateBuyers(null, new Date())).toContain(buyer);
    await runThreadCashExpiry();
    expect(await getBalanceCents(db, buyer)).toBe(0);
  });

  it("recomputes the schedule when expiry policy changes", async () => {
    await setConfig(30);
    const buyer = await makeBuyer();
    await credit(buyer, 100, 20);
    expect(await candidateBuyers(null, new Date(Date.now() - 30 * DAY))).not.toContain(buyer);
    await setConfig(10);
    expect(await candidateBuyers(null, new Date(Date.now() - 10 * DAY))).toContain(buyer);
    await runThreadCashExpiry();
    expect(await getBalanceCents(db, buyer)).toBe(0);
  });

  it("invalidates on ledger correction and removes schedules on full erasure", async () => {
    await setConfig(30);
    const buyer = await makeBuyer();
    await credit(buyer, 100, 40);
    await refreshExpirySchedules();
    await db.update(threadCashEntries).set({ funding: "paid" }).where(eq(threadCashEntries.buyerId, buyer));
    expect(await candidateBuyers(null, new Date())).not.toContain(buyer);
    await db.delete(threadCashEntries).where(eq(threadCashEntries.buyerId, buyer));
    expect(await db.select().from(threadCashExpirySchedule).where(eq(threadCashExpirySchedule.buyerId, buyer))).toEqual([]);
  });

  it("with expiry_days unset, reward credit still expires after the policy's 90 days", async () => {
    const buyer = await makeBuyer();
    await credit(buyer, 100, 400); // lapsed under the 90-day policy
    await credit(buyer, 40, 30);   // still live
    await runThreadCashExpiry();
    expect(await getBalanceCents(db, buyer)).toBe(40);
    expect((await getExpirySummary(buyer)).expiryDays).toBe(90);
  });

  it("a row can shorten expiry but never lengthen it past the policy", async () => {
    await setConfig(365);
    expect((await getExpirySummary(await makeBuyer())).expiryDays).toBe(90);
  });

  it("never expires paid funds, but does expire a promo Live gift (no dodging expiry by gifting)", async () => {
    const seller = await makeBuyer();
    await credit(seller, 300, 400, "live_gift", "paid");
    await credit(seller, 200, 400, "live_gift", "promo");
    await runThreadCashExpiry();
    expect(await getBalanceCents(db, seller)).toBe(300);
  });

  it("expires only lapsed credit and is idempotent across runs", async () => {
    await setConfig(30);
    const buyer = await makeBuyer();
    await credit(buyer, 100, 40); // lapsed
    await credit(buyer, 50, 10);  // live
    await runThreadCashExpiry();
    await runThreadCashExpiry();
    expect(await getBalanceCents(db, buyer)).toBe(50);
    const expiries = (await db.select().from(threadCashEntries).where(eq(threadCashEntries.buyerId, buyer)))
      .filter((e) => e.source === "expiry");
    expect(expiries).toHaveLength(1);
    expect(expiries[0].amountCents).toBe(-100);
  });

  it("does not expire credit that was already spent (FIFO)", async () => {
    await setConfig(30);
    const buyer = await makeBuyer();
    await credit(buyer, 100, 40);
    // spend 100 at day 35 ago, when the credit had not yet lapsed
    await db.insert(threadCashEntries).values({
      buyerId: buyer, amountCents: -100, source: "redemption", referenceId: crypto.randomUUID(),
      createdAt: new Date(Date.now() - 35 * DAY),
    });
    await runThreadCashExpiry();
    expect(await getBalanceCents(db, buyer)).toBe(0);
    const rows = await db.select().from(threadCashEntries).where(eq(threadCashEntries.buyerId, buyer));
    expect(rows.filter((e) => e.source === "expiry")).toHaveLength(0);
  });

  it("warns once about credit lapsing within a week", async () => {
    await setConfig(30);
    const buyer = await makeBuyer();
    await credit(buyer, 100, 25); // lapses in 5 days
    const first = await runThreadCashExpiry();
    const second = await runThreadCashExpiry();
    expect(first.warned).toBeGreaterThanOrEqual(1);
    expect(second.warned).toBe(0);
    const summary = await getExpirySummary(buyer);
    expect(summary.expiringSoon.totalCents).toBe(100);
    const warnings = await db.select().from(threadCashExpiryWarnings).where(eq(threadCashExpiryWarnings.buyerId, buyer));
    expect(warnings).toHaveLength(1);
    const feed = await db.select().from(notificationsFeed).where(eq(notificationsFeed.userId, buyer));
    expect(feed.filter((n) => n.type === "thread_cash_expiring")).toHaveLength(1);
  });
});

describe("redeemThreadCash", () => {
  it("cannot spend lapsed credit even before the job has run", async () => {
    await setConfig(30);
    const buyer = await makeBuyer();
    await credit(buyer, 100, 40);
    await expect(redeemThreadCash(buyer, 50, `k-${crypto.randomUUID()}`)).rejects.toMatchObject({ code: "INSUFFICIENT_THREAD_CASH" });
  });

  it("formats warning and earned dates in the buyer's timezone with grouped dollars", async () => {
    await setConfig(30);
    const buyer = await makeBuyer();
    await db.update(users).set({ timezone: "America/Los_Angeles" }).where(eq(users.clerkId, buyer));
    const now = new Date("2026-03-01T12:00:00Z");
    await db.insert(threadCashEntries).values({
      buyerId: buyer, amountCents: 123456, source: "daily_checkin", funding: "promo",
      referenceId: crypto.randomUUID(), createdAt: new Date("2026-02-04T01:00:00Z"),
    });
    await runThreadCashExpiry(now);
    const [notice] = await db.select().from(notificationsFeed).where(eq(notificationsFeed.userId, buyer));
    expect(notice.title).toBe("$1,234.56 Thread Cash expires soon");
    expect(notice.body).toBe("Use it by Mar 5 before it expires.");
    await runThreadCashExpiry(new Date("2026-03-07T12:00:00Z"));
    const ledger = await db.select().from(threadCashEntries).where(eq(threadCashEntries.buyerId, buyer));
    expect(ledger.find(row => row.source === "expiry")?.note)
      .toBe("Expired $1,234.56 Thread Cash earned Feb 3, 2026");
  });

  it("enforces the per-order cap", async () => {
    await setConfig(null, 500);
    const buyer = await makeBuyer();
    await credit(buyer, 2_000, 1);
    await expect(redeemThreadCash(buyer, 501, `k-${crypto.randomUUID()}`)).rejects.toMatchObject({ code: "THREAD_CASH_REDEMPTION_CAP" });
    const ok = await redeemThreadCash(buyer, 500, `k-${crypto.randomUUID()}`);
    expect(ok.discountCents).toBe(500);
  });
});

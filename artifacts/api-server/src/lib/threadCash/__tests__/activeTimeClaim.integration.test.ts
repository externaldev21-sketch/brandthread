import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db, accountProfiles, threadCashEntries, threadCashHeartbeats } from "@workspace/db";
import { awardDailyActiveTimeClaimOnce, getBalanceCents, recordThreadCashHeartbeat } from "../wallet";
import { allowThreadCashRewards, seedRewardsGmv } from "../../../testUtils/threadCashRewards";
import { computeCheckIn, DEFAULT_THREAD_CASH_CONFIG, EMPTY_STREAK_STATE, type StreakState } from "../streaks";

let restore: () => void;
let clock: number;
beforeAll(() => { restore = allowThreadCashRewards(); });
afterAll(() => restore());
beforeEach(async () => {
  clock = Date.now();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(clock);
  await seedRewardsGmv();
});
afterEach(() => vi.useRealTimers());
const advance = (ms: number) => { clock += ms; vi.setSystemTime(clock); };
const today = () => new Date().toISOString().slice(0, 10);
async function fixture(person = `tc-active-${randomUUID()}`) {
  const install = randomUUID();
  await db.execute(sql`INSERT INTO thread_cash_installs(id, person_id, platform) VALUES (${install}::uuid, ${person}, 'android')`);
  return { person, install };
}
async function progress(person: string, install: string) {
  await recordThreadCashHeartbeat(person, install);
  for (let i = 0; i < 7; i++) {
    advance(60_000);
    await recordThreadCashHeartbeat(person, install);
  }
}
const claim = (person: string, install: string, localDate = today(), activeSeconds?: number) =>
  awardDailyActiveTimeClaimOnce({ buyerId: person, deviceId: install, localDate, earnedCents: 10, streakBonusCents: 0, activeSeconds });

describe("server-clock daily progress", () => {
  it("counts concurrent/burst requests at most once, with zero unearned time", async () => {
    const { person, install } = await fixture();
    const results = await Promise.all(Array.from({ length: 20 }, () => recordThreadCashHeartbeat(person, install)));
    expect(results.filter(r => r.counted)).toHaveLength(1);
    expect(results.every(r => r.heartbeatCount === 1 && r.activeSeconds === 0)).toBe(true);
    await expect(claim(person, install, today(), 999999)).rejects.toMatchObject({ code: "THREAD_CASH_NOT_ENOUGH_ACTIVE_TIME" });
    expect(await getBalanceCents(db, person)).toBe(0);
  });
  it("accepts exactly at 50 seconds, not 49.999, using server time", async () => {
    const { person, install } = await fixture();
    await recordThreadCashHeartbeat(person, install);
    advance(49_999);
    expect((await recordThreadCashHeartbeat(person, install)).counted).toBe(false);
    advance(1);
    expect(await recordThreadCashHeartbeat(person, install)).toEqual({ counted: true, heartbeatCount: 2, activeSeconds: 50 });
  });
  it("does not credit idle/offline gaps or let clock rollback earn time", async () => {
    const { person, install } = await fixture();
    await recordThreadCashHeartbeat(person, install);
    advance(-10_000);
    expect((await recordThreadCashHeartbeat(person, install)).counted).toBe(false);
    advance(3_610_000);
    expect((await recordThreadCashHeartbeat(person, install)).activeSeconds).toBe(0);
    advance(60_000);
    expect((await recordThreadCashHeartbeat(person, install)).activeSeconds).toBe(60);
  });
  it("does not bridge progress across devices or allow another person's install", async () => {
    const first = await fixture();
    const otherDevice = await fixture(first.person);
    const otherPerson = await fixture();
    await recordThreadCashHeartbeat(first.person, first.install);
    advance(60_000);
    await expect(recordThreadCashHeartbeat(first.person, otherDevice.install)).rejects.toMatchObject({ code: "THREAD_CASH_DAILY_INSTALL_BOUND" });
    await expect(recordThreadCashHeartbeat(first.person, otherPerson.install)).rejects.toMatchObject({ code: "THREAD_CASH_ATTESTATION_REQUIRED" });
    await expect(recordThreadCashHeartbeat(first.person, randomUUID())).rejects.toMatchObject({ code: "THREAD_CASH_ATTESTATION_REQUIRED" });
  });
  it("starts fresh at server UTC midnight without carrying yesterday's elapsed time", async () => {
    const { person, install } = await fixture();
    clock = Date.parse(`${today()}T23:59:00Z`); vi.setSystemTime(clock);
    await recordThreadCashHeartbeat(person, install);
    advance(60_000);
    expect(await recordThreadCashHeartbeat(person, install)).toEqual({ counted: true, heartbeatCount: 1, activeSeconds: 0 });
    expect(await db.select().from(threadCashHeartbeats).where(eq(threadCashHeartbeats.buyerId, person))).toHaveLength(2);
  });
  it("shares progress and the one-award UTC guard across real linked profiles", async () => {
    const { person, install } = await fixture();
    const alias = `tc-linked-${randomUUID()}`;
    await db.insert(accountProfiles).values([
      { loginClerkId: person, profileClerkId: person, role: "buyer" },
      { loginClerkId: person, profileClerkId: alias, role: "seller" },
    ]);
    await progress(person, install);
    expect((await recordThreadCashHeartbeat(alias, install)).counted).toBe(false);
    const results = await Promise.all([claim(person, install), claim(alias, install)]);
    expect(results.filter(r => r.created)).toHaveLength(1);
    expect(await getBalanceCents(db, person) + await getBalanceCents(db, alias)).toBe(10);
    expect(await db.select().from(threadCashHeartbeats).where(eq(threadCashHeartbeats.buyerId, alias))).toHaveLength(0);
  });
  it("does not grandfather legacy client-reported progress", async () => {
    const { person, install } = await fixture();
    await db.insert(threadCashHeartbeats).values({ buyerId: person, localDate: today(), heartbeatCount: 999, activeSeconds: 99999 });
    expect(await recordThreadCashHeartbeat(person, install)).toEqual({ counted: true, heartbeatCount: 1, activeSeconds: 0 });
  });
  it("ignores activeSeconds completely; legitimate server time pays without the field", async () => {
    const { person, install } = await fixture();
    await progress(person, install);
    const [row] = await db.select().from(threadCashHeartbeats).where(eq(threadCashHeartbeats.buyerId, person));
    expect(row.activeSeconds).toBe(420);
    expect(await claim(person, install)).toEqual({ created: true });
    expect(await getBalanceCents(db, person)).toBe(10);
  });
  it("pays once under concurrent claims and cannot use another local date to pay twice", async () => {
    const { person, install } = await fixture();
    await progress(person, install);
    const results = await Promise.all(Array.from({ length: 8 }, () => claim(person, install)));
    expect(results.filter(r => r.created)).toHaveLength(1);
    expect(await claim(person, install, "2099-01-01", 999999)).toEqual({ created: false });
    expect(await getBalanceCents(db, person)).toBe(10);
  });
});

describe("streak integration through server-timed claims", () => {
  async function claimDay(person: string, install: string, state: StreakState, date: string) {
    clock = Date.parse(`${date}T12:00:00Z`); vi.setSystemTime(clock);
    await seedRewardsGmv();
    await progress(person, install);
    const reward = computeCheckIn(state, DEFAULT_THREAD_CASH_CONFIG, new Date(), "UTC");
    await awardDailyActiveTimeClaimOnce({
      buyerId: person, deviceId: install, localDate: date,
      earnedCents: reward.earnedCents, streakBonusCents: reward.streakBonusCents,
    });
    return reward.state;
  }
  it("resets after a missed day", async () => {
    const { person, install } = await fixture();
    let state = await claimDay(person, install, EMPTY_STREAK_STATE, "2026-06-01");
    state = await claimDay(person, install, state, "2026-06-02");
    expect(state.currentStreak).toBe(2);
    state = await claimDay(person, install, state, "2026-06-04");
    expect(state.currentStreak).toBe(1);
  });
  it("keeps seven-day bonuses and the week rollover", async () => {
    const { person, install } = await fixture();
    let state = EMPTY_STREAK_STATE;
    for (let day = 1; day <= 8; day++) state = await claimDay(person, install, state, `2026-06-0${day}`);
    expect(state.currentStreak).toBe(8);
    const rows = await db.select().from(threadCashEntries).where(eq(threadCashEntries.buyerId, person));
    expect(rows.filter(r => r.source === "streak_bonus")).toHaveLength(1);
    expect(rows.find(r => r.source === "streak_bonus")?.referenceId).toBe("2026-06-07");
  });
});

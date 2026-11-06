/**
 * Thread Cash wallet: balance, daily check-in award, and checkout redemption
 * reservation. Same append-only, SUM()-is-the-balance shape as
 * routes/loyalty.ts, kept as its own ledger (thread_cash_entries) rather than
 * folded into loyalty_points, since Thread Cash has its own rules (streaks,
 * optional expiry) and must never be confused with loyalty points.
 *
 * Money only ever enters a buyer's balance through a server-computed award
 * (check-in, streak bonus, refund credit) — a buyer can never state an
 * amount and have it credited.
 */
import { randomUUID } from "node:crypto";
import { personKeyFor } from "../accountProfiles";
import { and, desc, eq, gt, inArray, isNotNull, isNull, notInArray, like, sql } from "drizzle-orm";
import {
  blocks, db, follows, orders, liveGiftPlatformFees, pool, threadCashConfig, threadCashEntries, threadCashHeartbeats, threadCashStreaks, threadCashDeviceClaims,
  threadCashTransfers, users,
} from "@workspace/db";
import { liveGiftFeeBps, splitLiveGift } from "../liveShopping";
import { DEFAULT_THREAD_CASH_CONFIG, type ThreadCashConfig } from "./streaks";
import { rewardsPolicy, type ThreadCashRewardsPolicy } from "./rewardsConfig";
import { assertThreadCashEarnAllowed, claimDeviceReward, reserveRewardsBudget } from "./earnGate";
import { postRewardIssued, postThreadCashSpendReturned, postThreadCashSpent } from "./liability";
import { activeExpiryDays, redemptionCapViolation, REFUND_TO_THREAD_CASH_REFERENCE_PREFIX } from "./rules";
import { postDueExpiries } from "./expiry";
import {
  FUNDING_SHIFT_SOURCE, entrySplit, getFundingBalances, insertCreditRows, insertDebitEntry, insertRestoreEntry,
  splitPromoFirst, type FundingSplit,
} from "./funding";

/** A transfer sits unclaimed for this long before it expires back to the sender. */
export const THREAD_CASH_TRANSFER_EXPIRY_DAYS = 14;

export class ThreadCashError extends Error {
  constructor(
    message: string,
    public readonly status = 400,
    public readonly code = "THREAD_CASH_ERROR",
  ) {
    super(message);
  }
}

/** Anything with drizzle's query API: the db itself or an open transaction. */
type DbExecutor = Pick<typeof db, "select" | "insert" | "update" | "execute">;

/** Postgres 23505 (unique_violation), however drizzle/pg happens to wrap it. */
function isUniqueViolation(error: any): boolean {
  return error?.code === "23505" || error?.cause?.code === "23505";
}

/**
 * thread_cash_config, bounded by the env rewards policy (./rewardsConfig.ts):
 * the row can tighten a limit but never loosen one past the policy — reward
 * credit always expires (90 days by default), the streak bonus is capped,
 * and peer sends keep the policy's age gate and daily caps.
 */
export function applyRewardsPolicy(config: ThreadCashConfig, policy: ThreadCashRewardsPolicy = rewardsPolicy()): ThreadCashConfig {
  const rowExpiry = typeof config.expiryDays === "number" && config.expiryDays > 0 ? config.expiryDays : null;
  return {
    ...config,
    streakBonusCents: Math.min(config.streakBonusCents, policy.streakBonusMaxCents),
    expiryDays: Math.min(rowExpiry ?? policy.rewardExpiryDays, policy.rewardExpiryDays),
    dailySendCapCents: Math.min(config.dailySendCapCents, policy.sendDailyCapCents),
    dailyReceiveCapCents: Math.min(config.dailyReceiveCapCents, policy.receiveDailyCapCents),
    minAccountAgeHoursForSend: Math.max(config.minAccountAgeHoursForSend, policy.sendMinAccountAgeDays * 24),
    maxCheckInsPerDevicePerDay: Math.min(config.maxCheckInsPerDevicePerDay, policy.deviceMaxAccountsPerDay),
  };
}

export async function getThreadCashConfig(executor: DbExecutor = db): Promise<ThreadCashConfig> {
  const [row] = await executor.select().from(threadCashConfig).where(eq(threadCashConfig.id, "default")).limit(1);
  if (!row) return applyRewardsPolicy(DEFAULT_THREAD_CASH_CONFIG);
  return applyRewardsPolicy({
    dailyAmountCents: row.dailyAmountCents,
    streakBonusCents: row.streakBonusCents,
    streakBonusDays: row.streakBonusDays,
    graceHours: row.graceHours,
    expiryDays: row.expiryDays,
    maxRedemptionPerOrderCents: row.maxRedemptionPerOrderCents,
    dailySendCapCents: row.dailySendCapCents,
    dailyReceiveCapCents: row.dailyReceiveCapCents,
    minAccountAgeHoursForSend: row.minAccountAgeHoursForSend,
    maxCheckInsPerDevicePerDay: row.maxCheckInsPerDevicePerDay,
  });
}

export async function getBalanceCents(executor: DbExecutor, buyerId: string): Promise<number> {
  const [row] = await executor
    .select({ total: sql<string>`COALESCE(SUM(${threadCashEntries.amountCents}), 0)` })
    .from(threadCashEntries)
    .where(eq(threadCashEntries.buyerId, buyerId));
  return Number(row?.total ?? 0);
}

/**
 * The part of a balance that may be cashed out to real money: PAID-funded
 * Thread Cash received as Live gifts, less paid money already cashed out or
 * spent, capped at the balance. Promo credit — check-in, streak, referral,
 * refund and promo credit, and anything a buyer relayed from it — and every
 * peer send are spendable in the app but never cashable
 * (lib/threadCash/funding.ts). Only money a person actually paid in is
 * withdrawable.
 */
export async function getCashableBalanceCents(executor: DbExecutor, userId: string): Promise<number> {
  return (await getFundingBalances(executor, userId)).cashableCents;
}

/** The one lock every balance-reducing write for a user takes, so no two of
 *  them (send, live gift, redemption, cash-out) can pass a balance check
 *  concurrently. */
export function balanceLockKey(userId: string): string {
  return `thread-cash-balance:${userId}`;
}

/** Whether a moderator-controlled feature flag is enabled (safe default: off). */
export async function isFeatureEnabled(key: string, safeDefault = false): Promise<boolean> {
  const result = await pool.query<{ enabled: boolean }>(
    `SELECT enabled FROM feature_flags WHERE key = $1`,
    [key],
  );
  return result.rows[0]?.enabled ?? safeDefault;
}

/** Anti-farming, per buyer: an admin freeze blocks every mutation. */
export async function assertThreadCashNotFrozen(executor: DbExecutor, buyerId: string): Promise<void> {
  const [row] = await executor
    .select({ frozen: threadCashStreaks.frozen, reason: threadCashStreaks.frozenReason })
    .from(threadCashStreaks)
    .where(eq(threadCashStreaks.buyerId, buyerId))
    .limit(1);
  if (row?.frozen) {
    throw new ThreadCashError(
      row.reason || "Your Thread Cash account has been frozen. Contact support.",
      403,
      "THREAD_CASH_ACCOUNT_FROZEN",
    );
  }
}

type CheckInAward = {
  buyerId: string;
  /** Buyer-local YYYY-MM-DD — the idempotency reference for this award. */
  localDate: string;
  earnedCents: number;
  streakBonusCents: number;
  deviceId?: string | null;
};

/**
 * The daily reward is capped per device, not just per account: a phone
 * running many accounts (a device farm) can only collect it for
 * `maxCheckInsPerDevicePerDay` of them per buyer-local day (default 1). A
 * claim without a device id is refused — the app always sends one, and
 * omitting it was the way around this cap. Runs inside the award transaction
 * and records the claim, so it rolls back with the award.
 */
async function claimDeviceDailyReward(tx: DbExecutor, award: CheckInAward): Promise<void> {
  const deviceId = award.deviceId?.trim();
  if (!deviceId) {
    throw new ThreadCashError(
      "Update the app to keep earning daily Thread Cash.",
      400,
      "THREAD_CASH_DEVICE_REQUIRED",
    );
  }
  // Serialise claims from the same device on the same day, across accounts.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`thread-cash-device:${deviceId}:${award.localDate}`}))`);
  const config = await getThreadCashConfig(tx);
  const [row] = await tx
    .select({ count: sql<string>`COUNT(*)` })
    .from(threadCashDeviceClaims)
    .where(and(
      eq(threadCashDeviceClaims.deviceId, deviceId),
      eq(threadCashDeviceClaims.localDate, award.localDate),
      sql`${threadCashDeviceClaims.buyerId} <> ${award.buyerId}`,
    ));
  if (Number(row?.count ?? 0) >= config.maxCheckInsPerDevicePerDay) {
    throw new ThreadCashError(
      "Too many Thread Cash check-ins from this device today.",
      429,
      "THREAD_CASH_DEVICE_CHECKIN_CAP",
    );
  }
  await tx.insert(threadCashDeviceClaims)
    .values({ deviceId, localDate: award.localDate, buyerId: award.buyerId })
    .onConflictDoNothing();
}

/**
 * Inserts one day's reward rows after the per-device cap and the monthly
 * budget (lib/threadCash/earnGate.ts) admit them, and books each on the
 * money ledger as a marketing expense owed to the buyer. Called inside the
 * award transaction, after the buyer's own locks; the budget lock is last.
 */
async function insertDailyRewardRows(tx: DbExecutor, award: CheckInAward, dailyNote: string): Promise<void> {
  await claimDeviceReward(tx, { buyerId: award.buyerId, deviceId: award.deviceId, localDate: award.localDate });
  await reserveRewardsBudget(tx, award.earnedCents + Math.max(0, award.streakBonusCents));
  const rows: Array<{ source: string; amountCents: number; note: string }> = [
    { source: "daily_checkin", amountCents: award.earnedCents, note: dailyNote },
  ];
  if (award.streakBonusCents > 0) {
    rows.push({ source: "streak_bonus", amountCents: award.streakBonusCents, note: `Streak bonus (${award.localDate})` });
  }
  for (const row of rows) {
    const [entry] = await tx.insert(threadCashEntries).values({
      buyerId: award.buyerId,
      amountCents: row.amountCents,
      source: row.source,
      referenceId: award.localDate,
      note: row.note,
    }).returning({ id: threadCashEntries.id });
    await postRewardIssued(tx, { entryId: entry.id, buyerId: award.buyerId, amountCents: row.amountCents, source: row.source });
  }
}

/**
 * Awards one day's Thread Cash (and streak bonus, if any) exactly once per
 * buyer-local calendar date. The unique index on
 * (buyer_id, reference_id) WHERE source = 'daily_checkin' is the ultimate
 * guard; the advisory lock just avoids a wasted round trip under a race.
 */
export async function awardDailyCheckInOnce(
  award: CheckInAward,
): Promise<{ created: boolean }> {
  // Server-side kill switch, before any lock is taken (reads flags on the pool).
  await assertThreadCashEarnAllowed();
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`thread-cash-checkin:${award.buyerId}:${award.localDate}`}))`);
    await assertThreadCashNotFrozen(tx, award.buyerId);

    const [existing] = await tx
      .select({ id: threadCashEntries.id })
      .from(threadCashEntries)
      .where(and(
        eq(threadCashEntries.buyerId, award.buyerId),
        eq(threadCashEntries.source, "daily_checkin"),
        eq(threadCashEntries.referenceId, award.localDate),
      ))
      .limit(1);
    if (existing) return { created: false };

    await claimDeviceDailyReward(tx, award);

    await insertDailyRewardRows(tx, award, `Daily check-in (${award.localDate})`);
    return { created: true };
  });
}

// ─── Active-time daily claim (replaces the button-tap check-in trigger) ────
// Only attestation-verified daily routes call this path. The server credits
// bounded observed intervals; client clocks, seconds and timezone cannot
// advance eligibility. The UTC/person guard is in addition to the existing
// streak, ledger, device cap, rewards kill switch and monthly budget.

export const MIN_HEARTBEATS_FOR_DAILY_CLAIM = 6;
export const MIN_ACTIVE_SECONDS_FOR_DAILY_CLAIM = 420;
export const MIN_HEARTBEAT_INTERVAL_MS = 50_000;
export const MAX_ACTIVE_HEARTBEAT_GAP_MS = 90_000;

async function requireDailyInstall(executor: DbExecutor, person: string, installId: string | null | undefined) {
  if (!installId || !/^[0-9a-f-]{36}$/i.test(installId)) {
    throw new ThreadCashError("Verify this app installation first.", 403, "THREAD_CASH_ATTESTATION_REQUIRED");
  }
  const result = await executor.execute(sql`SELECT id FROM thread_cash_installs
    WHERE id = ${installId}::uuid AND person_id = ${person} AND revoked_at IS NULL`);
  if (!result.rows.length) throw new ThreadCashError("Verify this app installation first.", 403, "THREAD_CASH_ATTESTATION_REQUIRED");
}

/** One accepted ping per 50s per PERSON/UTC day, from one attested install. */
export async function recordThreadCashHeartbeat(
  buyerId: string,
  installId: string,
): Promise<{ heartbeatCount: number; activeSeconds: number; counted: boolean }> {
  const person = await personKeyFor(buyerId);
  return db.transaction(async tx => {
    const now = new Date();
    const localDate = now.toISOString().slice(0, 10);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`thread-cash-active:${person}:${localDate}`}))`);
    await requireDailyInstall(tx, person, installId);
    const [row] = await tx.select().from(threadCashHeartbeats)
      .where(and(eq(threadCashHeartbeats.buyerId, person), eq(threadCashHeartbeats.localDate, localDate))).limit(1);
    if (row?.installId && row.installId !== installId) {
      throw new ThreadCashError("Today's progress belongs to another installation.", 403, "THREAD_CASH_DAILY_INSTALL_BOUND");
    }
    if (!row?.installId || !row.lastAcceptedAt) {
      await tx.insert(threadCashHeartbeats).values({
        buyerId: person, localDate, installId, heartbeatCount: 1, activeSeconds: 0, lastAcceptedAt: now,
      }).onConflictDoUpdate({
        target: [threadCashHeartbeats.buyerId, threadCashHeartbeats.localDate],
        set: { installId, heartbeatCount: 1, activeSeconds: 0, lastAcceptedAt: now, updatedAt: now },
      });
      return { heartbeatCount: 1, activeSeconds: 0, counted: true };
    }
    const gap = now.getTime() - row.lastAcceptedAt.getTime();
    if (gap < MIN_HEARTBEAT_INTERVAL_MS || row.claimedAt) {
      return { heartbeatCount: row.heartbeatCount, activeSeconds: row.activeSeconds, counted: false };
    }
    // No catch-up for background/offline time, nor credit for a day-long gap.
    const credit = gap <= MAX_ACTIVE_HEARTBEAT_GAP_MS ? Math.min(60, Math.floor(gap / 1000)) : 0;
    const heartbeatCount = row.heartbeatCount + 1;
    const activeSeconds = Math.min(86400, row.activeSeconds + credit);
    await tx.update(threadCashHeartbeats).set({
      heartbeatCount, activeSeconds, lastAcceptedAt: now, updatedAt: now,
    }).where(and(eq(threadCashHeartbeats.buyerId, person), eq(threadCashHeartbeats.localDate, localDate)));
    return { heartbeatCount, activeSeconds, counted: true };
  });
}

async function getHeartbeatState(executor: DbExecutor, buyerId: string, localDate: string) {
  const [row] = await executor
    .select()
    .from(threadCashHeartbeats)
    .where(and(eq(threadCashHeartbeats.buyerId, buyerId), eq(threadCashHeartbeats.localDate, localDate)))
    .limit(1);
  return row;
}

type ActiveTimeClaimAward = CheckInAward & {
  /** Ignored legacy field. Eligibility is read exclusively from server state. */
  activeSeconds?: number;
};

/**
 * Awards one day's Thread Cash from active foreground time rather than a
 * button tap. Same one-per-(buyer, local date) ledger guard as
 * awardDailyCheckInOnce (still the ultimate idempotency boundary), plus a
 * minimum-active-time and minimum-heartbeat-count abuse gate before paying.
 */
export async function awardDailyActiveTimeClaimOnce(
  award: ActiveTimeClaimAward,
): Promise<{ created: boolean }> {
  const person = await personKeyFor(award.buyerId);
  await assertThreadCashEarnAllowed();
  return db.transaction(async (tx) => {
    const day = new Date().toISOString().slice(0, 10);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`thread-cash-active:${person}:${day}`}))`);
    await requireDailyInstall(tx, person, award.deviceId);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`thread-cash-checkin:${award.buyerId}:${award.localDate}`}))`);
    await assertThreadCashNotFrozen(tx, award.buyerId);

    const [existing] = await tx
      .select({ id: threadCashEntries.id })
      .from(threadCashEntries)
      .where(and(
        eq(threadCashEntries.buyerId, award.buyerId),
        eq(threadCashEntries.source, "daily_checkin"),
        eq(threadCashEntries.referenceId, award.localDate),
      ))
      .limit(1);
    if (existing) return { created: false };

    const progress = await getHeartbeatState(tx, person, day);
    if (progress?.claimedAt) return { created: false };
    if (!progress || progress.installId !== award.deviceId || progress.activeSeconds < MIN_ACTIVE_SECONDS_FOR_DAILY_CLAIM) {
      throw new ThreadCashError("Keep the app open a little longer to earn today's Thread Cash.", 400, "THREAD_CASH_NOT_ENOUGH_ACTIVE_TIME");
    }
    if (progress.heartbeatCount < MIN_HEARTBEATS_FOR_DAILY_CLAIM) {
      throw new ThreadCashError(
        "Keep the app open a little longer to earn today's Thread Cash.",
        400,
        "THREAD_CASH_NOT_ENOUGH_HEARTBEATS",
      );
    }

    await claimDeviceDailyReward(tx, award);

    await insertDailyRewardRows(tx, award, `Daily Thread Cash (${award.localDate})`);
    await tx.update(threadCashHeartbeats).set({ claimedAt: new Date() })
      .where(and(eq(threadCashHeartbeats.buyerId, person), eq(threadCashHeartbeats.localDate, day)));
    return { created: true };
  });
}

export async function getHistory(buyerId: string, limit = 50) {
  return db
    .select()
    .from(threadCashEntries)
    // funding_shift rows only record which funds an entry used; never shown.
    .where(and(eq(threadCashEntries.buyerId, buyerId), sql`${threadCashEntries.source} <> ${FUNDING_SHIFT_SOURCE}`))
    .orderBy(desc(threadCashEntries.createdAt))
    .limit(limit);
}

type ThreadCashRedemption = { token: string; discountCents: number };

/**
 * Deducts Thread Cash from the buyer's balance and returns a one-time
 * redemption token, mirroring routes/loyalty.ts `redeemLoyaltyPoints`. The
 * token still has to be reserved against a specific checkout
 * (reserveThreadCashRedemption) before it can discount anything.
 */
export async function redeemThreadCash(
  buyerId: string,
  amountCents: number,
  idempotencyKey: string,
): Promise<ThreadCashRedemption> {
  if (!Number.isInteger(amountCents) || amountCents < 1) {
    throw new ThreadCashError("Enter a valid Thread Cash amount.");
  }
  if (!idempotencyKey || idempotencyKey.length > 160) {
    throw new ThreadCashError("A valid idempotency key is required.", 400, "THREAD_CASH_IDEMPOTENCY_KEY_REQUIRED");
  }
  const config = await getThreadCashConfig();
  const capViolation = redemptionCapViolation(amountCents, config.maxRedemptionPerOrderCents);
  if (capViolation) {
    throw new ThreadCashError(capViolation.message, 400, "THREAD_CASH_REDEMPTION_CAP");
  }
  async function lookupByKey(executor: DbExecutor): Promise<ThreadCashRedemption | null> {
    const [row] = await executor
      .select({ referenceId: threadCashEntries.referenceId, amountCents: threadCashEntries.amountCents })
      .from(threadCashEntries)
      .where(and(eq(threadCashEntries.buyerId, buyerId), eq(threadCashEntries.idempotencyKey, idempotencyKey)))
      .limit(1);
    return row ? { token: row.referenceId!, discountCents: -row.amountCents } : null;
  }

  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`thread-cash-balance:${buyerId}`}))`);
      await assertThreadCashNotFrozen(tx, buyerId);

      // Exactly-once: a retried/double-tapped request with the same key
      // returns the SAME redemption instead of spending twice. Checked
      // AFTER the advisory lock so two concurrent identical requests from
      // the same buyer are fully serialized here, never racing on insert.
      const existing = await lookupByKey(tx);
      if (existing) return existing;

      // Lapsed credit is never spendable: post any expiry that is due (the
      // scheduled job normally has) so the balance below excludes it.
      await postDueExpiries(tx, buyerId, activeExpiryDays(config), new Date());
      const balance = await getBalanceCents(tx, buyerId);
      if (amountCents > balance) {
        throw new ThreadCashError(`Insufficient Thread Cash. You have $${(balance / 100).toFixed(2)}.`, 400, "INSUFFICIENT_THREAD_CASH");
      }
      const token = `TCASH-${buyerId.slice(-6).toUpperCase()}-${randomUUID().toUpperCase()}`;
      // Promo credit is spent before paid Thread Cash (lib/threadCash/funding.ts).
      const split = splitPromoFirst(amountCents, await getFundingBalances(tx, buyerId));
      await insertDebitEntry(tx, {
        buyerId,
        source: "redemption",
        referenceId: token,
        idempotencyKey,
        note: `Redeemed $${(amountCents / 100).toFixed(2)} Thread Cash`,
      }, amountCents, split);
      return { token, discountCents: amountCents };
    });
  } catch (error: any) {
    // A unique-constraint conflict means a concurrent identical request
    // (same buyer, different advisory-lock timing, or a cross-buyer key
    // collision) won the race. Once Postgres aborts a transaction on a
    // constraint violation no further statement in THAT transaction can
    // run, so the winner is looked up fresh, outside it, on a new
    // connection — never inside the now-aborted one.
    if (isUniqueViolation(error)) {
      const winner = await lookupByKey(db);
      if (winner) return winner;
    }
    throw error;
  }
}

/** Reserves a previously redeemed token for exactly one checkout attempt. */
export async function reserveThreadCashRedemption(
  buyerId: string,
  token: string,
  checkoutReservationId: string,
  orderTotalBeforeDiscountCents: number,
  /**
   * Thread Cash is a discount on a card purchase, never a full payment
   * method: the resulting card charge must always be left with at least
   * this many cents (Stripe's minimum charge for a card payment).
   */
  minRemainderCents = 1,
): Promise<ThreadCashRedemption> {
  const normalizedToken = String(token ?? "").trim().toUpperCase();
  if (!normalizedToken || normalizedToken.length > 160) {
    throw new ThreadCashError("Enter a valid Thread Cash token.");
  }
  if (!Number.isInteger(orderTotalBeforeDiscountCents) || orderTotalBeforeDiscountCents < 1) {
    throw new ThreadCashError("This order is not eligible for a Thread Cash discount.");
  }

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`thread-cash-redemption:${normalizedToken}`}))`);
    const [redemption] = await tx
      .select({
        amountCents: threadCashEntries.amountCents,
        checkoutSessionId: threadCashEntries.checkoutSessionId,
        usedAt: threadCashEntries.usedAt,
      })
      .from(threadCashEntries)
      .where(and(
        eq(threadCashEntries.buyerId, buyerId),
        eq(threadCashEntries.source, "redemption"),
        eq(threadCashEntries.referenceId, normalizedToken),
      ))
      .limit(1);

    if (!redemption || redemption.amountCents >= 0) {
      throw new ThreadCashError("This Thread Cash token is not valid for your account.");
    }
    if (redemption.usedAt) {
      throw new ThreadCashError("This Thread Cash token has already been used.", 409, "THREAD_CASH_TOKEN_USED");
    }
    if (redemption.checkoutSessionId && redemption.checkoutSessionId !== checkoutReservationId) {
      throw new ThreadCashError("This Thread Cash token is already being used for another checkout.", 409, "THREAD_CASH_TOKEN_RESERVED");
    }

    const discountCents = -redemption.amountCents;
    if (discountCents > orderTotalBeforeDiscountCents - Math.max(1, minRemainderCents)) {
      throw new ThreadCashError("Choose less Thread Cash so your order still has a balance to pay.", 400, "THREAD_CASH_DISCOUNT_TOO_LARGE");
    }

    await tx.update(threadCashEntries)
      .set({ checkoutSessionId: checkoutReservationId })
      .where(and(
        eq(threadCashEntries.buyerId, buyerId),
        eq(threadCashEntries.source, "redemption"),
        eq(threadCashEntries.referenceId, normalizedToken),
        isNull(threadCashEntries.usedAt),
      ));

    return { token: normalizedToken, discountCents };
  });
}

export async function bindThreadCashRedemptionToCheckout(
  buyerId: string,
  token: string,
  reservationId: string,
  checkoutRecordId: string,
): Promise<void> {
  const [updated] = await db.update(threadCashEntries)
    .set({ checkoutSessionId: checkoutRecordId })
    .where(and(
      eq(threadCashEntries.buyerId, buyerId),
      eq(threadCashEntries.source, "redemption"),
      eq(threadCashEntries.referenceId, token),
      eq(threadCashEntries.checkoutSessionId, reservationId),
      isNull(threadCashEntries.usedAt),
    ))
    .returning({ id: threadCashEntries.id });
  if (!updated) throw new ThreadCashError("This Thread Cash token could not be attached to checkout.", 409);
}

export async function consumeThreadCashRedemption(
  transaction: any,
  buyerId: string,
  token: string,
  checkoutRecordId: string,
  orderId: string,
): Promise<void> {
  const [consumed] = await transaction.update(threadCashEntries)
    .set({ usedAt: new Date(), usedOrderId: orderId })
    .where(and(
      eq(threadCashEntries.buyerId, buyerId),
      eq(threadCashEntries.source, "redemption"),
      eq(threadCashEntries.referenceId, token),
      eq(threadCashEntries.checkoutSessionId, checkoutRecordId),
      isNull(threadCashEntries.usedAt),
    ))
    .returning({ id: threadCashEntries.id, amountCents: threadCashEntries.amountCents });
  if (!consumed) {
    throw new ThreadCashError("The Thread Cash discount could not be finalized for this order.", 409, "THREAD_CASH_TOKEN_NOT_RESERVED");
  }
  // Spent: no longer owed to the buyer; Brandthread funds the seller's top-up.
  await postThreadCashSpent(transaction, { orderId, amountCents: -consumed.amountCents });
}

// ─── One token across several stores (BT-270) ────────────────────────────────
//
// A redemption token is reserved to exactly one checkout row, and a
// multi-store in-app payment has one row per store. So the in-app route
// splits the buyer's token into one child token per store, in one
// transaction that leaves the balance unchanged:
//   parent  marked used, with a +X `redemption_cancelled` entry
//           (idempotency key `redemption-split:<parent>`, the split marker);
//   child   one `redemption` entry per store, -x_i each, sum x_i = X,
//           token `<parent>-S<generation>-<n>`.
// Each child then goes through the normal reserve → bind → consume path, so
// the order webhook (handleCheckoutPaid) settles every store on its own.
//
// The buyer's app keeps holding the parent token. A later pay attempt (after
// a failed or cancelled one released the children) splits again: the open
// children of the last generation are returned and a new generation is
// made. Cancelling the parent (the toggle turned off) returns the open
// children. Money held by a child that was spent or is attached to a live
// payment is never touched.

const SPLIT_MARKER = (token: string) => `redemption-split:${token}`;
/** Child tokens of a split parent start with this. */
export const threadCashChildPrefix = (token: string) => `${token}-S`;

type ChildRow = {
  referenceId: string | null; amountCents: number; checkoutSessionId: string | null;
  usedAt: Date | null; usedOrderId: string | null;
};

function generationOf(parent: string, child: string): number {
  const match = /^S(\d+)-\d+$/.exec(child.slice(parent.length + 1));
  return match ? Number(match[1]) : 0;
}

async function splitChildren(executor: DbExecutor, buyerId: string, parent: string): Promise<ChildRow[]> {
  return executor.select({
    referenceId: threadCashEntries.referenceId,
    amountCents: threadCashEntries.amountCents,
    checkoutSessionId: threadCashEntries.checkoutSessionId,
    usedAt: threadCashEntries.usedAt,
    usedOrderId: threadCashEntries.usedOrderId,
  }).from(threadCashEntries).where(and(
    eq(threadCashEntries.buyerId, buyerId),
    eq(threadCashEntries.source, "redemption"),
    like(threadCashEntries.referenceId, `${threadCashChildPrefix(parent)}%`),
  ));
}

async function hasSplitMarker(executor: DbExecutor, buyerId: string, parent: string): Promise<boolean> {
  const [marker] = await executor.select({ id: threadCashEntries.id }).from(threadCashEntries)
    .where(and(eq(threadCashEntries.buyerId, buyerId), eq(threadCashEntries.idempotencyKey, SPLIT_MARKER(parent))))
    .limit(1);
  return !!marker;
}

/** The latest generation of a split parent's children, and whether every one of them still holds its money. */
export function latestSplitGeneration(parent: string, children: ChildRow[]): { rows: ChildRow[]; intact: boolean; generation: number } {
  const generation = Math.max(0, ...children.map((child) => generationOf(parent, child.referenceId ?? "")));
  const rows = children.filter((child) => generationOf(parent, child.referenceId ?? "") === generation);
  return { rows, intact: rows.length > 0 && rows.every((child) => !child.usedAt), generation };
}
const latestGeneration = latestSplitGeneration;

/** Returns open (unattached, unspent) children to the balance. Returns the cents given back. */
async function returnOpenChildren(executor: DbExecutor, buyerId: string, rows: ChildRow[]): Promise<number> {
  let returned = 0;
  for (const child of rows) {
    if (child.usedAt || child.checkoutSessionId || !child.referenceId) continue;
    const cents = -child.amountCents;
    const [closed] = await executor.update(threadCashEntries).set({ usedAt: new Date() }).where(and(
      eq(threadCashEntries.buyerId, buyerId),
      eq(threadCashEntries.source, "redemption"),
      eq(threadCashEntries.referenceId, child.referenceId),
      isNull(threadCashEntries.usedAt),
      isNull(threadCashEntries.checkoutSessionId),
    )).returning({ id: threadCashEntries.id });
    if (!closed) continue;
    await executor.insert(threadCashEntries).values({
      buyerId,
      amountCents: cents,
      source: "redemption_cancelled",
      referenceId: child.referenceId,
      idempotencyKey: `redemption-cancel:${child.referenceId}`,
      note: `Returned $${(cents / 100).toFixed(2)} Thread Cash from checkout`,
    });
    returned += cents;
  }
  return returned;
}

/**
 * What a token can take off an order right now, read-only (for quotes). For
 * a split parent, what its children still hold. Throws ThreadCashError when
 * the token is not this buyer's or was already spent or returned.
 */
export async function peekThreadCashRedemption(buyerId: string, token: string): Promise<{ token: string; discountCents: number; split: boolean }> {
  const normalizedToken = String(token ?? "").trim().toUpperCase();
  if (!normalizedToken || normalizedToken.length > 120) throw new ThreadCashError("Enter a valid Thread Cash token.");
  const [redemption] = await db.select({ amountCents: threadCashEntries.amountCents, usedAt: threadCashEntries.usedAt })
    .from(threadCashEntries).where(and(
      eq(threadCashEntries.buyerId, buyerId),
      eq(threadCashEntries.source, "redemption"),
      eq(threadCashEntries.referenceId, normalizedToken),
    )).limit(1);
  if (!redemption || redemption.amountCents >= 0) throw new ThreadCashError("This Thread Cash token is not valid for your account.");
  if (redemption.usedAt) {
    const children = await hasSplitMarker(db, buyerId, normalizedToken)
      ? latestGeneration(normalizedToken, await splitChildren(db, buyerId, normalizedToken))
      : null;
    if (!children?.intact) throw new ThreadCashError("This Thread Cash token has already been used.", 409, "THREAD_CASH_TOKEN_USED");
  }
  return { token: normalizedToken, discountCents: -redemption.amountCents, split: !!redemption.usedAt };
}

/**
 * Splits a redemption token into one child token per amount (see the block
 * comment above). `amounts` must add up to the token's amount; zero amounts
 * are not allowed (leave that store out). A fresh token needs at least two
 * stores; an already split one can be re-split into one (the buyer removed
 * a store between attempts). Returns the child tokens in the same order.
 */
export async function splitThreadCashRedemption(buyerId: string, token: string, amounts: number[]): Promise<string[]> {
  const parent = String(token ?? "").trim().toUpperCase();
  if (!parent || parent.length > 120) throw new ThreadCashError("Enter a valid Thread Cash token.");
  if (amounts.length < 1 || amounts.some((amount) => !Number.isInteger(amount) || amount < 1)) {
    throw new ThreadCashError("Thread Cash can't be split this way.", 400, "THREAD_CASH_SPLIT_INVALID");
  }
  return db.transaction(async (tx) => {
    // Same lock order as redeem/cancel/reserve: balance, then the token.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`thread-cash-balance:${buyerId}`}))`);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`thread-cash-redemption:${parent}`}))`);
    const [redemption] = await tx.select({
      amountCents: threadCashEntries.amountCents,
      checkoutSessionId: threadCashEntries.checkoutSessionId,
      usedAt: threadCashEntries.usedAt,
    }).from(threadCashEntries).where(and(
      eq(threadCashEntries.buyerId, buyerId),
      eq(threadCashEntries.source, "redemption"),
      eq(threadCashEntries.referenceId, parent),
    )).limit(1);
    if (!redemption || redemption.amountCents >= 0) throw new ThreadCashError("This Thread Cash token is not valid for your account.");
    const total = -redemption.amountCents;
    if (amounts.reduce((sum, amount) => sum + amount, 0) !== total) {
      throw new ThreadCashError("Thread Cash can't be split this way.", 400, "THREAD_CASH_SPLIT_INVALID");
    }

    let generation = 1;
    if (!redemption.usedAt) {
      if (amounts.length < 2) {
        throw new ThreadCashError("Thread Cash can't be split this way.", 400, "THREAD_CASH_SPLIT_INVALID");
      }
      if (redemption.checkoutSessionId) {
        throw new ThreadCashError("This Thread Cash token is already being used for another checkout.", 409, "THREAD_CASH_TOKEN_RESERVED");
      }
      await tx.update(threadCashEntries).set({ usedAt: new Date() }).where(and(
        eq(threadCashEntries.buyerId, buyerId),
        eq(threadCashEntries.source, "redemption"),
        eq(threadCashEntries.referenceId, parent),
        isNull(threadCashEntries.usedAt),
      ));
      await tx.insert(threadCashEntries).values({
        buyerId,
        amountCents: total,
        source: "redemption_cancelled",
        referenceId: parent,
        idempotencyKey: SPLIT_MARKER(parent),
        note: `Split $${(total / 100).toFixed(2)} Thread Cash across ${amounts.length} stores`,
      });
    } else {
      if (!(await hasSplitMarker(tx, buyerId, parent))) {
        throw new ThreadCashError("This Thread Cash token has already been used.", 409, "THREAD_CASH_TOKEN_USED");
      }
      const latest = latestGeneration(parent, await splitChildren(tx, buyerId, parent));
      if (latest.rows.some((child) => child.checkoutSessionId && !child.usedAt)) {
        throw new ThreadCashError("This Thread Cash token is already being used for another checkout.", 409, "THREAD_CASH_TOKEN_RESERVED");
      }
      if (!latest.intact) {
        throw new ThreadCashError("This Thread Cash token has already been used.", 409, "THREAD_CASH_TOKEN_USED");
      }
      await returnOpenChildren(tx, buyerId, latest.rows);
      generation = latest.generation + 1;
    }

    const tokens: string[] = [];
    for (let index = 0; index < amounts.length; index++) {
      const child = `${threadCashChildPrefix(parent)}${generation}-${index + 1}`;
      await tx.insert(threadCashEntries).values({
        buyerId,
        amountCents: -amounts[index],
        source: "redemption",
        referenceId: child,
        idempotencyKey: `redemption-split:${child}`,
        note: `Redeemed $${(amounts[index] / 100).toFixed(2)} Thread Cash (one store's share)`,
      });
      tokens.push(child);
    }
    return tokens;
  });
}

/**
 * Item 108/109: undo a redemption the buyer no longer wants (they turned the
 * checkout toggle off, or the app is re-sizing it to a new order total).
 *
 * `redeemThreadCash` moves the amount out of the balance the moment a token
 * is created, so without this a buyer who toggled Thread Cash on and back
 * off lost that balance for good. It posts a compensating
 * `redemption_cancelled` entry and marks the token used, so the token can
 * never discount a checkout afterwards.
 *
 * Only a token that is NOT attached to a checkout can be cancelled. A token
 * a Stripe session is holding stays with that session: the session either
 * pays (and consumes it) or expires (and the webhook releases it, after
 * which it can be cancelled here). Idempotent: cancelling twice returns the
 * same result and credits once.
 */
export async function cancelThreadCashRedemption(
  buyerId: string,
  token: string,
): Promise<{ returnedCents: number; balanceCents: number }> {
  const normalizedToken = String(token ?? "").trim().toUpperCase();
  if (!normalizedToken || normalizedToken.length > 160) {
    throw new ThreadCashError("Enter a valid Thread Cash token.");
  }
  const cancelKey = `redemption-cancel:${normalizedToken}`;
  return db.transaction(async (tx) => {
    // Same two locks the redeem and reserve paths take, in the same order
    // (balance first), so a cancel can't race a checkout reservation.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`thread-cash-balance:${buyerId}`}))`);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`thread-cash-redemption:${normalizedToken}`}))`);

    const [already] = await tx.select({ amountCents: threadCashEntries.amountCents })
      .from(threadCashEntries)
      .where(and(eq(threadCashEntries.buyerId, buyerId), eq(threadCashEntries.idempotencyKey, cancelKey)))
      .limit(1);
    if (already) {
      return { returnedCents: already.amountCents, balanceCents: await getBalanceCents(tx, buyerId) };
    }

    const [redemption] = await tx.select({
      id: threadCashEntries.id,
      amountCents: threadCashEntries.amountCents,
      funding: threadCashEntries.funding,
      checkoutSessionId: threadCashEntries.checkoutSessionId,
      usedAt: threadCashEntries.usedAt,
    })
      .from(threadCashEntries)
      .where(and(
        eq(threadCashEntries.buyerId, buyerId),
        eq(threadCashEntries.source, "redemption"),
        eq(threadCashEntries.referenceId, normalizedToken),
      ))
      .limit(1);
    if (!redemption || redemption.amountCents >= 0) {
      throw new ThreadCashError("This Thread Cash token is not valid for your account.", 404, "THREAD_CASH_TOKEN_NOT_FOUND");
    }
    if (redemption.usedAt) {
      // A token split across stores (splitThreadCashRedemption): give back
      // what its children still hold, unless a payment is using them.
      if (await hasSplitMarker(tx, buyerId, normalizedToken)) {
        const latest = latestGeneration(normalizedToken, await splitChildren(tx, buyerId, normalizedToken));
        if (latest.rows.some((child) => child.checkoutSessionId && !child.usedAt)) {
          throw new ThreadCashError(
            "This Thread Cash is attached to a checkout that's still open. Finish or close that payment first.",
            409,
            "THREAD_CASH_TOKEN_RESERVED",
          );
        }
        if (latest.rows.some((child) => child.usedOrderId)) {
          throw new ThreadCashError("This Thread Cash was already spent on an order.", 409, "THREAD_CASH_TOKEN_USED");
        }
        const returnedCents = await returnOpenChildren(tx, buyerId, latest.rows);
        return { returnedCents, balanceCents: await getBalanceCents(tx, buyerId) };
      }
      throw new ThreadCashError("This Thread Cash was already spent on an order.", 409, "THREAD_CASH_TOKEN_USED");
    }
    if (redemption.checkoutSessionId) {
      throw new ThreadCashError(
        "This Thread Cash is attached to a checkout that's still open. Finish or close that payment first.",
        409,
        "THREAD_CASH_TOKEN_RESERVED",
      );
    }

    const returnedCents = -redemption.amountCents;
    await tx.update(threadCashEntries)
      .set({ usedAt: new Date() })
      .where(and(
        eq(threadCashEntries.buyerId, buyerId),
        eq(threadCashEntries.source, "redemption"),
        eq(threadCashEntries.referenceId, normalizedToken),
        isNull(threadCashEntries.usedAt),
        isNull(threadCashEntries.checkoutSessionId),
      ));
    // Back to exactly the funds the redemption used (promo stays promo).
    await insertRestoreEntry(tx, {
      buyerId,
      source: "redemption_cancelled",
      referenceId: normalizedToken,
      idempotencyKey: cancelKey,
      note: `Returned $${(returnedCents / 100).toFixed(2)} Thread Cash from checkout`,
    }, await entrySplit(tx, redemption));
    return { returnedCents, balanceCents: await getBalanceCents(tx, buyerId) };
  });
}

/**
 * Redemptions that hold balance but aren't spent or attached to a checkout —
 * e.g. from a checkout the buyer abandoned. The client returns them to the
 * balance (cancelThreadCashRedemption) unless it's still holding one.
 */
export async function listOpenThreadCashRedemptions(
  executor: DbExecutor,
  buyerId: string,
): Promise<Array<{ token: string; amountCents: number; createdAt: string }>> {
  const rows = await executor.select({
    token: threadCashEntries.referenceId,
    amountCents: threadCashEntries.amountCents,
    createdAt: threadCashEntries.createdAt,
  })
    .from(threadCashEntries)
    .where(and(
      eq(threadCashEntries.buyerId, buyerId),
      eq(threadCashEntries.source, "redemption"),
      isNull(threadCashEntries.usedAt),
      isNull(threadCashEntries.checkoutSessionId),
    ));
  return rows
    .filter((row) => typeof row.token === "string" && row.amountCents < 0)
    .map((row) => ({ token: row.token!, amountCents: -row.amountCents, createdAt: new Date(row.createdAt).toISOString() }));
}

/** A refunded/cancelled order leaves the buyer's existing token usable. */
export async function releaseThreadCashRedemption(
  transaction: any,
  buyerId: string,
  token: string,
  checkoutRecordId: string,
): Promise<void> {
  await transaction.update(threadCashEntries)
    .set({ checkoutSessionId: null })
    .where(and(
      eq(threadCashEntries.buyerId, buyerId),
      eq(threadCashEntries.source, "redemption"),
      eq(threadCashEntries.referenceId, token),
      eq(threadCashEntries.checkoutSessionId, checkoutRecordId),
      isNull(threadCashEntries.usedAt),
    ));
}

/** Returns Thread Cash spent on an order (as a positive amount) to the buyer's balance. */
export async function refundThreadCashSpend(
  transaction: any,
  buyerId: string,
  orderId: string,
  amountCents: number,
  refundId?: string,
): Promise<{ created: boolean }> {
  if (amountCents < 1) return { created: false };
  const referenceId = `refund:${orderId}${refundId ? `:${refundId}` : ""}`;
  const [existing] = await transaction
    .select({ id: threadCashEntries.id })
    .from(threadCashEntries)
    .where(and(
      eq(threadCashEntries.source, "refund_credit"),
      eq(threadCashEntries.referenceId, referenceId),
    ))
    .limit(1);
  if (existing) return { created: false };

  // Returned as the funds the order's redemption used — paid money first, so
  // a refund never turns a buyer's paid Thread Cash into promo credit. With
  // no paid funds involved (every order today) it is promo, as before.
  const [redemption] = await transaction
    .select({ id: threadCashEntries.id, amountCents: threadCashEntries.amountCents, funding: threadCashEntries.funding })
    .from(threadCashEntries)
    .where(and(
      eq(threadCashEntries.buyerId, buyerId),
      eq(threadCashEntries.source, "redemption"),
      eq(threadCashEntries.usedOrderId, orderId),
    ))
    .limit(1);
  const spent: FundingSplit = redemption ? await entrySplit(transaction, redemption) : { promoCents: amountCents, paidCents: 0 };
  const prior = await transaction.select({
    id: threadCashEntries.id, amountCents: threadCashEntries.amountCents, funding: threadCashEntries.funding,
  }).from(threadCashEntries).where(and(
    eq(threadCashEntries.buyerId, buyerId), eq(threadCashEntries.usedOrderId, orderId),
    eq(threadCashEntries.source, "refund_credit"),
    sql`${threadCashEntries.referenceId} LIKE ${`refund:${orderId}%`}`,
  ));
  let returnedPaid = 0, returnedTotal = 0;
  for (const entry of prior) {
    returnedTotal += entry.amountCents;
    returnedPaid += (await entrySplit(transaction, entry)).paidCents;
  }
  if (redemption && amountCents > Math.abs(redemption.amountCents) - returnedTotal) {
    throw new Error("Thread Cash refund exceeds the original unreturned spend");
  }
  const paidCents = Math.min(amountCents, Math.max(0, spent.paidCents - returnedPaid));
  await insertRestoreEntry(transaction, {
    buyerId,
    source: "refund_credit",
    referenceId,
    note: `Thread Cash returned from refunded order ${orderId}`,
    usedOrderId: orderId,
  }, { promoCents: amountCents - paidCents, paidCents });
  await postThreadCashSpendReturned(transaction, { orderId, amountCents, refundId });
  return { created: true };
}

/**
 * A refund the buyer took as Thread Cash instead of back to their card
 * (lib/money/refunds.ts, method 'thread_cash'). Exactly one entry per refund:
 * keyed by the order_refunds id, guarded by the unique idempotency_key index.
 * It never expires (rules.ts REFUND_TO_THREAD_CASH_REFERENCE_PREFIX).
 */
export async function creditRefundToThreadCash(
  transaction: any,
  input: { buyerId: string; orderId: string; refundId: string; orderNumber: string; amountCents: number },
): Promise<{ entryId: string; created: boolean }> {
  if (!Number.isSafeInteger(input.amountCents) || input.amountCents < 1) {
    throw new ThreadCashError("Refund amount must be positive", 400, "INVALID_AMOUNT");
  }
  const idempotencyKey = `refund-method/${input.refundId}`;
  const [existing] = await transaction
    .select({ id: threadCashEntries.id })
    .from(threadCashEntries)
    .where(eq(threadCashEntries.idempotencyKey, idempotencyKey))
    .limit(1);
  if (existing) return { entryId: existing.id, created: false };
  const [entry] = await transaction.insert(threadCashEntries).values({
    buyerId: input.buyerId,
    amountCents: input.amountCents,
    source: "refund_credit",
    referenceId: `${REFUND_TO_THREAD_CASH_REFERENCE_PREFIX}${input.refundId}`,
    note: `Refund for order #${input.orderNumber}`,
    usedOrderId: input.orderId,
    idempotencyKey,
  }).returning({ id: threadCashEntries.id });
  return { entryId: entry.id, created: true };
}

// ─── Send in chat (Apple-Cash-style) ───────────────────────────────────────
// Friends (mutual follow) can send Thread Cash to each other freely — kept
// low-friction, but layered with the same anti-farming protections as
// everything else: funds leave the sender's balance immediately (so a
// sender can never send more than they have, and can never see it and spend
// it elsewhere at the same time) and only become spendable by the recipient
// once claimed. Mutual-follow and block are re-checked at claim time too,
// since a follow/block can change between send and claim.

async function isMutualFollow(executor: DbExecutor, a: string, b: string): Promise<boolean> {
  const rows = await executor.execute(sql`
    SELECT 1 WHERE EXISTS (SELECT 1 FROM follows WHERE follower_id = ${a} AND following_id = ${b})
      AND EXISTS (SELECT 1 FROM follows WHERE follower_id = ${b} AND following_id = ${a})
  `);
  return ((rows as any).rows ?? []).length > 0;
}

async function isBlocked(executor: DbExecutor, a: string, b: string): Promise<boolean> {
  const rows = await executor.execute(sql`
    SELECT 1 FROM blocks
    WHERE (blocker_id = ${a} AND blocked_id = ${b}) OR (blocker_id = ${b} AND blocked_id = ${a})
    LIMIT 1
  `);
  return ((rows as any).rows ?? []).length > 0;
}

/**
 * Thread Cash a buyer received from a friend can be spent, but never sent
 * onward — otherwise a ring of accounts could launder farmed check-in
 * rewards into one payout by relaying it through several "friends". Spends
 * (redemption, checkout, resending) are assumed to draw down received money
 * first, so any spending "cleans" it; what's left held is what still can't
 * be re-sent.
 */
async function sendableBalanceCents(executor: DbExecutor, buyerId: string): Promise<number> {
  const [row] = await executor
    .select({
      balance: sql<string>`COALESCE(SUM(${threadCashEntries.amountCents}), 0)`,
      received: sql<string>`COALESCE(SUM(${threadCashEntries.amountCents}) FILTER (WHERE ${threadCashEntries.source} = 'send_received'), 0)`,
      spent: sql<string>`COALESCE(SUM(-${threadCashEntries.amountCents}) FILTER (WHERE ${threadCashEntries.amountCents} < 0 AND ${threadCashEntries.source} <> 'funding_shift'), 0)`,
      // A debit that was handed back (cancelled redemption or send, expired
      // send, refunded checkout spend) was never spent: without netting it,
      // redeem-then-cancel would "clean" received money and make it sendable.
      reversed: sql<string>`COALESCE(SUM(${threadCashEntries.amountCents}) FILTER (WHERE ${threadCashEntries.amountCents} > 0 AND (${threadCashEntries.source} IN ('redemption_cancelled', 'send_cancelled', 'send_expired') OR (${threadCashEntries.source} = 'refund_credit' AND ${threadCashEntries.referenceId} LIKE 'refund:%'))), 0)`,
    })
    .from(threadCashEntries)
    .where(eq(threadCashEntries.buyerId, buyerId));
  const balance = Number(row?.balance ?? 0);
  const received = Number(row?.received ?? 0);
  const spent = Math.max(0, Number(row?.spent ?? 0) - Number(row?.reversed ?? 0));
  const heldReceived = Math.max(0, received - spent);
  return Math.max(0, balance - heldReceived);
}

/** Whether the user has at least one paid order that was not cancelled or refunded. */
async function hasPaidOrder(executor: DbExecutor, buyerId: string): Promise<boolean> {
  const [row] = await executor.select({ id: orders.id }).from(orders).where(and(
    eq(orders.buyerId, buyerId),
    isNotNull(orders.paidAt),
    notInArray(orders.status, ["cancelled", "refunded", "refund_pending"]),
  )).limit(1);
  return !!row;
}

async function rollingWindowCents(
  executor: DbExecutor,
  buyerId: string,
  source: "send_sent" | "send_received",
): Promise<number> {
  const amountExpr = source === "send_sent" ? sql`-${threadCashEntries.amountCents}` : threadCashEntries.amountCents;
  const [row] = await executor
    .select({ total: sql<string>`COALESCE(SUM(${amountExpr}), 0)` })
    .from(threadCashEntries)
    .where(and(
      eq(threadCashEntries.buyerId, buyerId),
      eq(threadCashEntries.source, source),
      gt(threadCashEntries.createdAt, sql`now() - interval '24 hours'`),
    ));
  return Math.max(0, Number(row?.total ?? 0));
}

async function liveGiftRollingWindowCents(executor: DbExecutor, userId: string, direction: "sent" | "received"): Promise<number> {
  const source = direction === "sent" ? "live_gift_sent" : "live_gift";
  const amountExpr = direction === "sent" ? sql`-${threadCashEntries.amountCents}` : threadCashEntries.amountCents;
  const [row] = await executor
    .select({ total: sql<string>`COALESCE(SUM(${amountExpr}), 0)` })
    .from(threadCashEntries)
    .where(and(
      eq(threadCashEntries.buyerId, userId),
      eq(threadCashEntries.source, source),
      gt(threadCashEntries.createdAt, sql`now() - interval '24 hours'`),
    ));
  return Math.max(0, Number(row?.total ?? 0));
}

export async function sendThreadCash(
  senderId: string,
  recipientId: string,
  amountCents: number,
  options: { conversationId?: string | null; note?: string | null; idempotencyKey: string },
): Promise<{ transferId: string }> {
  if (!Number.isInteger(amountCents) || amountCents < 1) {
    throw new ThreadCashError("Enter a valid Thread Cash amount.");
  }
  if (senderId === recipientId) {
    throw new ThreadCashError("You can't send Thread Cash to yourself.");
  }
  if (!options.idempotencyKey || options.idempotencyKey.length > 160) {
    throw new ThreadCashError("A valid idempotency key is required.", 400, "THREAD_CASH_IDEMPOTENCY_KEY_REQUIRED");
  }
  const note = options.note?.trim().slice(0, 140) || null;

  async function lookupTransferByKey(executor: DbExecutor): Promise<{ transferId: string } | null> {
    const [row] = await executor.select({ id: threadCashTransfers.id })
      .from(threadCashTransfers)
      .where(eq(threadCashTransfers.idempotencyKey, options.idempotencyKey))
      .limit(1);
    return row ? { transferId: row.id } : null;
  }

  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`thread-cash-balance:${senderId}`}))`);
      await assertThreadCashNotFrozen(tx, senderId);

      // Idempotency check, serialized by the advisory lock above so two
      // concurrent identical-key sends from the same sender can never both
      // reach the insert below.
      const existingByKey = await lookupTransferByKey(tx);
      if (existingByKey) return existingByKey;

      if (await isBlocked(tx, senderId, recipientId)) {
        throw new ThreadCashError("You can't send Thread Cash to this person.", 403, "THREAD_CASH_BLOCKED");
      }
      if (!(await isMutualFollow(tx, senderId, recipientId))) {
        throw new ThreadCashError(
          "You can only send Thread Cash to people who follow you back.",
          403,
          "THREAD_CASH_NOT_MUTUAL_FOLLOWERS",
        );
      }

      // Use `tx`, not the default pooled `db` — a second connection here
      // while still holding the sender's advisory lock can deadlock the
      // pool under concurrency (every other waiting sender-lock attempt
      // also holds its own connection while blocked on the same lock).
      const config = await getThreadCashConfig(tx);
      const [sender] = await tx.select({ createdAt: users.createdAt }).from(users).where(eq(users.clerkId, senderId)).limit(1);
      const accountAgeHours = sender ? (Date.now() - sender.createdAt.valueOf()) / 3_600_000 : 0;
      if (accountAgeHours < config.minAccountAgeHoursForSend) {
        throw new ThreadCashError(
          "Your account needs to be a little older before you can send Thread Cash.",
          403,
          "THREAD_CASH_ACCOUNT_TOO_NEW",
        );
      }
      // Only a real customer can send: a farm of fresh alt accounts with no
      // purchase can't relay their sign-up/check-in credit to one wallet.
      if (!(await hasPaidOrder(tx, senderId))) {
        throw new ThreadCashError(
          "You can send Thread Cash after your first order.",
          403,
          "THREAD_CASH_SENDER_NO_PAID_ORDER",
        );
      }

      const sendable = await sendableBalanceCents(tx, senderId);
      if (amountCents > sendable) {
        throw new ThreadCashError(
          sendable < await getBalanceCents(tx, senderId)
            ? "Some of your Thread Cash was received from a friend and can't be sent again."
            : `Insufficient Thread Cash. You have $${(sendable / 100).toFixed(2)}.`,
          400,
          "INSUFFICIENT_THREAD_CASH",
        );
      }

      const sentToday = await rollingWindowCents(tx, senderId, "send_sent");
      if (sentToday + amountCents > config.dailySendCapCents) {
        throw new ThreadCashError("You've reached today's Thread Cash sending limit.", 400, "THREAD_CASH_DAILY_SEND_CAP");
      }
      // Every send addressed to the recipient in the window, claimed or still
      // pending — counting only claimed ones would let several senders queue
      // past the cap and have it all claimed at once.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`thread-cash-send-receive:${recipientId}`}))`);
      const [inbound] = await tx.select({ total: sql<string>`COALESCE(SUM(${threadCashTransfers.amountCents}), 0)` })
        .from(threadCashTransfers)
        .where(and(
          eq(threadCashTransfers.recipientId, recipientId),
          inArray(threadCashTransfers.status, ["pending", "claimed"]),
          gt(threadCashTransfers.createdAt, sql`now() - interval '24 hours'`),
        ));
      const receivedTodayByRecipient = Number(inbound?.total ?? 0);
      if (receivedTodayByRecipient + amountCents > config.dailyReceiveCapCents) {
        throw new ThreadCashError("This person has reached today's Thread Cash receiving limit.", 400, "THREAD_CASH_DAILY_RECEIVE_CAP");
      }

      const [transfer] = await tx.insert(threadCashTransfers).values({
        senderId,
        recipientId,
        conversationId: options.conversationId ?? null,
        amountCents,
        note,
        status: "pending",
        idempotencyKey: options.idempotencyKey,
        expiresAt: new Date(Date.now() + THREAD_CASH_TRANSFER_EXPIRY_DAYS * 86_400_000),
      }).returning({ id: threadCashTransfers.id });

      // Promo first; the recipient later receives the same funding mix.
      await insertDebitEntry(tx, {
        buyerId: senderId,
        source: "send_sent",
        referenceId: transfer.id,
        note: note ? `Sent $${(amountCents / 100).toFixed(2)} Thread Cash: ${note}` : `Sent $${(amountCents / 100).toFixed(2)} Thread Cash`,
      }, amountCents, splitPromoFirst(amountCents, await getFundingBalances(tx, senderId)));
      return { transferId: transfer.id };
    });
  } catch (error: any) {
    // See redeemThreadCash: once a unique-constraint conflict aborts the
    // transaction, the winner is looked up fresh, outside it.
    if (isUniqueViolation(error)) {
      const winner = await lookupTransferByKey(db);
      if (winner) return winner;
    }
    throw error;
  }
}

/**
 * A LIVE gift: buyer → seller Thread Cash, instant and unconditional —
 * unlike sendThreadCash's friend-to-friend transfer this is never gated on
 * mutual follow (a viewer gifting a host they're watching doesn't follow
 * them back) and never sits pending a claim; it posts both the debit and
 * the credit in the same transaction. The seller's credit uses the
 * `'live_gift'` source cashOut.ts already expects (see its module doc) so
 * cashing out and the seller's Thread Cash history both see it correctly
 * with no further plumbing.
 */
export type LiveGiftResult = {
  giftId: string;
  grossCents: number;
  feeCents: number;
  /** What the seller was credited (gift minus Brandthread's cut). */
  netCents: number;
  /** False when this idempotency key was already used (nothing new moved). */
  created: boolean;
};

export async function sendLiveGift(
  buyerId: string,
  sellerId: string,
  streamId: string,
  amountCents: number,
  idempotencyKey: string,
  /** LIVE_GIFT_PLATFORM_FEE_BPS by default; injectable for tests. */
  feeBps: number = liveGiftFeeBps(),
): Promise<LiveGiftResult> {
  if (!Number.isInteger(amountCents) || amountCents < 1) {
    throw new ThreadCashError("Enter a valid Thread Cash amount.");
  }
  if (buyerId === sellerId) {
    throw new ThreadCashError("You can't gift yourself.");
  }
  if (!idempotencyKey || idempotencyKey.length > 160) {
    throw new ThreadCashError("A valid idempotency key is required.", 400, "THREAD_CASH_IDEMPOTENCY_KEY_REQUIRED");
  }

  async function lookupByKey(executor: DbExecutor): Promise<LiveGiftResult | null> {
    const [row] = await executor.select({ id: threadCashEntries.id, buyerId: threadCashEntries.buyerId, amountCents: threadCashEntries.amountCents })
      .from(threadCashEntries)
      .where(and(eq(threadCashEntries.idempotencyKey, idempotencyKey), eq(threadCashEntries.source, "live_gift_sent")))
      .limit(1);
    if (!row) return null;
    // Keys are unique across ALL entries; a key another user (or another
    // kind of write) already used must never read back as this gift
    // succeeding — that would report "sent" with nothing debited.
    if (row.buyerId !== buyerId) {
      throw new ThreadCashError("This request key was already used. Try again.", 409, "THREAD_CASH_IDEMPOTENCY_KEY_REUSED");
    }
    const [fee] = await executor.select({ feeCents: liveGiftPlatformFees.feeCents, netCents: liveGiftPlatformFees.netCents })
      .from(liveGiftPlatformFees)
      .where(eq(liveGiftPlatformFees.giftEntryId, row.id))
      .limit(1);
    const gross = -row.amountCents;
    // Gifts sent before the platform fee existed credited the seller in full.
    return { giftId: row.id, grossCents: gross, feeCents: fee?.feeCents ?? 0, netCents: fee?.netCents ?? gross, created: false };
  }

  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`thread-cash-balance:${buyerId}`}))`);
      await assertThreadCashNotFrozen(tx, buyerId);

      const existingByKey = await lookupByKey(tx);
      if (existingByKey) return existingByKey;

      if (await isBlocked(tx, buyerId, sellerId)) {
        throw new ThreadCashError("You can't send Thread Cash to this person.", 403, "THREAD_CASH_BLOCKED");
      }

      const config = await getThreadCashConfig(tx);
      const sendable = await sendableBalanceCents(tx, buyerId);
      if (amountCents > sendable) {
        throw new ThreadCashError(
          sendable < await getBalanceCents(tx, buyerId)
            ? "Some of your Thread Cash was received from a friend and can't be sent again."
            : `Insufficient Thread Cash. You have $${(sendable / 100).toFixed(2)}.`,
          400,
          "INSUFFICIENT_THREAD_CASH",
        );
      }

      // Same daily send/receive ceilings sendThreadCash enforces (one
      // combined "Thread Cash sent today" cap across friend-sends and live
      // gifts, not two independent ones a buyer could stack; and a receive
      // cap on the seller — cashable Thread Cash makes the anti-farming
      // reasoning that already applies to friend transfers matter here too).
      const sentTodayFriends = await rollingWindowCents(tx, buyerId, "send_sent");
      const sentTodayGifts = await liveGiftRollingWindowCents(tx, buyerId, "sent");
      if (sentTodayFriends + sentTodayGifts + amountCents > config.dailySendCapCents) {
        throw new ThreadCashError("You've reached today's Thread Cash sending limit.", 400, "THREAD_CASH_DAILY_SEND_CAP");
      }
      // The receive cap is per SELLER across every sender, so it must be
      // checked under a seller-scoped lock too — the buyer lock alone lets
      // two different buyers gifting at once both pass it. Lock order is
      // always buyer-balance → seller-receive (receive locks are never held
      // while taking a balance lock), so this can't deadlock.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`thread-cash-gift-receive:${sellerId}`}))`);
      // Gross gifts received: the net credits plus Brandthread's cut of them,
      // so the platform fee never lets a seller take in more than the cap.
      const [feesToday] = await tx
        .select({ total: sql<string>`COALESCE(SUM(${liveGiftPlatformFees.feeCents}), 0)` })
        .from(liveGiftPlatformFees)
        .where(and(eq(liveGiftPlatformFees.sellerId, sellerId), gt(liveGiftPlatformFees.createdAt, sql`now() - interval '24 hours'`)));
      const receivedTodayBySeller = await liveGiftRollingWindowCents(tx, sellerId, "received") + Number(feesToday?.total ?? 0);
      if (receivedTodayBySeller + amountCents > config.dailyReceiveCapCents) {
        throw new ThreadCashError("This seller has reached today's Thread Cash receiving limit.", 400, "THREAD_CASH_DAILY_RECEIVE_CAP");
      }

      // Promo first: a buyer's promo credit is gifted before any paid
      // Thread Cash, and the seller receives exactly that mix — promo stays
      // promo (spendable, never withdrawable); only the paid part is cashable.
      const split = splitPromoFirst(amountCents, await getFundingBalances(tx, buyerId));
      const debit = await insertDebitEntry(tx, {
        buyerId,
        source: "live_gift_sent",
        referenceId: streamId,
        idempotencyKey,
        note: `Sent $${(amountCents / 100).toFixed(2)} Thread Cash in a live`,
      }, amountCents, split);

      // Brandthread keeps LIVE_GIFT_PLATFORM_FEE_BPS of the gift; the seller
      // is credited the rest. Thread Cash isn't in the double-entry money
      // ledger, so the platform's share is recorded in live_gift_platform_fees.
      const { feeCents, netCents } = splitLiveGift(amountCents, feeBps);
      if (netCents > 0) {
        // Fee allocation preserves funding: promotional gifts can never
        // become withdrawable because of the new platform fee.
        const paidCents = Math.floor(split.paidCents * netCents / amountCents);
        await insertCreditRows(tx, {
          buyerId: sellerId,
          source: "live_gift",
          referenceId: streamId,
          note: `Received $${(netCents / 100).toFixed(2)} Thread Cash gift in a live`,
        }, { paidCents, promoCents: netCents - paidCents });
      }
      await tx.insert(liveGiftPlatformFees).values({
        giftEntryId: debit.id,
        streamId,
        buyerId,
        sellerId,
        grossCents: amountCents,
        feeBps: Math.min(9000, Math.max(0, Math.round(feeBps))),
        feeCents,
        netCents,
      });

      return { giftId: debit.id, grossCents: amountCents, feeCents, netCents, created: true };
    });
  } catch (error: any) {
    if (isUniqueViolation(error)) {
      const winner = await lookupByKey(db);
      if (winner) return winner;
    }
    throw error;
  }
}

export async function claimThreadCash(transferId: string, claimerId: string): Promise<{ amountCents: number }> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`thread-cash-transfer:${transferId}`}))`);
    const [transfer] = await tx.select().from(threadCashTransfers).where(eq(threadCashTransfers.id, transferId)).limit(1);
    if (!transfer) throw new ThreadCashError("This Thread Cash send could not be found.", 404, "THREAD_CASH_TRANSFER_NOT_FOUND");
    if (transfer.recipientId !== claimerId) {
      throw new ThreadCashError("This Thread Cash send is not addressed to you.", 403, "THREAD_CASH_TRANSFER_FORBIDDEN");
    }
    await assertThreadCashNotFrozen(tx, claimerId);

    if (transfer.status === "pending" && transfer.expiresAt && transfer.expiresAt.valueOf() <= Date.now()) {
      await expireOneTransfer(tx, transfer);
      throw new ThreadCashError("This Thread Cash send has expired and was returned to the sender.", 409, "THREAD_CASH_TRANSFER_EXPIRED");
    }
    if (transfer.status !== "pending") {
      throw new ThreadCashError("This Thread Cash send has already been claimed or is no longer available.", 409, "THREAD_CASH_TRANSFER_NOT_PENDING");
    }
    // Follow/block state can change between send and claim — re-check both.
    if (await isBlocked(tx, transfer.senderId, claimerId)) {
      throw new ThreadCashError("You can't claim this Thread Cash send.", 403, "THREAD_CASH_BLOCKED");
    }
    if (!(await isMutualFollow(tx, transfer.senderId, claimerId))) {
      throw new ThreadCashError(
        "You need to follow each other to claim this Thread Cash send.",
        403,
        "THREAD_CASH_NOT_MUTUAL_FOLLOWERS",
      );
    }

    const [claimed] = await tx.update(threadCashTransfers)
      .set({ status: "claimed", claimedAt: new Date() })
      .where(and(eq(threadCashTransfers.id, transferId), eq(threadCashTransfers.status, "pending")))
      .returning({ id: threadCashTransfers.id });
    if (!claimed) {
      throw new ThreadCashError("This Thread Cash send has already been claimed or is no longer available.", 409, "THREAD_CASH_TRANSFER_NOT_PENDING");
    }
    await insertCreditRows(tx, {
      buyerId: claimerId,
      source: "send_received",
      referenceId: transferId,
      note: `Received $${(transfer.amountCents / 100).toFixed(2)} Thread Cash`,
    }, await sentSplit(tx, transfer));
    return { amountCents: transfer.amountCents };
  });
}

/** The sender cancels a still-pending send; funds return immediately. */
export async function cancelThreadCash(transferId: string, senderId: string): Promise<void> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`thread-cash-transfer:${transferId}`}))`);
    const [transfer] = await tx.select().from(threadCashTransfers).where(eq(threadCashTransfers.id, transferId)).limit(1);
    if (!transfer) throw new ThreadCashError("This Thread Cash send could not be found.", 404, "THREAD_CASH_TRANSFER_NOT_FOUND");
    if (transfer.senderId !== senderId) {
      throw new ThreadCashError("This Thread Cash send is not yours to cancel.", 403, "THREAD_CASH_TRANSFER_FORBIDDEN");
    }
    const [cancelled] = await tx.update(threadCashTransfers)
      .set({ status: "cancelled", cancelledAt: new Date() })
      .where(and(eq(threadCashTransfers.id, transferId), eq(threadCashTransfers.status, "pending")))
      .returning({ id: threadCashTransfers.id });
    if (!cancelled) {
      throw new ThreadCashError("This Thread Cash send can no longer be cancelled.", 409, "THREAD_CASH_TRANSFER_NOT_PENDING");
    }
    await insertRestoreEntry(tx, {
      buyerId: senderId,
      source: "send_cancelled",
      referenceId: transferId,
      note: `Cancelled Thread Cash send of $${(transfer.amountCents / 100).toFixed(2)}`,
    }, await sentSplit(tx, transfer));
  });
}

/**
 * Account purge: every still-pending send to or from `clerkId` is cancelled
 * and returned to its sender exactly as a sender-initiated cancel would be
 * (status "cancelled" + a "send_cancelled" ledger credit). Ledger history is
 * never removed. Runs inside the caller's transaction.
 */
export async function cancelPendingThreadCashForAccount(tx: DbExecutor, clerkId: string): Promise<number> {
  const cancelled = await tx.update(threadCashTransfers)
    .set({ status: "cancelled", cancelledAt: new Date() })
    .where(and(
      eq(threadCashTransfers.status, "pending"),
      sql`(${threadCashTransfers.senderId} = ${clerkId} OR ${threadCashTransfers.recipientId} = ${clerkId})`,
    ))
    .returning();
  for (const t of cancelled) {
    // Back to exactly the funds the send used (paid stays paid), as cancelThreadCash does.
    await insertRestoreEntry(tx, {
      buyerId: t.senderId,
      source: "send_cancelled",
      referenceId: t.id,
      note: `Cancelled Thread Cash send of $${(t.amountCents / 100).toFixed(2)}`,
    }, await sentSplit(tx, t));
  }
  return cancelled.length;
}

async function expireOneTransfer(tx: DbExecutor, transfer: typeof threadCashTransfers.$inferSelect): Promise<boolean> {
  const [expired] = await tx.update(threadCashTransfers)
    .set({ status: "expired" })
    .where(and(eq(threadCashTransfers.id, transfer.id), eq(threadCashTransfers.status, "pending")))
    .returning({ id: threadCashTransfers.id });
  if (!expired) return false;
  await insertRestoreEntry(tx, {
    buyerId: transfer.senderId,
    source: "send_expired",
    referenceId: transfer.id,
    note: `Thread Cash send of $${(transfer.amountCents / 100).toFixed(2)} expired and was returned`,
  }, await sentSplit(tx, transfer));
  return true;
}

/** The funds a send debited from its sender (what the recipient or a refund gets). */
async function sentSplit(tx: DbExecutor, transfer: typeof threadCashTransfers.$inferSelect): Promise<FundingSplit> {
  const [debit] = await tx.select({ id: threadCashEntries.id, amountCents: threadCashEntries.amountCents, funding: threadCashEntries.funding })
    .from(threadCashEntries)
    .where(and(
      eq(threadCashEntries.buyerId, transfer.senderId),
      eq(threadCashEntries.source, "send_sent"),
      eq(threadCashEntries.referenceId, transfer.id),
    ))
    .limit(1);
  return debit ? entrySplit(tx, debit) : { promoCents: transfer.amountCents, paidCents: 0 };
}

/**
 * Proactively expires and refunds pending sends past their expiry, for
 * transfers the recipient never opens (claim-time also does this lazily for
 * the one transfer being claimed). Intended to run on a daily schedule
 * alongside the app's other maintenance jobs.
 */
export async function expirePendingThreadCashTransfers(now = new Date(), limit = 500): Promise<number> {
  const due = await db.select({ id: threadCashTransfers.id }).from(threadCashTransfers)
    .where(and(eq(threadCashTransfers.status, "pending"), sql`${threadCashTransfers.expiresAt} <= ${now}`))
    .limit(limit);
  let count = 0;
  for (const { id } of due) {
    const didExpire = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`thread-cash-transfer:${id}`}))`);
      const [transfer] = await tx.select().from(threadCashTransfers).where(eq(threadCashTransfers.id, id)).limit(1);
      if (!transfer || transfer.status !== "pending") return false;
      return expireOneTransfer(tx, transfer);
    });
    if (didExpire) count++;
  }
  return count;
}

import { createHash } from "node:crypto";
import { clerkClient } from "@clerk/express";
import { db, users } from "@workspace/db";
import { eq, sql } from "drizzle-orm";
import { personProfileIds } from "./accountProfiles";
import { logger } from "./logger";

export const UNDER_13_MESSAGE = "You must be at least 13 to use Brandthread.";
export const UNDERAGE_RETENTION_DAYS = 30;

/** Deliberately never store the input or DOB. Counsel must review hash retention. */
export function underageEmailHash(email: string): string {
  return createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
}

export async function blockUnderageEmails(emails: string[]): Promise<void> {
  for (const hash of new Set(emails.filter(Boolean).map(underageEmailHash))) {
    await db.execute(sql`INSERT INTO underage_email_blocks (email_hash) VALUES (${hash})
      ON CONFLICT (email_hash) DO UPDATE SET blocked_at =
        CASE WHEN underage_email_blocks.blocked_at <= now() - interval '30 days'
          THEN now() ELSE underage_email_blocks.blocked_at END`);
  }
}

export async function isUnderageEmailBlocked(email: string): Promise<boolean> {
  const result = await db.execute(sql`SELECT 1 FROM underage_email_blocks
    WHERE email_hash = ${underageEmailHash(email)}
      AND blocked_at > now() - interval '30 days' LIMIT 1`);
  return result.rows.length > 0;
}

/** No outbound mail to a known unverified/deleted account or blocked address.
 * Unknown addresses (e.g. guest receipts) retain their existing consent rules.
 * Lookup failures propagate: callers must fail closed, never send anyway.
 */
export async function mayEmailAfterAgeCheck(email: string): Promise<boolean> {
  if (await isUnderageEmailBlocked(email)) return false;
  const result = await db.execute(sql`SELECT 1 FROM users
    WHERE lower(trim(email)) = ${email.trim().toLowerCase()}
      AND (age_band IS NULL OR age_band NOT IN ('13_17', '18_plus')
        OR underage_blocked_at IS NOT NULL OR deleted_at IS NOT NULL) LIMIT 1`);
  return result.rows.length === 0;
}

/**
 * Purge the entire login, not just the selected buyer/seller profile.
 * The age flag is a durable retry marker until BOTH local and Clerk erasure
 * succeed. No grace period, commerce postponement or retained identity row.
 */
export async function eraseUnderageAccount(clerkId: string): Promise<void> {
  const { purgeAccount } = await import("./accountDeletion");
  await db.execute(sql`INSERT INTO underage_erasure_jobs (clerk_id) VALUES (${clerkId})
    ON CONFLICT DO NOTHING`);
  const ids = await personProfileIds(clerkId, { includeDeleted: true });
  // Mark every linked identity before doing any external work.
  for (const id of ids) {
    await db.update(users).set({
      ageBand: "under_13",
      underageBlockedAt: sql`CASE WHEN ${users.ageBand} = 'under_13'
        THEN ${users.underageBlockedAt} ELSE COALESCE(${users.underageBlockedAt}, now()) END`,
    })
      .where(eq(users.clerkId, id));
  }
  for (const id of ids) {
    const [row] = await db.select({ email: users.email }).from(users)
      .where(eq(users.clerkId, id)).limit(1);
    // Collect Clerk aliases too; changing the primary address cannot bypass this.
    let aliases: string[] = [];
    try {
      const identity = await clerkClient.users.getUser(id);
      // Never let an unverified secondary alias poison somebody else's email.
      aliases = identity.emailAddresses
        .filter((address) => address.verification?.status === "verified")
        .map((address) => address.emailAddress);
    } catch (error) {
      if ((error as { status?: number }).status !== 404) throw error;
    }
    await blockUnderageEmails([
      ...(row?.email && !row.email.endsWith("@deleted.brandthread.invalid") ? [row.email] : []),
      ...aliases,
    ]);
    await purgeAccount(id);
    try {
      await clerkClient.users.deleteUser(id);
    } catch (error) {
      if ((error as { status?: number }).status !== 404) throw error;
    }
    // Unlike voluntary deletion, there is no restore window or identity tombstone.
    await db.execute(sql`DELETE FROM account_profiles WHERE profile_clerk_id = ${id}`);
    await db.delete(users).where(eq(users.clerkId, id));
    await db.execute(sql`DELETE FROM underage_erasure_jobs WHERE clerk_id = ${id}`);
  }
  await db.execute(sql`DELETE FROM underage_erasure_jobs WHERE clerk_id = ${clerkId}`);
}

/** Catch existing blocked accounts and transient Clerk/database failures. */
export async function runUnderagePurge(): Promise<{ purged: number; failed: number }> {
  try {
    return await retryUnderagePurge();
  } catch {
    // The scheduler forwards errors to monitoring. Never forward a database
    // error: it may contain query parameters including auth subjects.
    throw new Error("Underage erasure retry unavailable");
  }
}

// One row per pending subject; retain the earliest known time across both
// sources. A legacy flag without a timestamp is explicitly unknown, not new.
export const pendingUnderageErasures = sql`SELECT clerk_id,
    min(queued_at) AS queued_at, bool_or(queued_at IS NULL) AS age_unknown
  FROM (
    SELECT clerk_id, queued_at FROM underage_erasure_jobs
    UNION ALL
    SELECT clerk_id, underage_blocked_at AS queued_at FROM users
      WHERE underage_blocked_at IS NOT NULL OR age_band = 'under_13'
  ) sources GROUP BY clerk_id`;

async function retryUnderagePurge(): Promise<{ purged: number; failed: number }> {
  await db.execute(sql`DELETE FROM underage_email_blocks
    WHERE blocked_at <= now() - interval '30 days'`);
  const result = await db.execute(sql`SELECT clerk_id FROM (${pendingUnderageErasures})
    pending ORDER BY age_unknown DESC, queued_at ASC NULLS FIRST LIMIT 100`);
  let purged = 0;
  let failed = 0;
  for (const row of result.rows) {
    try {
      await eraseUnderageAccount(row.clerk_id as string);
      purged++;
    } catch {
      failed++;
      // No email, DOB, name, auth subject or provider error payload in logs.
      logger.error({ job: "underagePurge" }, "Underage erasure failed; retry scheduled");
    }
  }
  return { purged, failed };
}

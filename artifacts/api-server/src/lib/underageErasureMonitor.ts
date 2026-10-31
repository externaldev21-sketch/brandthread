import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { logger } from "./logger";
import { pendingUnderageErasures } from "./underagePrivacy";

export const UNDERAGE_WARNING_SECONDS = 12 * 60 * 60;
export const UNDERAGE_CRITICAL_SECONDS = 18 * 60 * 60;
export const UNDERAGE_DEADLINE_SECONDS = 24 * 60 * 60;

export interface UnderageErasureHealth {
  pendingCount: number | null;
  unknownAgeCount: number | null;
  oldestAgeSeconds: number | null;
  status: "ok" | "warning" | "critical" | "overdue" | "unknown_age" | "unavailable";
}

/** Aggregates only: never return/log the queue, a hash or an auth subject. */
export async function checkUnderageErasureHealth(): Promise<UnderageErasureHealth> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([db.execute(sql`SELECT count(*)::int AS pending_count,
      count(*) FILTER (WHERE age_unknown)::int AS unknown_age_count,
      CASE WHEN min(queued_at) IS NULL THEN NULL ELSE
        greatest(0, extract(epoch FROM (now() - min(queued_at))))::float8 END AS oldest_age_seconds
      FROM (${pendingUnderageErasures}) pending`),
    new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error("Monitor timeout")), 10_000);
    })]);
    const row = result.rows[0];
    if (!row) throw new Error("Missing aggregate");
    const pendingCount = Number(row.pending_count);
    const unknownAgeCount = Number(row.unknown_age_count);
    const oldestAgeSeconds = pendingCount === 0 || row.oldest_age_seconds == null
      ? null : Math.floor(Number(row.oldest_age_seconds));
    if (!Number.isFinite(pendingCount) || !Number.isFinite(unknownAgeCount)
      || (oldestAgeSeconds !== null && !Number.isFinite(oldestAgeSeconds))) {
      throw new Error("Invalid aggregate");
    }
    const status = oldestAgeSeconds !== null && oldestAgeSeconds >= UNDERAGE_DEADLINE_SECONDS
      ? "overdue"
      : unknownAgeCount > 0 ? "unknown_age"
      : oldestAgeSeconds !== null && oldestAgeSeconds >= UNDERAGE_CRITICAL_SECONDS ? "critical"
      : oldestAgeSeconds !== null && oldestAgeSeconds >= UNDERAGE_WARNING_SECONDS ? "warning" : "ok";
    const health: UnderageErasureHealth = { pendingCount, unknownAgeCount, oldestAgeSeconds, status };
    const fields = { job: "underageErasureMonitor", ...health };
    if (status === "ok") {
      logger.info(fields, "Underage erasure monitor heartbeat");
    } else {
      // Synthetic error only: the existing Sentry bridge requires an Error
      // and error-level logging. Never attach a provider/database exception.
      logger.error({
        ...fields,
        errorCode: `UNDERAGE_ERASURE_${status.toUpperCase()}`,
        err: new Error(`Underage erasure monitor: ${status}`),
      }, "Underage erasure requires operator attention");
    }
    return health;
  } catch {
    logger.error({
      job: "underageErasureMonitor", status: "unavailable",
      errorCode: "UNDERAGE_ERASURE_MONITOR_UNAVAILABLE",
      err: new Error("Underage erasure monitor unavailable"),
    }, "Underage erasure backlog could not be checked");
    // Unknown is never reported as an empty, healthy queue.
    return { pendingCount: null, unknownAgeCount: null, oldestAgeSeconds: null, status: "unavailable" };
  } finally {
    clearTimeout(timeout);
  }
}

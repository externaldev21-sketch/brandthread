import { index, pgTable, text, timestamp } from "drizzle-orm/pg-core";

export const underageEmailBlocks = pgTable("underage_email_blocks", {
  emailHash: text("email_hash").primaryKey(),
  blockedAt: timestamp("blocked_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [index("underage_email_blocks_expiry_idx").on(table.blockedAt)]);

/** Temporary operational state, deleted as soon as the erasure succeeds. */
export const underageErasureJobs = pgTable("underage_erasure_jobs", {
  clerkId: text("clerk_id").primaryKey(),
  queuedAt: timestamp("queued_at", { withTimezone: true }).notNull().defaultNow(),
});

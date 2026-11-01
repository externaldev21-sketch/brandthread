import { pgTable, text, boolean, bigint, timestamp, index } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import type { z } from "zod/v4";

/** Derived scheduler only. The immutable ledger remains the source of funds. */
export const threadCashExpirySchedule = pgTable("thread_cash_expiry_schedule", {
  buyerId: text("buyer_id").primaryKey(),
  dirty: boolean("dirty").notNull().default(true),
  revision: bigint("revision", { mode: "number" }).notNull().default(0),
  nextExpiryAt: timestamp("next_expiry_at", { withTimezone: true }),
}, (t) => [
  index("thread_cash_expiry_schedule_dirty_idx").on(t.buyerId).where(sql`${t.dirty}`),
  index("thread_cash_expiry_schedule_due_idx").on(t.nextExpiryAt, t.buyerId).where(sql`${t.nextExpiryAt} IS NOT NULL`),
]);
export const insertThreadCashExpiryScheduleSchema = createInsertSchema(threadCashExpirySchedule);
export type ThreadCashExpirySchedule = typeof threadCashExpirySchedule.$inferSelect;
export type InsertThreadCashExpirySchedule = z.infer<typeof insertThreadCashExpiryScheduleSchema>;

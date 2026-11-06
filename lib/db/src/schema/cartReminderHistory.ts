import { sql } from "drizzle-orm";
import { check, integer, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { users } from "./index";

/** Durable per-product claims, independent of replace-on-sync cart rows. */
export const cartReminderHistory = pgTable("cart_reminder_history", {
  userId: text("user_id").notNull().references(() => users.clerkId, { onDelete: "cascade" }),
  productId: text("product_id").notNull(),
  reminderCount: integer("reminder_count").notNull().default(1),
  lastRemindedAt: timestamp("last_reminded_at", { withTimezone: true }).notNull(),
}, (table) => [
  primaryKey({ columns: [table.userId, table.productId] }),
  check("cart_reminder_history_reminder_count_check", sql`${table.reminderCount} BETWEEN 1 AND 2`),
]);

export const insertCartReminderHistorySchema = createInsertSchema(cartReminderHistory);
export type CartReminderHistory = typeof cartReminderHistory.$inferSelect;
export type InsertCartReminderHistory = typeof cartReminderHistory.$inferInsert;

import { sql } from "drizzle-orm";
import { pgTable, text, uuid, jsonb, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { orders } from "./index";

/** Durable exclusion between original-credit refunds and supplemental payouts. */
export const creditOperations = pgTable("credit_operations", {
  key: text("key").primaryKey(),
  orderId: uuid("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  state: text("state").notNull().default("active"),
  snapshot: jsonb("snapshot").$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, t => [
  uniqueIndex("credit_operations_one_active_order").on(t.orderId).where(sql`${t.state} = 'active'`),
]);
export const insertCreditOperationSchema = createInsertSchema(creditOperations).omit({ createdAt: true, updatedAt: true });
export type CreditOperation = typeof creditOperations.$inferSelect;

import { pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { users } from "./index";

export const publicIdentityApprovals = pgTable("public_identity_approvals", {
  ownerId: text("owner_id").notNull().references(() => users.clerkId, { onDelete: "cascade" }),
  surface: text("surface").notNull(),
  identity: text("identity").notNull(),
  approvedBy: text("approved_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.ownerId, t.surface, t.identity] })]);
export const insertPublicIdentityApprovalSchema = createInsertSchema(publicIdentityApprovals);
export type PublicIdentityApproval = typeof publicIdentityApprovals.$inferSelect;
export type InsertPublicIdentityApproval = typeof publicIdentityApprovals.$inferInsert;

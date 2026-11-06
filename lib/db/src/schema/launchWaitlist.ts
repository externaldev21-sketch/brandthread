import { sql } from 'drizzle-orm';
import { pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

/** Launch-email consent only. Separate from stock alerts and account invites. */
export const launchWaitlistSignups = pgTable('launch_waitlist_signups', {
  email: text('email').primaryKey(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  source: text('source').notNull().default('landing'),
  confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
  unsubscribedAt: timestamp('unsubscribed_at', { withTimezone: true }),
  confirmationTokenHash: text('confirmation_token_hash'),
  confirmationExpiresAt: timestamp('confirmation_expires_at', { withTimezone: true }),
  unsubscribeTokenHash: text('unsubscribe_token_hash'),
  confirmationSentAt: timestamp('confirmation_sent_at', { withTimezone: true }),
}, table => [
  uniqueIndex('launch_waitlist_email_lower_unique').on(sql`lower(${table.email})`),
  uniqueIndex('launch_waitlist_confirm_token_idx').on(table.confirmationTokenHash).where(sql`${table.confirmationTokenHash} IS NOT NULL`),
  uniqueIndex('launch_waitlist_unsubscribe_token_idx').on(table.unsubscribeTokenHash).where(sql`${table.unsubscribeTokenHash} IS NOT NULL`),
]);

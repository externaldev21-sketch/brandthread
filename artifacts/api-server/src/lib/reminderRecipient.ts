import { and, eq, isNull, isNotNull, or, sql } from "drizzle-orm";
import { db, users } from "@workspace/db";

/** Re-read before sending a nonessential reminder, not merely at discovery. */
export async function canReceiveReminder(userId: string): Promise<boolean> {
  const [user] = await db.select({ id: users.clerkId }).from(users).where(and(
    eq(users.clerkId, userId), isNull(users.deletedAt),
    isNull(users.suspendedAt), isNull(users.deletionRequestedAt),
  )).limit(1);
  return !!user;
}

/** Invites can address people without accounts; blocked existing users cannot. */
export async function canReceiveInviteReminder(email: string): Promise<boolean> {
  const [blocked] = await db.select({ id: users.clerkId }).from(users).where(and(
    sql`lower(${users.email}) = lower(${email})`,
    or(isNotNull(users.deletedAt), isNotNull(users.suspendedAt), isNotNull(users.deletionRequestedAt)),
  )).limit(1);
  return !blocked;
}

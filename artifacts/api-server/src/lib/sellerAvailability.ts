import { db, users } from "@workspace/db";
import { eq } from "drizzle-orm";
import { calendarDateKey, calendarDayStart, resolveUserTimezone } from "./userTimezone";
import { sellerPlanPausedUntil } from "./subscriptionPause";

export async function getSellerTimezone(sellerId: string): Promise<string> {
  const [seller] = await db.select({ userTimezone: users.timezone, quietHoursTimezone: users.quietHoursTimezone })
    .from(users).where(eq(users.clerkId, sellerId)).limit(1);
  return resolveUserTimezone(seller ?? {});
}

/** Normalize legacy midnight-UTC dates as well as newly stored local midnights. */
export function vacationReturnAt(date: Date, timeZone: string): Date {
  return calendarDayStart(calendarDateKey(date, timeZone), timeZone);
}

export interface SellerVacationStatus {
  active: boolean;
  message: string;
  until: Date | null;
}

const DEFAULT_VACATION_MESSAGE =
  "This seller is currently away and is not accepting new purchases or messages.";

export async function getSellerVacationStatus(
  sellerId: string,
  now = new Date(),
): Promise<SellerVacationStatus> {
  const [seller] = await db
    .select({
      vacationMode: users.vacationMode,
      vacationMessage: users.vacationMessage,
      vacationUntil: users.vacationUntil,
      userTimezone: users.timezone,
      quietHoursTimezone: users.quietHoursTimezone,
    })
    .from(users)
    .where(eq(users.clerkId, sellerId))
    .limit(1);

  const until = seller?.vacationUntil ? vacationReturnAt(seller.vacationUntil, resolveUserTimezone(seller)) : null;
  if (!seller?.vacationMode) {
    return { active: false, message: "", until };
  }

  if (until && until.getTime() <= now.getTime()) {
    const pausedUntil = await sellerPlanPausedUntil(sellerId, now);
    if (pausedUntil) {
      return { active: true, message: seller.vacationMessage?.trim() || DEFAULT_VACATION_MESSAGE, until: pausedUntil };
    }
    await db
      .update(users)
      .set({ vacationMode: false, vacationUntil: null, updatedAt: now })
      .where(eq(users.clerkId, sellerId));
    return { active: false, message: "", until: null };
  }

  return {
    active: true,
    message: seller.vacationMessage?.trim() || DEFAULT_VACATION_MESSAGE,
    until,
  };
}

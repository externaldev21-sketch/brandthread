/** Type-specific signed opt-outs; transactional email preferences are untouched. */
import { eq, sql } from "drizzle-orm";
import { db, users } from "@workspace/db";
import { signToken, verifyToken } from "./emailMarketing/tokens";
import { getWebOrigin } from "./webOrigin";

export const MARKETING_EMAIL_TYPES = ["cart", "seller_winback", "review_request", "seller_activation"] as const;
export type MarketingEmailType = typeof MARKETING_EMAIL_TYPES[number];
const PREFIX = "brandthread-email:";
export function marketingMailingAddress(): string | null {
  // TODO(operator): set BRANDTHREAD_MAILING_ADDRESS to the real public postal
  // address before enabling marketing delivery. Never use a placeholder.
  return process.env.BRANDTHREAD_MAILING_ADDRESS?.trim() || null;
}
export function marketingEmailEnabled(preferences: unknown, type: MarketingEmailType): boolean {
  return (preferences as Record<string, unknown> | null)?.[`email:${type}`] !== false;
}
export function marketingUnsubscribeUrl(userId: string, type: MarketingEmailType): string | null {
  try {
    const token = signToken("unsub", `${PREFIX}${type}:${userId}`);
    return `${getWebOrigin()}/api/public/emails/unsubscribe/${encodeURIComponent(token)}`;
  } catch { return null; }
}
export function marketingSubscriptionFromToken(token: unknown): { userId: string; type: MarketingEmailType } | null {
  const raw = verifyToken("unsub", token);
  if (!raw?.startsWith(PREFIX)) return null;
  const rest = raw.slice(PREFIX.length);
  const separator = rest.indexOf(":");
  const type = rest.slice(0, separator) as MarketingEmailType;
  const userId = rest.slice(separator + 1);
  return separator > 0 && userId && MARKETING_EMAIL_TYPES.includes(type) ? { userId, type } : null;
}
export async function unsubscribeMarketingEmail(userId: string, type: MarketingEmailType): Promise<void> {
  await db.update(users).set({
    notificationPreferences: sql`(COALESCE(${users.notificationPreferences}::jsonb, '{}'::jsonb) || ${JSON.stringify({ [`email:${type}`]: false })}::jsonb)::json`,
  }).where(eq(users.clerkId, userId));
}

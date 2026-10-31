import { db, users, userSettings } from "@workspace/db";
import { eq, sql } from "drizzle-orm";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Preserve either historical opt-out until the person explicitly changes it. */
export function resolveLoginAlerts(preferences: unknown, settings: unknown): boolean {
  const pref = preferences as Record<string, unknown> | null;
  const legacy = settings as Record<string, unknown> | null;
  return pref?.login_alerts !== false && legacy?.loginAlerts !== false;
}

/** notificationPreferences.login_alerts is canonical; settings is its compatibility alias. */
export async function getLoginAlerts(userId: string): Promise<boolean> {
  // Indexed scalar reads share one snapshot and preserve the sparse settings
  // API's default even before /auth/sync has created the local user row.
  const result = await db.execute(sql`SELECT
    (SELECT ${users.notificationPreferences} FROM ${users} WHERE ${users.clerkId} = ${userId} LIMIT 1) AS prefs,
    (SELECT ${userSettings.settings} FROM ${userSettings} WHERE ${userSettings.userId} = ${userId} LIMIT 1) AS settings`);
  const row = result.rows[0];
  return resolveLoginAlerts(row?.prefs, row?.settings);
}

/** Caller holds the user row lock; both API representations change atomically. */
export async function writeLoginAlerts(tx: Transaction, userId: string, enabled: boolean): Promise<void> {
  await tx.update(users).set({
    notificationPreferences: sql`coalesce(${users.notificationPreferences}::jsonb, '{}'::jsonb) || ${JSON.stringify({ login_alerts: enabled })}::jsonb`,
  }).where(eq(users.clerkId, userId));
  const alias = { loginAlerts: enabled };
  await tx.insert(userSettings).values({ userId, settings: alias, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: userSettings.userId,
      set: {
        settings: sql`coalesce(${userSettings.settings}::jsonb, '{}'::jsonb) || ${JSON.stringify(alias)}::jsonb`,
        updatedAt: new Date(),
      },
    });
}

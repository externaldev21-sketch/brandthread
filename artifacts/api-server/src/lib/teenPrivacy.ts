import { sql, type SQL } from "drizzle-orm";
import { db, users } from "@workspace/db";

/** A one-time default, not a recurring reset of the person's privacy choices. */
export async function applyTeenPrivacyDefaults(userId: string): Promise<void> {
  await db.execute(sql`UPDATE users SET is_private = true,
    privacy_settings = COALESCE(privacy_settings, '{}'::jsonb)
      || '{"whoCanSeePosts":"friends","teenDefaultsApplied":true}'::jsonb
    WHERE clerk_id = ${userId} AND age_band = '13_17'
      AND COALESCE(privacy_settings->>'teenDefaultsApplied', 'false') <> 'true'`);
}

/** Discovery is directional: the teen must follow the viewer, not vice versa. */
export function teenVisibleTo(viewerId: string | null): SQL {
  return sql`(${users.ageBand} IS DISTINCT FROM '13_17' OR ${users.clerkId} = ${viewerId}
    OR EXISTS (SELECT 1 FROM follows teen_follow
      WHERE teen_follow.follower_id = ${users.clerkId}
        AND teen_follow.following_id = ${viewerId}))`;
}

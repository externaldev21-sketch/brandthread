/**
 * Expo Push Notification sender.
 * Calls https://exp.host/--/api/v2/push/send in chunks of 100.
 * Does not throw — push delivery is best-effort.
 */
import { withRetry } from "./retry";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const CHUNK_SIZE = 100;

export interface PushMessage {
  to: string;            // Expo push token, e.g. "ExponentPushToken[...]"
  title: string;
  body: string;
  data?: Record<string, unknown>;
  sound?: "default" | null;
  badge?: number;
  channelId?: string;    // Android
}

export async function sendPushNotifications(
  messages: PushMessage[]
): Promise<{ sent: number; errors: number }> {
  // Even callers sending tokens directly must pass the account's age gate.
  const eligible: PushMessage[] = [];
  try {
    for (const message of messages) {
      const result = await db.execute(sql`SELECT 1 FROM push_tokens p
        JOIN users u ON u.clerk_id = p.user_id WHERE p.token = ${message.to}
          AND p.is_active = true AND u.age_band IN ('13_17', '18_plus')
          AND u.underage_blocked_at IS NULL AND u.deleted_at IS NULL LIMIT 1`);
      if (result.rows.length > 0) eligible.push(message);
    }
  } catch {
    return { sent: 0, errors: messages.length };
  }
  messages = eligible;
  let sent = 0;
  let errors = 0;

  for (let i = 0; i < messages.length; i += CHUNK_SIZE) {
    const chunk = messages.slice(i, i + CHUNK_SIZE);
    try {
      // Sending the same chunk of Expo push tokens twice on a transient
      // network failure is a possible duplicate notification, not a
      // duplicate charge or state change, so retrying here is acceptable.
      const res = await withRetry(
        () => fetch(EXPO_PUSH_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            "Accept-Encoding": "gzip, deflate",
          },
          body: JSON.stringify(chunk),
        }),
        { label: "sendPush.expoSend" },
      );
      if (res.ok) {
        const json = await res.json() as { data?: { status: string }[] };
        // Each item in data[] has a status of 'ok' or 'error'
        const data: { status: string }[] = json?.data ?? [];
        sent   += data.filter((d) => d.status === "ok").length;
        errors += data.filter((d) => d.status !== "ok").length;
      } else {
        errors += chunk.length;
      }
    } catch {
      errors += chunk.length;
    }
  }

  return { sent, errors };
}

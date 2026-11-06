import { Router } from "express";
import { db, pool } from "@workspace/db";
import { sql } from "drizzle-orm";
import { requireAuth } from "../middlewares/requireAuth";
import { isPlatformAdmin } from "../lib/platformAdmin";
import { actorOf, recordAdminAction } from "../lib/admin/audit";

type FeatureFlagRow = {
  key: string;
  enabled: boolean;
  description: string;
  updated_at: Date;
};

const router = Router();
const KEY_PATTERN = /^[a-z][A-Za-z0-9_]{1,63}$/;

/**
 * Flags seeded as placeholders whose feature does not exist yet. Turning one
 * on would report success while nothing happens, so enabling is refused with
 * a clear reason until the feature is built (then remove it from this map).
 */
export const UNIMPLEMENTED_FLAGS: Readonly<Record<string, string>> = {
  // Migration 091: deliberately left unbuilt; the agent is guaranteed never to
  // move money (routes/__tests__/brandthread-agent-no-money.test.ts).
  brandthreadAgentWelcomeBonus:
    "The Brandthread Agent welcome bonus isn't built yet, so this flag can't be turned on.",
};

router.get("/", async (_req, res, next) => {
  try {
    const result = await pool.query<FeatureFlagRow>(
      `SELECT key, enabled, description, updated_at
       FROM feature_flags
       ORDER BY key`,
    );
    res.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
    res.json({
      flags: Object.fromEntries(result.rows.map((row) => [row.key, row.enabled])),
      updatedAt: result.rows.reduce<Date | null>(
        (latest, row) => (!latest || row.updated_at > latest ? row.updated_at : latest),
        null,
      ),
    });
  } catch (error) {
    next(error);
  }
});

router.put("/:key", requireAuth, async (req, res, next) => {
  if (!(await isPlatformAdmin((req as any).clerkUserId))) {
    res.status(403).json({ code: "ADMIN_REQUIRED", message: "Platform admin access required." });
    return;
  }
  const rawKey = req.params.key;
  const key = Array.isArray(rawKey) ? rawKey[0] : rawKey;
  const enabled = req.body?.enabled;
  if (!KEY_PATTERN.test(key) || typeof enabled !== "boolean") {
    res.status(400).json({
      code: "INVALID_FEATURE_FLAG",
      message: "Provide a valid feature key and a boolean enabled value.",
    });
    return;
  }
  if (enabled && Object.prototype.hasOwnProperty.call(UNIMPLEMENTED_FLAGS, key)) {
    res.status(409).json({ code: "FEATURE_NOT_IMPLEMENTED", message: UNIMPLEMENTED_FLAGS[key] });
    return;
  }

  try {
    const updated = await db.transaction(async (tx) => {
      const result = await tx.execute<FeatureFlagRow>(sql`
       INSERT INTO feature_flags (key, enabled, description, updated_by, updated_at)
       VALUES (${key}, ${enabled}, ${typeof req.body?.description === "string" ? req.body.description.slice(0, 240) : ""}, ${(req as any).clerkUserId}, now())
       ON CONFLICT (key) DO UPDATE
       SET enabled = EXCLUDED.enabled,
           description = CASE
             WHEN EXCLUDED.description = '' THEN feature_flags.description
             ELSE EXCLUDED.description
           END,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()
       RETURNING key, enabled, description, updated_at`);
      await recordAdminAction(actorOf(req), {
        action: "feature_flag.update", targetType: "feature_flag", targetId: key,
        summary: `Set ${key} to ${enabled}`,
        metadata: { enabled },
      }, tx);
      return result.rows[0];
    });
    res.json(updated);
  } catch (error) {
    next(error);
  }
});

export default router;
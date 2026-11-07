/**
 * Seller Vacation Mode
 *
 * GET /api/seller/vacation  — current vacation mode state
 * PUT /api/seller/vacation  — set { vacationMode, vacationMessage?, vacationUntil? }
 */
import { Router } from "express";
import { db, users } from "@workspace/db";
import { eq } from "drizzle-orm";
import { requireAuth } from "../middlewares/requireAuth";
import { getSellerTimezone, vacationReturnAt } from "../lib/sellerAvailability";
import { calendarDayStart, localDateKey } from "../lib/userTimezone";
import { pausedPlanMessage, sellerPlanPausedUntil } from "../lib/subscriptionPause";
import { cappedUnknown, looseBody, optText, validateBody } from "../middlewares/bodySchemas";

const router = Router();

// Shape + size guards; the handler requires a boolean vacationMode itself.
const vacationBody = looseBody({
  vacationMode:    cappedUnknown(10),
  vacationMessage: optText(300),
  vacationUntil:   cappedUnknown(100),
});
router.use(requireAuth);

// GET /api/seller/vacation
router.get("/", async (req, res) => {
  const clerkId = (req as any).clerkUserId as string;

  const [user] = await db
    .select({
      vacationMode:    users.vacationMode,
      vacationMessage: users.vacationMessage,
      vacationUntil:   users.vacationUntil,
    })
    .from(users)
    .where(eq(users.clerkId, clerkId))
    .limit(1);

  if (!user) return res.status(404).json({ error: "User not found" });
  const timeZone = await getSellerTimezone(clerkId);
  const planPausedUntil = await sellerPlanPausedUntil(clerkId);
  const pauseInfo = {
    planPausedUntil: planPausedUntil?.toISOString() ?? null,
    planPauseMessage: planPausedUntil ? pausedPlanMessage(planPausedUntil, timeZone) : null,
  };
  if (user.vacationUntil) user.vacationUntil = vacationReturnAt(user.vacationUntil, timeZone);

  // Auto-clear expired vacation mode
  if (!planPausedUntil && user.vacationMode && user.vacationUntil && user.vacationUntil.getTime() <= Date.now()) {
    await db
      .update(users)
      .set({ vacationMode: false, vacationUntil: null, updatedAt: new Date() })
      .where(eq(users.clerkId, clerkId));
    return res.json({ vacationMode: false, vacationMessage: user.vacationMessage, vacationUntil: null, ...pauseInfo });
  }

  return res.json({ ...user, vacationUntil: user.vacationUntil ? localDateKey(user.vacationUntil, timeZone) : null, ...pauseInfo });
});

// PUT /api/seller/vacation
router.put("/", (req, res, next) => {
  if (typeof req.body?.vacationMessage === "string" && req.body.vacationMessage.length > 300) {
    res.status(400).json({ error: "Keep your away message to 300 characters or fewer." }); return;
  }
  next();
}, validateBody(vacationBody), async (req, res) => {
  const clerkId = (req as any).clerkUserId as string;
  const { vacationMode, vacationMessage, vacationUntil } = req.body as {
    vacationMode?:    boolean;
    vacationMessage?: string;
    vacationUntil?:   string | null;
  };

  if (typeof vacationMode !== "boolean") {
    return res.status(400).json({ error: "vacationMode (boolean) required" });
  }
  // An unparseable date would otherwise reach the DB as Invalid Date and 500.
  let until: Date | null = null;
  const timeZone = await getSellerTimezone(clerkId);
  if (vacationUntil !== undefined && vacationUntil !== null && vacationUntil !== "") {
    try {
      until = typeof vacationUntil !== "string" ? null
        : /^\d{4}-\d{2}-\d{2}$/.test(vacationUntil) ? calendarDayStart(vacationUntil, timeZone)
          : vacationReturnAt(new Date(vacationUntil), timeZone);
    } catch { until = null; }
    if (!until || Number.isNaN(until.getTime())) {
      return res.status(400).json({ error: "vacationUntil must be an ISO date or null" });
    }
  }
  const pausedUntil = await sellerPlanPausedUntil(clerkId);
  // The picker sends a calendar day. On the resume day retain the precise
  // billing-resume instant instead of reopening at that day's midnight.
  if (pausedUntil && until && localDateKey(until, timeZone) === localDateKey(pausedUntil, timeZone)) {
    until = pausedUntil;
  }
  if (vacationMode && until && until.getTime() <= Date.now()) {
    return res.status(400).json({ error: "Choose a return date after today." });
  }
  if (pausedUntil && (!vacationMode || (until && until.getTime() < pausedUntil.getTime()))) {
    return res.status(409).json({
      error: pausedPlanMessage(pausedUntil, timeZone),
      code: "PLAN_PAUSED", planPausedUntil: pausedUntil.toISOString(),
    });
  }

  const [updated] = await db
    .update(users)
    .set({
      vacationMode,
      vacationMessage: vacationMessage?.trim() || null,
      vacationUntil:   until,
      updatedAt:       new Date(),
    })
    .where(eq(users.clerkId, clerkId))
    .returning({
      vacationMode:    users.vacationMode,
      vacationMessage: users.vacationMessage,
      vacationUntil:   users.vacationUntil,
    });

  return res.json({ ...updated, vacationUntil: updated?.vacationUntil ? localDateKey(updated.vacationUntil, timeZone) : null });
});

export default router;

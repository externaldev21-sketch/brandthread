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
import { cappedUnknown, looseBody, optText, validateBody } from "../middlewares/bodySchemas";

const router = Router();

// Shape + size guards; the handler requires a boolean vacationMode itself.
const vacationBody = looseBody({
  vacationMode:    cappedUnknown(10),
  vacationMessage: optText(10_000),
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
  if (user.vacationUntil) user.vacationUntil = vacationReturnAt(user.vacationUntil, timeZone);

  // Auto-clear expired vacation mode
  if (user.vacationMode && user.vacationUntil && user.vacationUntil.getTime() <= Date.now()) {
    await db
      .update(users)
      .set({ vacationMode: false, vacationUntil: null, updatedAt: new Date() })
      .where(eq(users.clerkId, clerkId));
    return res.json({ vacationMode: false, vacationMessage: user.vacationMessage, vacationUntil: null });
  }

  return res.json({ ...user, vacationUntil: user.vacationUntil ? localDateKey(user.vacationUntil, timeZone) : null });
});

// PUT /api/seller/vacation
router.put("/", validateBody(vacationBody), async (req, res) => {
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
  if (vacationMode && until && until.getTime() <= Date.now()) {
    return res.status(400).json({ error: "Choose a return date after today." });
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

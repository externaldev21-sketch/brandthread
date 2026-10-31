import { getAuth } from "@clerk/express";
import { db, users } from "@workspace/db";
import { eq } from "drizzle-orm";
import type { RequestHandler } from "express";
import { UNDER_13_MESSAGE } from "../lib/underagePrivacy";

// Only identity/age setup, legal acceptance and erasure are available before age.
const BOOTSTRAP = new Set([
  "/auth/sync", "/auth/me", "/auth/age", "/auth/account",
  "/auth/account/eligibility", "/auth/account/reauth", "/auth/account/deletion-code",
  "/auth/account/deletion-check",
  "/auth/accept-terms", "/auth/terms", "/healthz",
]);

export const requireAgeAnswer: RequestHandler = async (req, res, next) => {
  const { userId } = getAuth(req);
  const deletion = /^\/(?:auth\/account|public\/account-deletion)(?:\/|$)/.test(req.path)
    || (req.method === "DELETE" && req.path === "/accounts/login")
    || (req.method === "GET" && req.path === "/accounts");
  if (!userId || BOOTSTRAP.has(req.path) || deletion) { next(); return; }
  try {
    const [user] = await db.select({
      ageBand: users.ageBand, blockedAt: users.underageBlockedAt, deletedAt: users.deletedAt,
    }).from(users).where(eq(users.clerkId, userId)).limit(1);
    if (user?.ageBand === "under_13" || user?.blockedAt) {
      res.status(403).json({ error: UNDER_13_MESSAGE, code: "AGE_UNDER_13" });
      return;
    }
    if (!user || user.deletedAt || !["13_17", "18_plus"].includes(user.ageBand ?? "")) {
      res.status(403).json({ error: "Enter your date of birth to continue.", code: "AGE_REQUIRED" });
      return;
    }
    next();
  } catch (error) { next(error); }
};

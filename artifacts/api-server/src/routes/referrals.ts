/**
 * Referral / invite-code system ("Give $5, get $5" Thread Cash).
 *
 * GET  /api/referrals/invite/:code — PUBLIC: count an invite-link click, say if the code is valid
 * GET  /api/referrals/code      — get (or lazily generate) my invite code + shareable link
 * GET  /api/referrals/stats     — my invitees with status, pending vs earned Thread Cash
 * POST /api/referrals/apply     — apply an invite code (call once after signup)
 *
 * Reward timing (see lib/referrals/policy.ts): the invitee gets $5 Thread Cash
 * on joining; the inviter gets $5 when the invitee's first order of $10 or
 * more is paid (hook: qualifyReferralForOrderSafe in routes/webhooks.ts). The
 * inviter's 500 loyalty points on join are unchanged.
 */
import { Router } from "express";
import crypto from "node:crypto";
import { db, users, referrals } from "@workspace/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { requireAuth } from "../middlewares/requireAuth";
import { rateLimit, consumeRateLimitBucket } from "../middlewares/rateLimit";
import { applyReferralCode } from "../lib/referrals/rewards";
import { threadCashEarnPauseReason } from "../lib/threadCash/earnGate";
import { notifyReferralJoined } from "../lib/activityEvents";
import { optionalViewerId } from "../lib/safety";
import { personProfileIds } from "../lib/accountProfiles";
import {
  REFERRAL_INVITEE_REWARD_CENTS,
  REFERRAL_INVITER_REWARD_CENTS,
  REFERRAL_JOIN_POINTS,
  REFERRAL_MAX_PAID_PER_INVITER,
  REFERRAL_MIN_ORDER_CENTS,
  formatCents,
  generateInviteCode,
  inviteLink,
  normalizeInviteCode,
} from "../lib/referrals/policy";
import { redeemAdminInviteCode } from "../lib/admin/inviteCodes";
import { cappedUnknown, looseBody, validateBody } from "../middlewares/bodySchemas";

const router = Router();

// Shape + size guards; the handler normalises and looks up the code.
const applyReferralBody = looseBody({ code: cappedUnknown(200), expectedClerkId: cappedUnknown(200) });

const rewardTerms = {
  inviteeRewardCents: REFERRAL_INVITEE_REWARD_CENTS,
  inviterRewardCents: REFERRAL_INVITER_REWARD_CENTS,
  minOrderCents: REFERRAL_MIN_ORDER_CENTS,
  joinPoints: REFERRAL_JOIN_POINTS,
  maxPaidReferrals: REFERRAL_MAX_PAID_PER_INVITER,
};

async function currentRewardTerms() {
  const rewardsPaused = !!(await threadCashEarnPauseReason());
  return {
    ...rewardTerms, rewardsPaused,
    inviteeRewardCents: rewardsPaused ? 0 : REFERRAL_INVITEE_REWARD_CENTS,
    inviterRewardCents: rewardsPaused ? 0 : REFERRAL_INVITER_REWARD_CENTS,
  };
}

// ─── GET /api/referrals/invite/:code (public) ─────────────────────────────────
// Lightweight link-click tracking for the invite landing/deep link. Returns no
// personal data about the inviter — only whether the code exists.
router.get("/invite/:code", rateLimit("public-read"), async (req, res) => {
  const code = normalizeInviteCode(req.params.code);
  if (!code) {
    res.status(404).json({ valid: false });
    return;
  }
  const [inviter] = await db.select({ clerkId: users.clerkId }).from(users)
    .where(eq(users.inviteCode, code)).limit(1);
  if (!inviter) {
    res.status(404).json({ valid: false });
    return;
  }
  const agent = req.get("user-agent") ?? "";
  const bot = !agent || /bot|spider|crawl|preview|facebookexternalhit|whatsapp|telegram|slack|discord|curl|wget|python|headless|^node$|undici/i.test(agent);
  const viewer = optionalViewerId(req);
  const ownVisit = viewer ? (await personProfileIds(viewer)).includes(inviter.clerkId) : false;
  if (!bot && !ownVisit) {
    const day = new Date().toISOString().slice(0, 10);
    const visitor = crypto.createHash("sha256")
      .update(`${req.ip || req.socket.remoteAddress || "unknown"}\0${agent}`).digest("hex");
    try {
      const claim = await consumeRateLimitBucket(`invite-click:${code}:${day}:${visitor}`, {
        id: "public-read", windowMs: 86_400_000, limit: 1, message: "",
      });
      if (claim.count === 1) await db.update(users)
        .set({ inviteLinkClicks: sql`${users.inviteLinkClicks} + 1`, inviteLastClickedAt: new Date() })
        .where(eq(users.clerkId, inviter.clerkId));
    } catch (err) {
      // Analytics failure must never make a valid invite unusable.
      req.log?.warn({ err }, "Invite click tracking failed");
    }
  }
  res.set("Cache-Control", "no-store");
  const terms = await currentRewardTerms();
  res.json({ valid: true, code, rewardsPaused: terms.rewardsPaused, terms });
});

router.use(requireAuth);

// ─── GET /api/referrals/code ──────────────────────────────────────────────────
// Returns the caller's invite code, generating one lazily on first call.
router.get("/code", async (req, res) => {
  const myId = (req as any).clerkUserId as string;

  const [user] = await db
    .select({ inviteCode: users.inviteCode, username: users.username, brandName: users.brandName, displayName: users.displayName })
    .from(users)
    .where(eq(users.clerkId, myId))
    .limit(1);

  if (!user) {
    res.status(404).json({ error: "User not found — call /auth/sync first" });
    return;
  }

  let code = user.inviteCode;

  if (!code) {
    // Lazily generate a unique code (max 10 attempts before giving up). The
    // conditional update means two racing requests can't overwrite each other.
    for (let i = 0; i < 10 && !code; i++) {
      const candidate = generateInviteCode();
      try {
        const updated = await db
          .update(users)
          .set({ inviteCode: candidate, updatedAt: new Date() })
          .where(and(eq(users.clerkId, myId), sql`${users.inviteCode} IS NULL`))
          .returning({ inviteCode: users.inviteCode });
        if (updated[0]) {
          code = updated[0].inviteCode;
        } else {
          const [again] = await db.select({ inviteCode: users.inviteCode }).from(users)
            .where(eq(users.clerkId, myId)).limit(1);
          code = again?.inviteCode ?? null;
        }
      } catch (err: any) {
        if (err?.code === "23505" || err?.cause?.code === "23505") continue; // collision: retry
        throw err;
      }
    }
    if (!code) {
      res.status(500).json({ error: "Could not generate invite code — try again" });
      return;
    }
  }

  const senderName = user.displayName || user.brandName || (user.username ? `@${user.username}` : "someone");
  const link = inviteLink(code);
  const terms = await currentRewardTerms();

  res.json({
    code,
    link,
    rewardsPaused: terms.rewardsPaused,
    terms,
    /** Pre-composed share text — mobile client can pass directly to Share API */
    shareText: `${senderName} invited you to Brandthread. ${terms.rewardsPaused ? "Join Brandthread with my link." : `Join with my link and get ${formatCents(REFERRAL_INVITEE_REWARD_CENTS)} Thread Cash.`}\n\nUse invite code ${code} or tap: ${link}`,
  });
});

// ─── GET /api/referrals/stats ─────────────────────────────────────────────────
router.get("/stats", async (req, res) => {
  const myId = (req as any).clerkUserId as string;

  const [me] = await db
    .select({ clicks: users.inviteLinkClicks })
    .from(users)
    .where(eq(users.clerkId, myId))
    .limit(1);

  const rows = await db
    .select({
      inviteeId: referrals.inviteeId,
      joinedAt: referrals.joinedAt,
      status: referrals.status,
      inviterRewardCents: referrals.inviterRewardCents,
      rewardedAt: referrals.rewardedAt,
    })
    .from(referrals)
    .where(eq(referrals.inviterId, myId));

  const earnedCents = rows.reduce((sum, r) => sum + r.inviterRewardCents, 0);
  const rewardedCount = rows.filter((r) => r.status === "rewarded").length;
  const pendingCount = rows.filter((r) => r.status === "pending").length;
  // Pending cash only counts friends the inviter can still be paid for.
  const payableSlots = Math.max(0, REFERRAL_MAX_PAID_PER_INVITER - rewardedCount);
  const pendingCents = Math.min(pendingCount, payableSlots) * REFERRAL_INVITER_REWARD_CENTS;

  const terms = await currentRewardTerms();
  const base = {
    rewardsPaused: terms.rewardsPaused,
    total: rows.length,
    clicks: me?.clicks ?? 0,
    earnedCents,
    pendingCents: terms.rewardsPaused ? 0 : pendingCents,
    terms,
    /** Loyalty points earned on joins (500 each), unchanged from before. */
    pointsEarned: rows.length * REFERRAL_JOIN_POINTS,
  };

  if (rows.length === 0) {
    res.json({ ...base, referrals: [] });
    return;
  }

  // Hydrate with invitee names
  const inviteeIds = rows.map((r) => r.inviteeId);
  const profiles = await db
    .select({ clerkId: users.clerkId, brandName: users.brandName, username: users.username, displayName: users.displayName })
    .from(users)
    .where(inArray(users.clerkId, inviteeIds));

  const profileMap = new Map(profiles.map((p) => [p.clerkId, p]));

  res.json({
    ...base,
    referrals: rows
      .sort((a, b) => b.joinedAt.getTime() - a.joinedAt.getTime())
      .map((r) => {
        const p = profileMap.get(r.inviteeId);
        return {
          inviteeId: r.inviteeId,
          name:      p ? (p.displayName || p.brandName || (p.username ? `@${p.username}` : null)) : null,
          joinedAt:  r.joinedAt,
          status:    r.status,
          rewardCents: r.inviterRewardCents,
          rewardedAt: r.rewardedAt,
        };
      }),
  });
});

// ─── POST /api/referrals/apply ────────────────────────────────────────────────
// Record the referral relationship. Safe to call at any point after signup;
// idempotent — returns 409 if this user was already attributed.
router.post("/apply", rateLimit("access-code"), validateBody(applyReferralBody), async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const { code, expectedClerkId } = req.body as { code?: string; expectedClerkId?: string };

  if (expectedClerkId && expectedClerkId !== myId) {
    (req as any).log?.warn("referral application rejected after account context changed");
    res.status(409).json({
      error: "The signed-in account changed before the referral could be saved.",
      code: "ACCOUNT_CONTEXT_CHANGED",
    });
    return;
  }

  if (!code || typeof code !== "string") {
    res.status(400).json({ error: "code required" });
    return;
  }
  const normalizedCode = code.trim().toUpperCase();

  const result = await applyReferralCode({ inviteeId: myId, code: normalizedCode });
  if (!result.ok && result.code === "INVALID_CODE") {
    // Not a member's referral code: it may be an admin-issued invite code.
    // Those grant no referral reward or Thread Cash; they count against the code's limits.
    const [me] = await db.select({ referredByCode: users.referredByCode }).from(users).where(eq(users.clerkId, myId)).limit(1);
    if (me?.referredByCode) {
      res.status(409).json({ error: "Referral already recorded.", code: "ALREADY_APPLIED" });
      return;
    }
    const outcome = await db.transaction(async (tx) => {
      const redeemed = await redeemAdminInviteCode(tx, normalizedCode, myId);
      if (redeemed === "ok") {
        await tx.update(users).set({ referredByCode: normalizedCode, updatedAt: new Date() }).where(eq(users.clerkId, myId));
      }
      return redeemed;
    });
    if (outcome === "ok") { res.json({ ok: true, inviterId: null }); return; }
    if (outcome === "already_used") { res.status(409).json({ error: "Referral already recorded.", code: "ALREADY_APPLIED" }); return; }
    res.status(404).json({ error: "This code isn't valid", code: "INVALID_CODE" });
    return;
  }
  if (!result.ok) {
    res.status(result.status).json({ error: result.error, code: result.code });
    return;
  }

  // Post-commit, non-throwing: tell the inviter a friend joined.
  void notifyReferralJoined({ inviterId: result.inviterId, inviteeId: myId });

  res.json({ ok: true, inviterId: result.inviterId, inviteeRewardCents: result.inviteeRewardCents });
});

export default router;

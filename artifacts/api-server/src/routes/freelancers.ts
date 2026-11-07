/**
 * Freelancer marketplace — public browsing + freelancer self-service profile.
 * Mounted at /api/freelancers.
 *
 * Public:        GET /            (list, filterable, sortable: ?sort=rating|jobs|rate_asc|rate_desc|newest)
 *                GET /:id         (full profile)
 *                GET /:id/reviews (reviews from hirers of completed jobs)
 * Authenticated: GET /me          (own profile incl. Connect status)
 *                POST /apply      (create or update own profile)
 *                DELETE /me       (deactivate listing)
 */
import { Router } from "express";
import { db, freelancers, freelancerJobs, freelancerReviews, users } from "@workspace/db";
import { getAuth } from "@clerk/express";
import { evaluateContent } from "../lib/contentModerator";
import { sellerNameSql } from "../lib/sellerName";
import { and, asc, eq, gte, isNull, lte, desc, sql } from "drizzle-orm";
import { requireAuth } from "../middlewares/requireAuth";
import { parseFreelancerSort, type FreelancerSort } from "../lib/freelancerRatings";

const router = Router();

export const FREELANCER_SERVICE_TYPES = [
  "graphic_design",
  "copywriting",
  "social_media",
  "photography",
  "video_editing",
  "web_design",
  "branding",
] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const USER_FIELDS = {
  name:            users.name,
  displayName:     users.displayName,
  avatarUrl:       users.avatarUrl,
  profileImageUrl: users.profileImageUrl,
  username:        users.username,
  sellerName:      sellerNameSql,
};

function shapeFreelancer(
  f: typeof freelancers.$inferSelect,
  u: { name?: string | null; displayName?: string | null; avatarUrl?: string | null; profileImageUrl?: string | null; username?: string | null } | null,
  opts: { includePrivate?: boolean } = {},
) {
  return {
    id:                  f.id,
    userId:              f.userId,
    name:                u?.displayName || (u?.username ? `@${u.username}` : "Freelancer"),
    username:            u?.username ?? null,
    avatarUrl:           u?.profileImageUrl || u?.avatarUrl || null,
    serviceType:         f.serviceType,
    skillTags:           f.skillTags ?? [],
    hourlyRateCents:     f.hourlyRateCents,
    bio:                 f.bio,
    portfolioUrls:       f.portfolioUrls ?? [],
    isActive:            f.isActive,
    totalJobsCompleted:  f.totalJobsCompleted,
    avgRatingTenths:     f.avgRatingTenths,
    /** Reviews behind avgRatingTenths (0 = unrated). */
    reviewCount:         f.reviewCount ?? 0,
    /** Freelancer has begun Connect onboarding — hireable. */
    hasConnectedAccount: !!f.stripeAccountId,
    /** Connect account fully verified (charges + payouts enabled). */
    payoutsReady:        !!f.stripeAccountId && f.stripeAccountStatus === "active",
    createdAt:           f.createdAt,
    ...(opts.includePrivate
      ? { stripeAccountStatus: f.stripeAccountStatus ?? null }
      : {}),
  };
}

function orderFor(sort: FreelancerSort) {
  switch (sort) {
    case "jobs":
      return [desc(freelancers.totalJobsCompleted), desc(freelancers.avgRatingTenths), desc(freelancers.createdAt)];
    case "rate_asc":
      return [asc(freelancers.hourlyRateCents), desc(freelancers.avgRatingTenths), desc(freelancers.createdAt)];
    case "rate_desc":
      return [desc(freelancers.hourlyRateCents), desc(freelancers.avgRatingTenths), desc(freelancers.createdAt)];
    case "newest":
      return [desc(freelancers.createdAt)];
    case "rating":
    default:
      // Rated freelancers first (by average, then by how many reviews back it).
      return [
        desc(freelancers.avgRatingTenths),
        desc(freelancers.reviewCount),
        desc(freelancers.totalJobsCompleted),
        desc(freelancers.createdAt),
      ];
  }
}

/**
 * GET /api/freelancers
 * Public list of active freelancers.
 * Query: serviceType, minRate (cents), maxRate (cents), available=true (has payout account),
 *        sort=rating (default) | jobs | rate_asc | rate_desc | newest
 */
router.get("/", async (req, res) => {
  try {
    const { serviceType, minRate, maxRate, available, sort } = req.query as Record<string, string | undefined>;

    // A suspended or deleted account's listing is not hireable.
    const conds = [eq(freelancers.isActive, true), isNull(users.deletedAt), isNull(users.suspendedAt), isNull(users.deletionRequestedAt)];
    if (typeof serviceType === "string" && (FREELANCER_SERVICE_TYPES as readonly string[]).includes(serviceType)) {
      conds.push(eq(freelancers.serviceType, serviceType));
    }
    // hourly_rate_cents is an int4: a bound outside it would 500 in Postgres,
    // so clamp to the column's range (rates themselves are 100..10,000,000).
    const rateBound = (raw: unknown) => {
      const n = typeof raw === "string" && raw ? parseInt(raw, 10) : NaN;
      return Number.isFinite(n) ? Math.max(0, Math.min(n, 2_147_483_647)) : NaN;
    };
    const min = rateBound(minRate);
    const max = rateBound(maxRate);
    if (Number.isFinite(min)) conds.push(gte(freelancers.hourlyRateCents, min));
    if (Number.isFinite(max)) conds.push(lte(freelancers.hourlyRateCents, max));
    if (available === "true") conds.push(sql`${freelancers.stripeAccountId} IS NOT NULL`);

    const rows = await db
      .select({ freelancer: freelancers, user: USER_FIELDS })
      .from(freelancers)
      .innerJoin(users, eq(users.clerkId, freelancers.userId))
      .where(and(...conds))
      .orderBy(...orderFor(parseFreelancerSort(sort)))
      .limit(100);

    res.json({ freelancers: rows.map((r) => shapeFreelancer(r.freelancer, r.user)) });
  } catch (err) {
    req.log.error({ err }, "Failed to list freelancers");
    res.status(500).json({ error: "Failed to load freelancers" });
  }
});

/**
 * GET /api/freelancers/me
 * The authenticated user's own freelancer profile (or { freelancer: null }).
 */
router.get("/me", requireAuth, async (req, res) => {
  try {
    const clerkUserId = (req as any).clerkUserId as string;
    const [row] = await db
      .select({ freelancer: freelancers, user: USER_FIELDS })
      .from(freelancers)
      .leftJoin(users, eq(users.clerkId, freelancers.userId))
      .where(eq(freelancers.userId, clerkUserId))
      .limit(1);

    res.json({ freelancer: row ? shapeFreelancer(row.freelancer, row.user, { includePrivate: true }) : null });
  } catch (err) {
    req.log.error({ err }, "Failed to load freelancer profile");
    res.status(500).json({ error: "Failed to load your freelancer profile" });
  }
});

/**
 * POST /api/freelancers/apply
 * Create or update the authenticated user's freelancer profile.
 * Body: { serviceType, hourlyRateCents, bio?, skillTags?, portfolioUrls? }
 */
router.post("/apply", requireAuth, async (req, res) => {
  try {
    const clerkUserId = (req as any).clerkUserId as string;
    const { serviceType, hourlyRateCents, bio = "", skillTags = [], portfolioUrls = [] } = req.body ?? {};

    if (!serviceType || !(FREELANCER_SERVICE_TYPES as readonly string[]).includes(serviceType)) {
      res.status(400).json({ error: `serviceType must be one of: ${FREELANCER_SERVICE_TYPES.join(", ")}` });
      return;
    }
    const rate = Number(hourlyRateCents);
    if (!Number.isInteger(rate) || rate < 100 || rate > 100_000_00) {
      res.status(400).json({ error: "hourlyRateCents must be an integer between 100 ($1/hr) and 10000000 ($100,000/hr)" });
      return;
    }
    const cleanBio = typeof bio === "string" ? bio.trim().slice(0, 2000) : "";

    if (!Array.isArray(portfolioUrls) || portfolioUrls.length > 4) {
      res.status(400).json({ error: "portfolioUrls must be an array of up to 4 links" });
      return;
    }
    const cleanUrls: string[] = [];
    for (const raw of portfolioUrls) {
      if (typeof raw !== "string") continue;
      let url = raw.trim().slice(0, 500);
      if (!url) continue;
      if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
      cleanUrls.push(url);
    }

    const cleanTags: string[] = Array.isArray(skillTags)
      ? skillTags
          .filter((t: unknown): t is string => typeof t === "string")
          .map((t: string) => t.trim().slice(0, 40))
          .filter(Boolean)
          .slice(0, 10)
      : [];

    const blockedContent = [cleanBio, ...cleanTags].map((text) => evaluateContent(text, "public"))
      .find((decision) => decision.action !== "allow");
    if (blockedContent) {
      res.status(422).json({ error: blockedContent.reason, code: "CONTENT_REJECTED" });
      return;
    }

    // User must exist (FK on users.clerk_id) — same requirement as seller Connect
    const [user] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.clerkId, clerkUserId))
      .limit(1);
    if (!user) {
      res.status(404).json({ error: "User not found — call /api/auth/sync first" });
      return;
    }

    const values = {
      userId:          clerkUserId,
      serviceType:     serviceType as string,
      hourlyRateCents: rate,
      bio:             cleanBio,
      skillTags:       cleanTags,
      portfolioUrls:   cleanUrls,
    };

    const [saved] = await db
      .insert(freelancers)
      .values(values)
      .onConflictDoUpdate({
        target: freelancers.userId,
        set: { ...values, isActive: true, updatedAt: new Date() },
      })
      .returning();

    const [u] = await db
      .select(USER_FIELDS)
      .from(users)
      .where(eq(users.clerkId, clerkUserId))
      .limit(1);

    res.status(201).json({ freelancer: shapeFreelancer(saved, u ?? null, { includePrivate: true }) });
  } catch (err) {
    req.log.error({ err }, "Failed to save freelancer profile");
    res.status(500).json({ error: "Failed to save freelancer profile" });
  }
});

/**
 * DELETE /api/freelancers/me
 * Deactivate the authenticated user's listing (kept in DB for job history).
 */
router.delete("/me", requireAuth, async (req, res) => {
  try {
    const clerkUserId = (req as any).clerkUserId as string;
    const [updated] = await db
      .update(freelancers)
      .set({ isActive: false, updatedAt: new Date() })
      .where(eq(freelancers.userId, clerkUserId))
      .returning({ id: freelancers.id });

    if (!updated) {
      res.status(404).json({ error: "You don't have a freelancer profile" });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "Failed to deactivate freelancer listing");
    res.status(500).json({ error: "Failed to deactivate listing" });
  }
});

/**
 * GET /api/freelancers/:id/reviews
 * Public: reviews hirers left on this freelancer's completed jobs (newest first).
 */
router.get("/:id/reviews", async (req, res) => {
  try {
    const { id } = req.params;
    if (!UUID_RE.test(id)) {
      res.status(404).json({ error: "Freelancer not found" });
      return;
    }
    const rows = await db
      .select({
        id: freelancerReviews.id,
        ratingTenths: freelancerReviews.ratingTenths,
        comment: freelancerReviews.comment,
        createdAt: freelancerReviews.createdAt,
        reviewer: USER_FIELDS,
      })
      .from(freelancerReviews)
      .leftJoin(users, eq(users.clerkId, freelancerReviews.reviewerUserId))
      .where(eq(freelancerReviews.freelancerId, id))
      .orderBy(desc(freelancerReviews.createdAt))
      .limit(50);
    res.json({
      reviews: rows.map((r) => ({
        id: r.id,
        ratingTenths: r.ratingTenths,
        comment: r.comment,
        createdAt: r.createdAt,
        reviewerName: r.reviewer?.sellerName || (r.reviewer?.username ? `@${r.reviewer.username}` : "Seller"),
        reviewerAvatarUrl: r.reviewer?.profileImageUrl || r.reviewer?.avatarUrl || null,
      })),
    });
  } catch (err) {
    req.log.error({ err, freelancerId: req.params.id }, "Failed to load freelancer reviews");
    res.status(500).json({ error: "Failed to load reviews" });
  }
});

/**
 * GET /api/freelancers/:id
 * Public full profile (also returns inactive rows so job views keep working).
 */
router.get("/:id", async (req, res) => {
  try {
    const { id } = req.params;
    if (!UUID_RE.test(id)) {
      res.status(404).json({ error: "Freelancer not found" });
      return;
    }
    const [row] = await db
      .select({ freelancer: freelancers, user: USER_FIELDS,
        suspendedAt: users.suspendedAt, deletedAt: users.deletedAt, deletionRequestedAt: users.deletionRequestedAt })
      .from(freelancers)
      .leftJoin(users, eq(users.clerkId, freelancers.userId))
      .where(eq(freelancers.id, id))
      .limit(1);

    if (!row) {
      res.status(404).json({ error: "Freelancer not found" });
      return;
    }
    if (row.suspendedAt || row.deletedAt || row.deletionRequestedAt || !row.user) {
      let viewerId: string | null = null;
      try { viewerId = getAuth(req).userId; } catch { /* Public requests may have no Clerk session. */ }
      const [existingJob] = viewerId ? await db.select({ id: freelancerJobs.id }).from(freelancerJobs)
        .where(and(eq(freelancerJobs.freelancerId, id), eq(freelancerJobs.sellerId, viewerId))).limit(1) : [];
      if (!existingJob) {
        res.status(404).json({ error: "Freelancer not found" });
        return;
      }
    }
    res.json({ freelancer: shapeFreelancer(row.freelancer, row.user) });
  } catch (err) {
    req.log.error({ err, freelancerId: req.params.id }, "Failed to load freelancer");
    res.status(500).json({ error: "Failed to load freelancer" });
  }
});

export default router;

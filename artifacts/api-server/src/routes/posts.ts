/**
 * Seller-authored Thread posts.
 * GET  /api/posts/feed          — buyer's personalised Thread feed (requireAuth)
 *                                 Posts from sellers the buyer follows, newest-first.
 * GET  /api/public/posts        — paginated public feed of all published posts (no auth)
 * POST /api/posts              — create post + tag products (requireAuth)
 * GET  /api/posts/:id          — get single post + tags + counts (public)
 * POST /api/posts/:id/interact — toggle like / repost; record watch_time (requireAuth)
 */
import { Router, type Request, type Response } from "express";
import {
  db, posts, postTaggedProducts, products, productVariants, users, interactions, follows, boosts, blocks,
  savedItems, orders,
} from "@workspace/db";
import { eq, and, inArray, count, sql, desc, lte, lt, gte, or, ne, isNull } from "drizzle-orm";
import { requireAuth } from "../middlewares/requireAuth";
import { deriveSellerVerified } from "../lib/sellerEligibility";
import postVideoRouter, {
  mediaUrl as composedMediaUrl,
  setComposedMediaVisibility,
} from "./post-video";
import { viewerPostStates } from "../lib/viewerPostState";
import postSlideRouter from "./post-slide";
import postUploadRouter from "./post-upload";
import postCarouselRouter from "./post-carousel";
import { MAX_SLIDES_BY_SURFACE, isPostSurface, type PostSurface } from "../lib/postLimits";
import { validateSlideOverlays, MAX_SLIDES } from "../lib/slideValidation";
import { notifyPostLike, notifyPostShare, notifyRepost } from "../lib/activityEvents";
import { MAX_DRAFTS_PER_USER, onPostPublished, scheduleWindowError } from "../lib/postPublish";
import { syncAndNotifyPostUserTags, notifyPostUserTags } from "../lib/postUserTags";
import { scheduleAutoCaptions } from "../lib/captions";
import { repostsAllowedBy } from "../lib/interactionSettings";
import { checkRemix, remixCredits } from "../lib/remix";
import { cleanTaggedUserIds, MAX_POST_USER_TAGS, recordPostUserTags } from "../lib/tagApproval";
import { scheduleHlsTranscode, scheduleMuxAssetRemoval } from "../lib/muxVideo";
import { hidePostFromForYou, recordPostSignal } from "../lib/ranking/signals";
import { parseNotInterestedReason } from "../lib/ranking/notInterested";
import { rateLimit } from "../middlewares/rateLimit";
import { notifyCaptionMentions } from "../lib/activityEvents";
import { evaluateContent, matchesMutedWords } from "../lib/contentModerator";
import { publicPostCondition, visibleCommentCounts } from "../lib/postVisibility";
import { ownerAllows } from "../lib/privacySettings";
import { taggedProductVisibleTo } from "../lib/productVisibility";
import { screenText, MEDIA_HELD_MESSAGE, MEDIA_REJECTED_MESSAGE } from "../lib/mediaModeration";
import {
  isFlagged, recordHeldMedia, recordRejectedUpload, screenMediaRefs, signedUrlForObjectPath,
} from "../lib/mediaModerationStore";
import { parsePagination, setPaginationHeaders } from "../lib/pagination";
import { locationsByPlaceId, resolvePostLocation, withLocation } from "../lib/places";
import { decodeCursor, encodeCursor } from "../lib/cursor";
import { mergeHashtags, syncPostHashtags } from "../lib/hashtags";
import { attachQuoteData, postCardImage } from "../lib/quotedPosts";
import { attachPostExtras } from "../lib/postExtras";
import { brandRepostBlocked, isFitCheckPost, REPOST_PERMISSION_REQUIRED } from "../lib/fits";
import { productsMissingFromCloset } from "../lib/closet/pieces";

/** A buyer fit tags at most this many closet pieces (an outfit board holds 8). */
const MAX_BUYER_TAGS = 8;
import { isPlatformAdmin } from "../lib/platformAdmin";
import { OFFICIAL_ACCOUNT_CLERK_ID, POST_AS_OFFICIAL } from "../lib/officialSeed/config";
import { attachCredits, parseCredit, type CreditInput } from "../lib/officialSeed/credit";
import { measurePostMedia, postDimsPayload } from "../lib/mediaDimensions";
import {
  authorInGoodStanding,
  enqueueAutoFilterReport,
  isBlockedEitherWay,
  mutedPhrasesFor,
  notBlockedWith,
  notMutedBy,
  optionalViewerId,
  publishingRestriction,
} from "../lib/safety";
import { cappedList, cappedUnknown, jsonList, jsonValue, LIMITS, looseBody, optBoolish, optId, optText, validateBody } from "../middlewares/bodySchemas";
import { z } from "@workspace/api-zod";
import { pinnedAtByPostId, pinnedFirst } from "../lib/postPins";
import { normalizeFeedVideoPath, createFeedVideoPoster } from "../lib/feedVideoEncoding";
import { feedStreamMasterPath } from "../lib/feedVideoRenditions";
import { postDimsColumns } from "../lib/postDimsColumns";
import { ensureVideoPoster } from "../lib/videoPoster";

const router = Router();

// ── Request body schemas ─────────────────────────────────────────────────────
// Shape + size guards only; the handlers keep their own business rules and
// friendlier messages (surface, buyer rules, object paths, visibility keys).
const postMediaFields = {
  mediaUrl:         optText(LIMITS.url),
  thumbnailUrl:     optText(LIMITS.url),
  mediaPath:        optText(LIMITS.url),
  thumbnailPath:    optText(LIMITS.url),
  mediaPaths:       cappedList(100, LIMITS.url),
  mediaUrls:        cappedList(100, LIMITS.url),
  slides:           jsonList(100, 10_000),
  slideOverlays:    jsonValue(500_000),
  mediaType:        optText(40),
  aspectRatio:      optText(20),
  surface:          optText(40),
  caption:          cappedUnknown(LIMITS.caption),
  hashtags:         cappedList(200),
  styleTags:        cappedList(200),
  sound:            jsonValue(20_000),
  visibility:       jsonValue(2_000),
  taggedProductIds: cappedList(500),
  isDraft:          optBoolish,
  scheduledAt:      cappedUnknown(100),
  placeId:          optId,
  location:         jsonValue(5_000),
};
const createPostBody = looseBody({ ...postMediaFields, quotedPostId: optId });
const updatePostBody = looseBody({ ...postMediaFields, postStatus: optText(40) });
const schedulePostBody = looseBody({ scheduledAt: postMediaFields.scheduledAt });
const interactBody = looseBody({
  type:  optText(40),
  value: z.union([z.string().max(LIMITS.shortText), z.number()]).nullish(),
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POST_STATUSES = ["draft", "scheduled", "published", "archived", "deleted"] as const;
type PostStatus = typeof POST_STATUSES[number];
const OBJECT_PATH_RE = /^\/objects\/uploads\/[A-Za-z0-9._/-]+$/;

function validObjectPath(value: unknown): value is string {
  return typeof value === "string" &&
    OBJECT_PATH_RE.test(value) &&
    !value.split("/").includes("..");
}

/** Published, public, not held/removed by moderation, author in good standing. */
function visiblePostCondition(now = new Date(), viewerId?: string | null) {
  return publicPostCondition(now, viewerId);
}

/** Only Thread-surface posts (never a profile-only POST) feed the Threads feed. */
const threadSurfaceCondition = () => eq(posts.surface, "thread");

/** Current access rule shared by watch recording and history reads. */
function watchedPostAccessCondition(viewerId: string) {
  const mutualBuyerFriend = sql`EXISTS (
    SELECT 1
    FROM follows watched_mine
    JOIN follows watched_theirs
      ON watched_theirs.follower_id = watched_mine.following_id
     AND watched_theirs.following_id = ${viewerId}
    WHERE watched_mine.follower_id = ${viewerId}
      AND watched_mine.following_id = ${posts.userId}
  )`;

  return and(
    eq(posts.mediaType, "video"),
    eq(posts.postStatus, "published"),
    eq(posts.moderationStatus, "visible"),
    authorInGoodStanding(posts.userId),
    notBlockedWith(viewerId, posts.userId),
    or(
      and(eq(users.accountType, "seller"), publicPostCondition()),
      and(
        eq(users.accountType, "buyer"),
        or(eq(posts.userId, viewerId), mutualBuyerFriend),
      ),
    ),
  );
}

/** Caption + hashtags are what other people read, so both are filtered. */
function publicPostText(caption: unknown, hashtags: unknown): string {
  const tags = Array.isArray(hashtags) ? hashtags.filter((tag) => typeof tag === "string") : [];
  return [typeof caption === "string" ? caption : "", ...tags].join(" ").trim();
}

function parseScheduledAt(value: unknown): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string") return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function composedMediaPath(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const pathname = new URL(value, "https://brandthread.invalid").pathname;
    const marker = "/api/posts/media/";
    const index = pathname.indexOf(marker);
    if (index < 0) return null;
    const suffix = decodeURIComponent(pathname.slice(index + marker.length));
    if (!suffix || suffix.includes("..")) return null;
    return `/objects/${suffix.replace(/^\/+/, "")}`;
  } catch {
    return null;
  }
}

function composedMediaPaths(post: Pick<typeof posts.$inferSelect, "mediaUrl" | "thumbnailUrl">) {
  return [
    composedMediaPath(post.mediaUrl),
    composedMediaPath(post.thumbnailUrl),
  ];
}

async function sellerExists(clerkId: string): Promise<boolean> {
  const [seller] = await db
    .select({ accountType: users.accountType })
    .from(users)
    .where(eq(users.clerkId, clerkId))
    .limit(1);
  return seller?.accountType === "seller";
}

/** Buyer or seller — the two account types allowed to own/manage a post at all. */
async function posterAccountType(clerkId: string): Promise<"buyer" | "seller" | null> {
  const [row] = await db
    .select({ accountType: users.accountType })
    .from(users)
    .where(eq(users.clerkId, clerkId))
    .limit(1);
  return row?.accountType === "seller" || row?.accountType === "buyer" ? row.accountType : null;
}

/**
 * Lowest variant price per product — a product has no price of its own
 * (that lives only on its variants), so this is what a tagged product's
 * displayed price ("Shop · $X") must come from.
 */
async function productMinPrices(productIds: string[]): Promise<Record<string, number>> {
  const ids = [...new Set(productIds)];
  if (ids.length === 0) return {};
  const rows = await db
    .select({ productId: productVariants.productId, minPriceCents: sql<number>`min(${productVariants.priceCents})` })
    .from(productVariants)
    .where(inArray(productVariants.productId, ids))
    .groupBy(productVariants.productId);
  return Object.fromEntries(rows.map((r) => [r.productId, Number(r.minPriceCents)]));
}

router.use("/", postVideoRouter);
router.use("/", postSlideRouter);
router.use("/", postUploadRouter);
router.use("/", postCarouselRouter);

// ─── GET /api/posts/repost-context ────────────────────────────────────────────
// Returns only the small, privacy-safe avatar context needed for Thread cards.
// Repost identity is intentionally not part of public post responses: mutual
// friendship is evaluated here against the authenticated viewer.
const MAX_REPOST_CONTEXT_POSTS = 50;
const MAX_REPOST_CONTEXT_ACTORS = 5;

router.get("/repost-context", requireAuth, async (req, res) => {
  const viewerId = (req as any).clerkUserId as string;
  const rawPostIds = req.query.postIds;
  if (typeof rawPostIds !== "string" || rawPostIds.trim() === "") {
    return res.status(400).json({ error: "postIds is required" });
  }

  const postIds = [...new Set(rawPostIds.split(",").map((value) => value.trim()).filter(Boolean))];
  if (postIds.length === 0 || postIds.length > MAX_REPOST_CONTEXT_POSTS) {
    return res.status(400).json({ error: `postIds must contain 1-${MAX_REPOST_CONTEXT_POSTS} IDs` });
  }
  if (postIds.some((postId) => !UUID_RE.test(postId))) {
    return res.status(400).json({ error: "postIds must contain UUIDs" });
  }

  try {
    const [viewer] = await db
      .select({ accountType: users.accountType })
      .from(users)
      .where(eq(users.clerkId, viewerId))
      .limit(1);
    if (viewer?.accountType !== "buyer") {
      return res.status(403).json({ error: "Buyer account required" });
    }

    const postIdList = sql.join(postIds.map((postId) => sql`${postId}::uuid`), sql`, `);
    const [rows, ownRows] = await Promise.all([
      db.execute(sql`
      SELECT
        i.post_id,
        u.clerk_id AS user_id,
        COALESCE(NULLIF(u.display_name, ''), '@' || NULLIF(u.username, '')) AS display_name,
        COALESCE(NULLIF(u.profile_image_url, ''), NULLIF(u.avatar_url, '')) AS avatar_url,
        i.created_at
      FROM interactions i
      INNER JOIN posts p ON p.id = i.post_id
      INNER JOIN users u ON u.clerk_id = i.user_id
      WHERE i.type = 'repost'
        AND i.post_id IN (${postIdList})
        AND COALESCE((p.visibility->>'isPublic')::boolean, true) = true
        AND (
          p.post_status = 'published'
          OR (p.post_status = 'scheduled' AND p.scheduled_at <= NOW())
        )
        AND u.account_type = 'buyer'
        AND i.user_id <> ${viewerId}
        AND EXISTS (
          SELECT 1
          FROM follows viewer_follows
          INNER JOIN follows actor_follows
            ON actor_follows.follower_id = viewer_follows.following_id
           AND actor_follows.following_id = viewer_follows.follower_id
          WHERE viewer_follows.follower_id = ${viewerId}
            AND viewer_follows.following_id = i.user_id
        )
        AND NOT EXISTS (
          SELECT 1
          FROM blocks b
          WHERE (b.blocker_id = ${viewerId} AND b.blocked_id = i.user_id)
             OR (b.blocker_id = i.user_id AND b.blocked_id = ${viewerId})
        )
      ORDER BY i.created_at DESC
    `),
      db.execute(sql`
        SELECT i.post_id
        FROM interactions i
        INNER JOIN posts p ON p.id = i.post_id
        WHERE i.type = 'repost'
          AND i.user_id = ${viewerId}
          AND i.post_id IN (${postIdList})
          AND COALESCE((p.visibility->>'isPublic')::boolean, true) = true
          AND (
            p.post_status = 'published'
            OR (p.post_status = 'scheduled' AND p.scheduled_at <= NOW())
          )
      `),
    ]);

    const ownPostIds = new Set(
      ((((ownRows as any).rows ?? []) as any[]).map((row) => String(row.post_id))),
    );
    const context: Record<string, {
      repostedByMe: boolean;
      reposters: Array<{
      userId: string;
      displayName: string | null;
      avatarUrl: string | null;
      createdAt: Date;
      }>;
    }> = Object.fromEntries(postIds.map((postId) => [
      postId,
      { repostedByMe: ownPostIds.has(postId), reposters: [] },
    ]));
    for (const row of (((rows as any).rows ?? []) as any[])) {
      const postId = String(row.post_id);
      const actors = context[postId]?.reposters;
      if (!actors) continue;
      if (actors.length >= MAX_REPOST_CONTEXT_ACTORS) continue;
      actors.push({
        userId: String(row.user_id),
        displayName: row.display_name == null ? null : String(row.display_name),
        avatarUrl: row.avatar_url == null ? null : String(row.avatar_url),
        createdAt: row.created_at,
      });
    }
    return res.json(context);
  } catch (err) {
    req.log.error({ err, viewerId }, "Failed to fetch repost context");
    return res.status(500).json({ error: "Failed to fetch repost context" });
  }
});

async function postDetails(postRows: typeof posts.$inferSelect[], viewerId: string | null = null) {
  if (postRows.length === 0) return [];
  const postIds = postRows.map((post) => post.id);
  const sellerIds = [...new Set(postRows.map((post) => post.userId))];
  const [sellerRows, tagRows, likeRows, repostRows, shareRows, saveRows, commentRows] = await Promise.all([
    db.select({
      clerkId: users.clerkId,
      displayName: users.displayName,
      brandName: users.brandName,
      avatarUrl: sql<string | null>`coalesce(${users.profileImageUrl}, ${users.avatarUrl})`,
      verified: users.verified,
      verificationStatus: users.verificationStatus,
      activeStanding: users.activeStanding,
      policyRestricted: users.policyRestricted,
    }).from(users).where(inArray(users.clerkId, sellerIds)),
    db.select({
      postId: postTaggedProducts.postId,
      productId: postTaggedProducts.productId,
      position: postTaggedProducts.position,
      name: products.name,
      images: products.images,
    }).from(postTaggedProducts)
      .leftJoin(products, eq(products.id, postTaggedProducts.productId))
      .where(and(inArray(postTaggedProducts.postId, postIds), taggedProductVisibleTo(viewerId)))
      .orderBy(postTaggedProducts.position),
    db.select({ postId: interactions.postId, cnt: count() }).from(interactions)
      .where(and(inArray(interactions.postId, postIds), eq(interactions.type, "like")))
      .groupBy(interactions.postId),
    db.select({ postId: interactions.postId, cnt: count() }).from(interactions)
      .where(and(inArray(interactions.postId, postIds), eq(interactions.type, "repost")))
      .groupBy(interactions.postId),
    db.select({ postId: interactions.postId, cnt: count() }).from(interactions)
      .where(and(inArray(interactions.postId, postIds), eq(interactions.type, "share")))
      .groupBy(interactions.postId),
    db.select({ postId: savedItems.targetId, cnt: count() }).from(savedItems)
      .where(and(inArray(savedItems.targetId, postIds), eq(savedItems.itemType, "post")))
      .groupBy(savedItems.targetId),
    visibleCommentCounts(postIds, viewerId),
  ]);
  const locationById = await locationsByPlaceId(postRows.map((post) => post.placeId));
  const sellerById = new Map(sellerRows.map((seller) => [seller.clerkId, seller]));
  const tagsByPost: Record<string, typeof tagRows> = {};
  for (const tag of tagRows) (tagsByPost[tag.postId] ??= []).push(tag);
  const minPriceByProduct = await productMinPrices(tagRows.map((tag) => tag.productId));
  const countByPost = (rows: Array<{ postId: string | null; cnt: number }>) =>
    Object.fromEntries(rows.filter((row) => row.postId).map((row) => [row.postId, Number(row.cnt)]));
  const likesByPost = countByPost(likeRows);
  const repostsByPost = countByPost(repostRows);
  const sharesByPost = countByPost(shareRows);
  const savesByPost = countByPost(saveRows);
  const commentsByPost = Object.fromEntries(commentRows);

  const detailed = postRows.map((post) => {
    const seller = sellerById.get(post.userId);
    const isDue = post.postStatus === "scheduled" &&
      !!post.scheduledAt && post.scheduledAt.getTime() <= Date.now();
    return {
      ...withLocation(post, locationById),
      postStatus: isDue ? "published" : post.postStatus,
      seller: seller ? {
        displayName: seller.displayName,
        brandName: seller.brandName,
        avatarUrl: seller.avatarUrl,
        verified: deriveSellerVerified(seller),
      } : null,
      taggedProducts: (tagsByPost[post.id] ?? []).map((tag) => ({
        productId: tag.productId,
        position: tag.position,
        name: tag.name,
        images: tag.images,
        priceCents: minPriceByProduct[tag.productId] ?? 0,
      })),
      likesCount: post.visibility?.showLikeCount === false ? null : likesByPost[post.id] ?? 0,
      repostsCount: repostsByPost[post.id] ?? 0,
      sharesCount: sharesByPost[post.id] ?? 0,
      savesCount: savesByPost[post.id] ?? 0,
      commentsCount: commentsByPost[post.id] ?? 0,
    };
  });
  return attachPostExtras(await attachQuoteData(detailed, viewerId));
}

// ─── GET /api/posts/feed ──────────────────────────────────────────────────────
// Buyer's personalised Thread feed: posts from sellers the buyer follows,
// newest-first. Requires auth so we can resolve the buyer's follows.
// Query params: ?limit=30&offset=0
router.get("/feed", requireAuth, async (req, res) => {
  const clerkId = (req as any).clerkUserId as string;
  // Clamped to 1..50: a negative limit would reach Postgres as LIMIT -n (500).
  const lim = Math.max(1, Math.min(parseInt((req.query.limit as string) || "30", 10) || 30, 50));
  const off = Math.max(parseInt((req.query.offset as string) || "0", 10) || 0, 0);
  // Optional keyset pagination: pass the X-Next-Cursor header value back as
  // ?cursor= to page without OFFSET. Offset still works unchanged.
  const cursor = req.query.cursor === undefined ? null : decodeCursor(req.query.cursor);
  if (req.query.cursor !== undefined && !cursor) {
    return res.status(400).json({ error: "Invalid cursor", code: "VALIDATION_ERROR" });
  }

  try {
    // 1+2. Posts from the sellers this buyer follows (seller-only gate via
    // users join). The follow list is a subquery, not a round trip that ships
    // every followed id back into an IN (...) list. A buyer who follows nobody
    // simply matches no rows and gets the same empty feed (real empty, not demo).
    const followedIds = db
      .select({ followingId: follows.followingId })
      .from(follows)
      .where(and(
        eq(follows.followerId, clerkId),
        // Muted accounts (Mute > Posts) stay followed but leave this feed.
        sql`NOT EXISTS (SELECT 1 FROM account_mutes am WHERE am.user_id = ${clerkId} AND am.muted_user_id = ${follows.followingId} AND am.mute_posts)`,
      ));

    const pageRows = await db
      .select({
        id:          posts.id,
        userId:      posts.userId,
        mediaUrl:    posts.mediaUrl,
        thumbnailUrl: posts.thumbnailUrl,
        mediaUrls:   posts.mediaUrls,
        mediaType:   posts.mediaType,
        aspectRatio: posts.aspectRatio,
        slides: posts.slides,
        ...postDimsColumns,
        surface: posts.surface,
        caption:     posts.caption,
        hashtags:    posts.hashtags,
        placeId:     posts.placeId,
        styleTags:   posts.styleTags,
        sound:       posts.sound,
        visibility:  posts.visibility,
        remixOfPostId: posts.remixOfPostId,
        createdAt:   posts.createdAt,
        cursorTs:    sql<string>`${posts.createdAt}::text`,
        displayName: users.displayName,
        brandName:   users.brandName,
        avatarUrl: sql<string | null>`coalesce(${users.profileImageUrl}, ${users.avatarUrl})`,
        verified:    users.verified,
        verificationStatus: users.verificationStatus,
        activeStanding: users.activeStanding,
        policyRestricted: users.policyRestricted,
        accountType: users.accountType,
      })
      .from(posts)
      .innerJoin(users, and(
        eq(users.clerkId, posts.userId),
        eq(users.accountType, "seller"),        // seller-only gate
        inArray(posts.userId, followedIds),     // followed-only gate
      ))
      .where(and(
        visiblePostCondition(),
        threadSurfaceCondition(),
        notBlockedWith(clerkId, posts.userId),
        notMutedBy(clerkId, posts.userId, "posts"),
        cursor ? sql`(${posts.createdAt}, ${posts.id}) < (${cursor.ts}::timestamp, ${cursor.id}::uuid)` : undefined,
      ))
      .orderBy(desc(posts.createdAt), desc(posts.id))
      .limit(lim)
      .offset(cursor ? 0 : off);

    const last = pageRows[pageRows.length - 1];
    if (last && pageRows.length === lim) {
      res.setHeader("X-Next-Cursor", encodeCursor({ ts: last.cursorTs, id: last.id }));
    }

    // Muted words hide matching captions from this viewer only.
    const muted = await mutedPhrasesFor(clerkId);
    const rows = muted.length === 0
      ? pageRows
      : pageRows.filter((row) => !matchesMutedWords(publicPostText(row.caption, row.hashtags), muted));

    if (rows.length === 0) {
      return res.json([]);
    }

    const postIds = rows.map((r) => r.id);

    // 3. Fetch tagged products and interaction counts in parallel
    const [tagRows, likeRows, repostRows, shareRows, saveRows, commentRows] = await Promise.all([
      db
        .select({
          postId:    postTaggedProducts.postId,
          productId: postTaggedProducts.productId,
          position:  postTaggedProducts.position,
          name:      products.name,
          images:    products.images,
        })
        .from(postTaggedProducts)
        .leftJoin(products, eq(products.id, postTaggedProducts.productId))
        .where(and(inArray(postTaggedProducts.postId, postIds), taggedProductVisibleTo(clerkId)))
        .orderBy(postTaggedProducts.position),

      db
        .select({ postId: interactions.postId, cnt: count() })
        .from(interactions)
        .where(and(inArray(interactions.postId, postIds), eq(interactions.type, "like")))
        .groupBy(interactions.postId),

      db
        .select({ postId: interactions.postId, cnt: count() })
        .from(interactions)
        .where(and(inArray(interactions.postId, postIds), eq(interactions.type, "repost")))
        .groupBy(interactions.postId),

      db
        .select({ postId: interactions.postId, cnt: count() })
        .from(interactions)
        .where(and(inArray(interactions.postId, postIds), eq(interactions.type, "share")))
        .groupBy(interactions.postId),

      db
        .select({ postId: savedItems.targetId, cnt: count() })
        .from(savedItems)
        .where(and(inArray(savedItems.targetId, postIds), eq(savedItems.itemType, "post")))
        .groupBy(savedItems.targetId),

      visibleCommentCounts(postIds, clerkId),
    ]);

    // Index by postId for O(1) lookup
    const tagsByPost: Record<string, typeof tagRows> = {};
    for (const t of tagRows) {
      if (!tagsByPost[t.postId]) tagsByPost[t.postId] = [];
      tagsByPost[t.postId].push(t);
    }
    const minPriceByProduct = await productMinPrices(tagRows.map((t) => t.productId));
    const likesByPost: Record<string, number> = {};
    for (const r of likeRows) if (r.postId) likesByPost[r.postId] = Number(r.cnt);
    const repostsByPost: Record<string, number> = {};
    for (const r of repostRows) if (r.postId) repostsByPost[r.postId] = Number(r.cnt);
    const sharesByPost: Record<string, number> = {};
    for (const r of shareRows) if (r.postId) sharesByPost[r.postId] = Number(r.cnt);
    const savesByPost: Record<string, number> = {};
    for (const r of saveRows) if (r.postId) savesByPost[r.postId] = Number(r.cnt);
    const commentsByPost: Record<string, number> = Object.fromEntries(commentRows);
    const stateFor = await viewerPostStates(clerkId, postIds);

    // ─── Boost ranking: find active boosts for this page of posts ────────────
    const now = new Date();
    const boostRows = await db
      .select({ id: boosts.id, targetId: boosts.targetId })
      .from(boosts)
      .where(and(
        eq(boosts.targetType, "post"),
        eq(boosts.status, "active"),
        gte(boosts.endsAt, now),
        inArray(boosts.targetId, postIds),
      ));
    const boostedPostIds = new Set(boostRows.map((b) => b.targetId));

    // Fire-and-forget: increment impressions_count for each active boost that
    // appears in this feed page. One increment per boost row per request.
    if (boostRows.length > 0) {
      const boostIds = boostRows.map((b) => b.id);
      db.update(boosts)
        .set({ impressionsCount: sql`${boosts.impressionsCount} + 1` })
        .where(inArray(boosts.id, boostIds))
        .catch(() => {});
    }

    const feedLocations = await locationsByPlaceId(rows.map((p) => p.placeId));
    const remixOfByPost = await remixCredits(rows);
    const baseResult = rows.map((p) => ({
      id:        p.id,
      userId:    p.userId,
      remixOf:   remixOfByPost.get(p.id) ?? null,
      mediaUrl:  p.mediaUrl,
      thumbnailUrl: p.thumbnailUrl,
      mediaUrls: p.mediaUrls,
      mediaType: p.mediaType,
      aspectRatio: p.aspectRatio,
      slides: p.slides,
      ...postDimsPayload(p),
      surface: p.surface,
      caption:   p.caption,
      location:  p.placeId ? feedLocations.get(p.placeId) ?? null : null,
      hashtags:  p.hashtags,
      styleTags: p.styleTags,
      sound:     p.sound,
      visibility: p.visibility,
      createdAt: p.createdAt,
      boosted:   boostedPostIds.has(p.id),
      seller: {
        displayName: p.displayName,
        brandName:   p.brandName,
        avatarUrl: p.avatarUrl,
        verified:    deriveSellerVerified(p),
      },
      taggedProducts: (tagsByPost[p.id] ?? []).map((t) => ({
        productId: t.productId,
        position:  t.position,
        name:      t.name,
        images:    t.images,
        priceCents: minPriceByProduct[t.productId] ?? 0,
      })),
      likesCount:    p.visibility?.showLikeCount === false ? null : likesByPost[p.id] ?? 0,
      repostsCount:  repostsByPost[p.id]  ?? 0,
      sharesCount:   sharesByPost[p.id]   ?? 0,
      savesCount:    savesByPost[p.id]    ?? 0,
      commentsCount: commentsByPost[p.id] ?? 0,
      ...stateFor(p.id),
    }));

    const result = await attachPostExtras(await attachQuoteData(baseResult, clerkId));

    // Stable-sort: boosted posts surface first, rest preserve createdAt DESC order
    result.sort((a, b) => {
      const boost = (b.boosted ? 1 : 0) - (a.boosted ? 1 : 0);
      return boost; // ties keep their original relative order (stable in V8)
    });

    return res.json(result);
  } catch (err) {
    req.log.error({ err, clerkId }, "Failed to fetch posts feed");
    return res.status(500).json({ error: "Failed to fetch feed" });
  }
});

// ─── POST /api/posts ─────────────────────────────────────────────────────────
// Sellers publish to the Thread feed (GET /feed already restricts the feed
// join to accountType='seller', so this is the only writer that can reach
// it). Buyers may post PHOTO posts (single photo or a photo carousel, with a
// caption) to their own profile only — the accountType='seller' join on the
// feed means a buyer post can never surface there no matter what fields are
// set on it, but we additionally hard-block video/product-tagging for buyers
// below so the write path itself can't be used to fake a Thread post.
// Only the server-side starter importer can mark an in-process request. This
// cannot be supplied in an HTTP body/header and grants no account admin role.
const trustedOfficialSeedRequests = new WeakSet<object>();

async function publishPost(req: Request, res: Response) {
  const clerkId = (req as any).clerkUserId as string;

  // ── Post as @brandthread ────────────────────────────────────────────────────
  // Platform admins can publish a Thread as the official account. The admin
  // stays the uploader (owns the media until publish, carries their own
  // publishing restrictions); the official account becomes the author.
  const postAsRaw = (req.body as { postAs?: unknown })?.postAs;
  if (postAsRaw !== undefined && postAsRaw !== null && postAsRaw !== POST_AS_OFFICIAL) {
    return res.status(400).json({ error: "postAs must be 'brandthread'", code: "VALIDATION_ERROR" });
  }
  const postAsOfficial = postAsRaw === POST_AS_OFFICIAL;
  if (postAsOfficial && !trustedOfficialSeedRequests.has(req) && !(await isPlatformAdmin(clerkId))) {
    return res.status(403).json({ error: "Only Brandthread admins can post as @brandthread.", code: "POST_AS_FORBIDDEN" });
  }
  const authorId = postAsOfficial ? OFFICIAL_ACCOUNT_CLERK_ID : clerkId;

  const [poster] = await db
    .select({ accountType: users.accountType })
    .from(users)
    .where(eq(users.clerkId, authorId))
    .limit(1);
  if (postAsOfficial && !poster) {
    return res.status(503).json({ error: "The @brandthread account is not set up yet.", code: "OFFICIAL_ACCOUNT_MISSING" });
  }

  if (!poster || (poster.accountType !== "seller" && poster.accountType !== "buyer")) {
    return res.status(403).json({
      error: "Only buyer and seller accounts can post.",
      code:  "ACCOUNT_TYPE_REQUIRED",
    });
  }
  const isBuyer = poster.accountType === "buyer";

  const {
    mediaUrl: requestedMediaUrl, thumbnailUrl: requestedThumbnailUrl, mediaPath: requestedMediaPath, thumbnailPath: requestedThumbnailPath,
    mediaPaths: requestedMediaPaths, slideOverlays: requestedSlideOverlays,
    mediaUrls, mediaType, aspectRatio, caption, hashtags, styleTags,
    sound, visibility, taggedProductIds, isDraft, scheduledAt, quotedPostId, surface: requestedSurface,
    slides: requestedSlides,
    remixOfPostId, taggedUserIds: requestedTaggedUserIds,
  } = req.body as {
    surface?:           string;
    slides?:            unknown;
    mediaUrl?:          string;
    thumbnailUrl?:      string;
    mediaPath?:         string;
    thumbnailPath?:     string;
    mediaPaths?:        string[];
    slideOverlays?:     unknown;
    mediaUrls?:         string[];
    mediaType?:         string;
    aspectRatio?:       string;
    caption?:           string;
    hashtags?:          string[];
    styleTags?:         string[];
    sound?:             typeof posts.$inferInsert.sound;
    visibility?:        typeof posts.$inferInsert.visibility;
    taggedProductIds?:  string[];
    isDraft?:           boolean;
    scheduledAt?:       string | null;
    quotedPostId?:      string;
    /** The video this post remixes (lib/remix.ts); the author's setting decides. */
    remixOfPostId?:     string | null;
    /** People tagged on the post (lib/tagApproval.ts). */
    taggedUserIds?:     unknown;
  };

  let mediaPath = requestedMediaPath;
  // Older clients send the owned media URL instead of its object path.
  if (!mediaPath && mediaType === "video") {
    const suffix = requestedMediaUrl?.match(/\/api\/(?:v1\/)?posts\/media\/(uploads\/[A-Za-z0-9._/-]+)$/)?.[1];
    if (suffix) mediaPath = `/objects/${suffix}`;
  }
  let thumbnailPath = requestedThumbnailPath;
  const restriction = await publishingRestriction(clerkId);
  if (restriction) return res.status(restriction.status).json(restriction.body);

  // ── Buyer posting rules ─────────────────────────────────────────────────────
  // Buyers may only post photos (single or carousel) to their own profile —
  // no video, no product tagging (they don't own products), no scheduling.
  if (requestedSurface !== undefined && !isPostSurface(requestedSurface)) {
    return res.status(400).json({ error: "surface must be 'thread' or 'profile'" });
  }
  const surface: PostSurface = requestedSurface ?? (isBuyer ? "profile" : "thread");
  const creditResult = parseCredit(req.body as CreditInput);
  if (!creditResult.ok) return res.status(400).json({ error: creditResult.error, code: "VALIDATION_ERROR" });
  const credit = creditResult.value;
  if (!postAsOfficial && (credit.creditHandle || credit.creditName)) {
    return res.status(400).json({ error: "Creator credits are only for @brandthread posts.", code: "CREDIT_REQUIRES_OFFICIAL" });
  }
  if (isBuyer) {
    // Buyers can NEVER create Threads — enforced here, not just hidden in the UI.
    if (surface === "thread") {
      return res.status(403).json({
        error: "Buyer accounts cannot post to Threads.",
        code:  "BUYER_NO_THREADS",
      });
    }
    const requestedType = (mediaType as string | undefined) ?? "photo";
    if (requestedType !== "photo" && requestedType !== "slideshow" && requestedType !== "video") {
      return res.status(403).json({
        error: "Buyer accounts can post photos, slideshows and videos.",
        code:  "BUYER_MEDIA_TYPE",
      });
    }
    // Buyers can tag only pieces in their own closet (delivered to them and
    // not refunded) — posting a fit from the Closet pre-tags its pieces.
    if (taggedProductIds && taggedProductIds.length > 0) {
      if (!Array.isArray(taggedProductIds) || taggedProductIds.length > MAX_BUYER_TAGS
        || (await productsMissingFromCloset(clerkId, taggedProductIds)).length > 0) {
        return res.status(403).json({
          error: "You can tag pieces from your closet only.",
          code:  "BUYER_NO_PRODUCT_TAGS",
        });
      }
    }
    if (scheduledAt) {
      return res.status(403).json({
        error: "Buyer posts cannot be scheduled.",
        code:  "BUYER_NO_SCHEDULING",
      });
    }
  }

  if (caption !== undefined && caption !== null && typeof caption !== "string") {
    return res.status(400).json({ error: "caption must be a string" });
  }
  const taggedUserIds = cleanTaggedUserIds(clerkId, requestedTaggedUserIds);
  if (!taggedUserIds) {
    return res.status(400).json({ error: `taggedUserIds must be up to ${MAX_POST_USER_TAGS} user ids` });
  }
  // A remix must be a video and the source author must allow this account to remix it.
  if (remixOfPostId !== undefined && remixOfPostId !== null) {
    if (typeof remixOfPostId !== "string") return res.status(400).json({ error: "remixOfPostId must be a string" });
    if (mediaType !== "video") {
      return res.status(400).json({ error: "Only video posts can be remixes", code: "REMIX_NOT_VIDEO" });
    }
    const remix = await checkRemix(remixOfPostId, clerkId);
    if (!remix.allowed) {
      return res.status(remix.code === "REMIX_NOT_ALLOWED" ? 403 : remix.status)
        .json({ error: remix.message, code: remix.code });
    }
  }
  const captionDecision = evaluateContent(publicPostText(caption, hashtags), "public");
  if (captionDecision.action === "reject") {
    return res.status(422).json({
      error: `${captionDecision.reason} Edit your caption and try again.`,
      category: captionDecision.category,
      code: "CONTENT_REJECTED",
    });
  }
  const captionHeld = captionDecision.action === "hold";

  const parsedScheduledAt = parseScheduledAt(scheduledAt);
  if (scheduledAt !== undefined && parsedScheduledAt === undefined) {
    return res.status(400).json({ error: "scheduledAt must be a valid ISO date or null" });
  }
  if (isDraft && parsedScheduledAt) {
    return res.status(400).json({ error: "Draft posts cannot also be scheduled" });
  }
  if (mediaUrls !== undefined && (
    !Array.isArray(mediaUrls) || mediaUrls.some((url) => typeof url !== "string")
  )) {
    return res.status(400).json({ error: "mediaUrls must be an array of strings" });
  }
  // Validate mediaPaths — all must be valid owned object paths; max MAX_SLIDES entries; no duplicates
  let resolvedMediaPaths: string[] = [];
  if (requestedMediaPaths !== undefined) {
    if (!Array.isArray(requestedMediaPaths)) {
      return res.status(400).json({ error: "mediaPaths must be an array" });
    }
    const slideCap = MAX_SLIDES_BY_SURFACE[surface];
    if (requestedMediaPaths.length > slideCap) {
      return res.status(400).json({ error: `mediaPaths: max ${slideCap} entries` });
    }
    if (requestedMediaPaths.some((p) => !validObjectPath(p))) {
      return res.status(400).json({ error: "mediaPaths must be an array of valid object paths" });
    }
    const unique = new Set(requestedMediaPaths);
    if (unique.size !== requestedMediaPaths.length) {
      return res.status(400).json({ error: "mediaPaths must not contain duplicates" });
    }
    resolvedMediaPaths = requestedMediaPaths;
  }
  if (hashtags !== undefined && (
    !Array.isArray(hashtags) || hashtags.some((tag) => typeof tag !== "string")
  )) {
    return res.status(400).json({ error: "hashtags must be an array of strings" });
  }
  if (styleTags !== undefined && (
    !Array.isArray(styleTags) || styleTags.some((tag) => typeof tag !== "string")
  )) {
    return res.status(400).json({ error: "styleTags must be an array of strings" });
  }
  if (sound !== undefined && sound !== null && (typeof sound !== "object" || Array.isArray(sound))) {
    return res.status(400).json({ error: "sound must be an object or null" });
  }
  if (visibility !== undefined) {
    if (!visibility || typeof visibility !== "object" || Array.isArray(visibility)) {
      return res.status(400).json({ error: "visibility must be an object" });
    }
    const controls = visibility as Record<string, unknown>;
    if (["allowComments", "allowReposts", "showLikeCount"].some((key) => typeof controls[key] !== "boolean")) {
      return res.status(400).json({ error: "visibility controls must be booleans" });
    }
    if (controls.isPublic !== undefined && typeof controls.isPublic !== "boolean") {
      return res.status(400).json({ error: "visibility.isPublic must be a boolean" });
    }
    if (controls.allowDownloads !== undefined && typeof controls.allowDownloads !== "boolean") {
      return res.status(400).json({ error: "visibility.allowDownloads must be a boolean" });
    }
  }
  const now = new Date();
  if (parsedScheduledAt) {
    const windowError = scheduleWindowError(parsedScheduledAt, now);
    if (windowError) return res.status(400).json({ error: windowError, code: "INVALID_SCHEDULE_TIME" });
  }
  if (isDraft) {
    const [{ value: draftCount }] = await db.select({ value: count() }).from(posts)
      .where(and(eq(posts.userId, authorId), eq(posts.postStatus, "draft")));
    if (Number(draftCount) >= MAX_DRAFTS_PER_USER) {
      return res.status(409).json({
        error: `You can keep up to ${MAX_DRAFTS_PER_USER} drafts. Delete one to save another.`,
        code: "DRAFT_LIMIT_REACHED",
      });
    }
  }
  const postStatus: PostStatus = isDraft
    ? "draft"
    : parsedScheduledAt && parsedScheduledAt.getTime() > now.getTime()
      ? "scheduled"
      : "published";

  // ── Quote repost ────────────────────────────────────────────────────────────
  // `quotedPostId` + caption makes a normal post that embeds ONE direct
  // original. The original must be publicly visible, allow reposts, and have
  // no block relation with the quoter; a quote whose own original is deleted
  // cannot be re-quoted. A quote-of-a-quote embeds only the quote itself.
  let quoteTarget: typeof posts.$inferSelect | null = null;
  if (quotedPostId !== undefined && quotedPostId !== null) {
    if (typeof quotedPostId !== "string" || !UUID_RE.test(quotedPostId)) {
      return res.status(400).json({ error: "quotedPostId must be a post id", code: "VALIDATION_ERROR" });
    }
    const unavailable = () => res.status(404).json({ error: "This post is no longer available to quote.", code: "QUOTE_TARGET_UNAVAILABLE" });
    const [original] = await db.select().from(posts)
      .where(and(eq(posts.id, quotedPostId), publicPostCondition()))
      .limit(1);
    if (!original) return unavailable();
    if (await isBlockedEitherWay(authorId, original.userId)) return unavailable();
    if (original.visibility?.allowReposts === false) {
      return res.status(403).json({ error: "Reposts are disabled for this post", code: "REPOSTS_DISABLED" });
    }
    if (await brandRepostBlocked(clerkId, original.userId, original.id)) return res.status(403).json(REPOST_PERMISSION_REQUIRED);
    if (original.repostKind === "quote") {
      const [inner] = original.quotedPostId
        ? await db.select({ id: posts.id }).from(posts)
            .where(and(eq(posts.id, original.quotedPostId), publicPostCondition()))
            .limit(1)
        : [];
      if (!inner) {
        return res.status(409).json({ error: "The post this quote is about was removed, so it can't be quoted.", code: "QUOTE_OF_UNAVAILABLE" });
      }
    }
    if (typeof caption !== "string" || caption.trim().length === 0) {
      return res.status(400).json({ error: "A quote needs a caption.", code: "QUOTE_CAPTION_REQUIRED" });
    }
    quoteTarget = original;
  }

  // POST carousels: ordered slides, each a photo or a video. URLs are derived
  // from the owned object paths here (never trusted from the client) so they
  // stay valid — the media route serves them while the post is public.
  type SlideRecord = NonNullable<typeof posts.$inferInsert.slides>[number];
  let slideRecords: SlideRecord[] = [];
  if (requestedSlides !== undefined) {
    const cap = MAX_SLIDES_BY_SURFACE[surface];
    if (!Array.isArray(requestedSlides) || requestedSlides.length === 0 || requestedSlides.length > cap) {
      return res.status(400).json({ error: `slides: between 1 and ${cap} entries` });
    }
    for (const raw of requestedSlides as Array<Record<string, unknown>>) {
      if (!raw || (raw.kind !== "photo" && raw.kind !== "video") || !validObjectPath(raw.path) || !validObjectPath(raw.thumbnailPath)) {
        return res.status(400).json({ error: "slides must be { kind, path, thumbnailPath } with valid object paths" });
      }
      slideRecords.push({
        kind: raw.kind, path: raw.path, url: composedMediaUrl(req, raw.path),
        thumbnailPath: raw.thumbnailPath, thumbnailUrl: composedMediaUrl(req, raw.thumbnailPath),
        ...(typeof raw.duration === "number" && Number.isFinite(raw.duration) ? { duration: raw.duration } : {}),
      });
    }
    const all = slideRecords.flatMap((sl) => [sl.path, sl.thumbnailPath]);
    if (new Set(all).size !== all.length) return res.status(400).json({ error: "slides must not reuse the same media" });
  }
  try {
    // Every publisher (buyer, seller and official) shares the same rendition
    // policy, including video slides. Raw masters remain private and intact.
    if (mediaType === "video" && mediaPath) {
      mediaPath = await normalizeFeedVideoPath(mediaPath, clerkId);
      if (!thumbnailPath && !requestedThumbnailUrl) thumbnailPath = await createFeedVideoPoster(mediaPath, clerkId);
    }
    for (const slide of slideRecords) {
      if (slide.kind !== "video") continue;
      slide.path = await normalizeFeedVideoPath(slide.path, clerkId);
      slide.url = composedMediaUrl(req, slide.path);
    }
  } catch (err) {
    req.log.error({ err }, "Could not prepare feed video");
    return res.status(422).json({ error: "This video could not be prepared for playback. Try uploading it again.", code: "VIDEO_ENCODING_FAILED" });
  }
  const singleVideo = slideRecords.length === 1 && slideRecords[0].kind === "video";
  const streamMaster = feedStreamMasterPath(
    singleVideo ? slideRecords[0].path : mediaType === "video" && mediaPath ? mediaPath : "",
  );
  // A quote with no media of its own renders with the original's still image
  // so every existing post renderer keeps working.
  const quoteStill = quoteTarget && !requestedMediaUrl && !mediaPath &&
    resolvedMediaPaths.length === 0 && slideRecords.length === 0
    ? postCardImage(quoteTarget)
    : null;
  const mediaUrl = slideRecords.length > 0
    ? (singleVideo ? slideRecords[0].url : (slideRecords[0].kind === "video" ? slideRecords[0].thumbnailUrl : slideRecords[0].url))
    : mediaPath ? composedMediaUrl(req, mediaPath) : (requestedMediaUrl ?? quoteStill ?? "");
  const thumbnailUrl = slideRecords.length > 0
    ? slideRecords[0].thumbnailUrl
    : thumbnailPath ? composedMediaUrl(req, thumbnailPath) : requestedThumbnailUrl;
  const resolvedVisibility = visibility ?? {
    isPublic: true,
    allowComments: true,
    allowReposts: true,
    showLikeCount: true,
  };
  // Strictly validate slideOverlays — must pass even if compose-slideshow was bypassed
  const slideOverlaysResult = validateSlideOverlays(requestedSlideOverlays);
  if (!slideOverlaysResult.ok) {
    return res.status(400).json({ error: slideOverlaysResult.error });
  }
  const safeSlideOverlays = slideOverlaysResult.records;

  // Optional location: `placeId`, or `location: {placeId?, name, lat?, lng?}`.
  const locationResult = await resolvePostLocation(clerkId, req.body as Record<string, unknown>);
  if (!locationResult.ok) {
    return res.status(locationResult.status).json({ error: locationResult.error, ...(locationResult.code ? { code: locationResult.code } : {}) });
  }
  // Automatic media screening (off when the AI integration env is missing).
  // Clear violations are rejected; anything flagged or unverifiable is held
  // for a moderator and stays visible to its author only.
  const isVideoPost = mediaType === "video" || singleVideo;
  const signed = async (path: string | undefined) => (path ? signedUrlForObjectPath(path) : undefined);
  const storedUrls = mediaPath || resolvedMediaPaths.length > 0 ? [] : (mediaUrls ?? (mediaUrl ? [mediaUrl] : []));
  const composedPrimary = await signed(mediaPath);
  const composedSlides = await Promise.all(resolvedMediaPaths.map((path) => signedUrlForObjectPath(path)));
  const composedPostSlides = await Promise.all(slideRecords.map(async (slide) => ({
    kind: slide.kind,
    media: await signed(slide.path),
    thumbnail: await signed(slide.thumbnailPath),
  })));
  const composedThumb = await signed(thumbnailPath);
  const mediaRefs = {
    images: [
      ...(isVideoPost ? [] : [composedPrimary, ...storedUrls]),
      ...composedSlides,
      ...composedPostSlides.filter((slide) => slide.kind === "photo").map((slide) => slide.media),
      ...composedPostSlides.map((slide) => slide.thumbnail),
      composedThumb ?? thumbnailUrl,
    ].filter((v): v is string => !!v && v.length > 0),
    videos: [
      ...(mediaType === "video" || singleVideo ? [composedPrimary ?? mediaUrl] : []),
      ...composedPostSlides.filter((slide) => slide.kind === "video").map((slide) => slide.media),
    ].filter((v): v is string => !!v),
    extraHosts: [req.get("host") ?? ""].filter(Boolean),
  };
  const mediaVerdict = mediaRefs.images.length + mediaRefs.videos.length > 0
    ? await screenMediaRefs(mediaRefs)
    : null;
  if (mediaVerdict?.verdict === "reject") {
    void recordRejectedUpload({ ownerId: clerkId, surface: "post", verdict: mediaVerdict });
    return res.status(422).json({ error: MEDIA_REJECTED_MESSAGE, code: "IMAGE_REJECTED", categories: mediaVerdict.categories });
  }
  let textVerdict: Awaited<ReturnType<typeof screenText>> | null = null;
  if (!captionHeld) {
    textVerdict = await screenText(publicPostText(caption, hashtags));
    if (textVerdict.verdict === "reject") {
      void recordRejectedUpload({ ownerId: clerkId, surface: "post_text", verdict: textVerdict });
      return res.status(422).json({ error: MEDIA_REJECTED_MESSAGE, code: "CONTENT_REJECTED", categories: textVerdict.categories });
    }
  }
  const screenHeld = (!!mediaVerdict && isFlagged(mediaVerdict)) || (!!textVerdict && isFlagged(textVerdict));
  const heldVerdict = mediaVerdict && isFlagged(mediaVerdict) ? mediaVerdict : textVerdict;
  const postHeld = captionHeld || screenHeld;

  const insertMediaUrls = slideRecords.length > 0
    ? slideRecords.map((sl) => sl.url)
    : mediaPath ? [mediaUrl] : (resolvedMediaPaths.length > 0 ? [] : (mediaUrls ?? (mediaUrl ? [mediaUrl] : [])));
  const insertMediaPaths = slideRecords.length > 0 ? slideRecords.map((sl) => sl.path) : resolvedMediaPaths;
  // Pixel sizes, measured server-side from the stored objects (never trusted
  // from the client) so every feed lays the post out at its final size.
  const dims = await measurePostMedia({
    mediaUrl, thumbnailUrl, mediaUrls: insertMediaUrls, mediaPaths: insertMediaPaths, slides: slideRecords,
  }).catch((err) => {
    req.log.warn({ err }, "Could not measure post media; the backfill will retry");
    return null;
  });

  const [post] = await db.insert(posts).values({
    placeId: locationResult.placeId ?? null,
    userId:    authorId,
    mediaUrl,
    ...(streamMaster ? {
      videoHlsUrl: composedMediaUrl(req, streamMaster),
      videoHlsStatus: "ready",
    } : {}),
    thumbnailUrl: thumbnailUrl ?? null,
    mediaUrls: insertMediaUrls,
    mediaPaths: insertMediaPaths,
    slides: (dims?.slides as SlideRecord[] | undefined) ?? slideRecords,
    ...(dims ? {
      mediaWidth: dims.mediaWidth,
      mediaHeight: dims.mediaHeight,
      thumbnailWidth: dims.thumbnailWidth,
      thumbnailHeight: dims.thumbnailHeight,
      mediaDimensions: dims.mediaDimensions,
    } : {}),
    slideOverlays: safeSlideOverlays as any,
    mediaType: slideRecords.length > 0 ? (singleVideo ? "video" : "slideshow") : ((mediaType as any) ?? "photo"),
    aspectRatio: slideRecords.length > 0 && surface === "profile" ? "3:4" : (aspectRatio ?? "9:16"),
    surface,
    caption:   caption   ?? "",
    // Normalised, plus any #tags written in the caption (additive).
    hashtags: mergeHashtags(hashtags, caption),
    styleTags: styleTags ?? [],
    sound: sound ?? null,
    visibility: resolvedVisibility,
    postStatus,
    scheduledAt: postStatus === "scheduled" ? parsedScheduledAt : null,
    publishedAt: postStatus === "published" ? now : null,
    remixOfPostId: typeof remixOfPostId === "string" ? remixOfPostId : null,
    moderationStatus: postHeld ? "held" : "visible",
    moderationReason: captionDecision.action === "hold"
      ? captionDecision.category
      : screenHeld ? `media:${(heldVerdict?.categories ?? []).join(",")}`.slice(0, 200) : null,
    quotedPostId: quoteTarget?.id ?? null,
    repostKind: quoteTarget ? "quote" : null,
    creditHandle: credit.creditHandle,
    creditName: credit.creditName,
    updatedAt: now,
  }).returning();

  // The tag index is rebuildable from posts.hashtags, so a failure here must
  // not fail the post itself.
  await syncPostHashtags(post.id, post.hashtags ?? [], post.createdAt)
    .catch((err) => req.log.error({ err, postId: post.id }, "Could not index post hashtags"));
  // People tags: the "Tag people" step writes @handles into the caption.
  await syncAndNotifyPostUserTags(post, req.log);
  // A video saved without a poster would render as a blank grid tile; make
  // one in the background (lib/videoPoster.ts, never blocks the response).
  if (post.mediaType === "video" && !post.thumbnailUrl) {
    void ensureVideoPoster(post, { origin: `${req.protocol}://${req.get("host")}` });
  }
  if (!captionHeld && screenHeld && heldVerdict) {
    await recordHeldMedia({
      targetType: post.mediaType === "video" ? "video" : "post",
      targetId: post.id,
      ownerId: authorId,
      verdict: heldVerdict,
      refs: [...mediaRefs.videos, ...mediaRefs.images].filter((ref) => !ref.includes("?")).slice(0, 4),
      excerpt: publicPostText(caption, hashtags),
      label: post.mediaType === "video" ? "Video" : "Post",
    });
  }

  // A published, visible quote counts as a repost of the original and tells
  // its author. Drafts / scheduled / held quotes do neither until public.
  if (quoteTarget && postStatus === "published" && !postHeld) {
    await db.insert(interactions)
      .values({ userId: authorId, postId: quoteTarget.id, type: "repost", value: "quote" })
      .onConflictDoNothing({
        target: [interactions.userId, interactions.postId],
        where: sql`type = 'repost' AND post_id IS NOT NULL`,
      })
      .catch((err) => req.log.warn({ err, postId: post.id }, "Could not record quote repost interaction"));
    void notifyRepost({ postId: quoteTarget.id, reposterId: authorId, variant: "quote" });
  }

  if (captionDecision.action === "hold") {
    await enqueueAutoFilterReport({
      targetType: post.mediaType === "video" ? "video" : "post",
      targetId: post.id,
      ownerId: authorId,
      excerpt: publicPostText(caption, hashtags),
      category: captionDecision.category,
      label: post.mediaType === "video" ? "Video" : "Post",
    }).catch((err) => req.log.error({ err, postId: post.id }, "Could not queue held caption for review"));
  }

  // Determine which composed paths to set ACL on
  const allComposedPaths = [
    ...(mediaPath ? [mediaPath] : []),
    ...(thumbnailPath ? [thumbnailPath] : []),
    ...resolvedMediaPaths,
    ...slideRecords.flatMap((sl) => [sl.path, sl.thumbnailPath]),
  ];
  if (allComposedPaths.length > 0) {
    try {
      await setComposedMediaVisibility(
        clerkId,
        allComposedPaths,
        postStatus === "published" && resolvedVisibility.isPublic !== false
          ? "public"
          : "private",
        // Posting as @brandthread hands the admin's uploads to the official
        // account, so the media route (which checks the post author) can serve them.
        authorId,
      );
    } catch (err) {
      await db.delete(posts).where(eq(posts.id, post.id)).catch(() => {});
      req.log.error({ err, clerkId, postId: post.id }, "Could not publish composed post media");
      return res.status(400).json({ error: "Composed media is unavailable or is not owned by this seller" });
    }
  }

  // "@handle" in the caption reaches the people mentioned (published + visible only;
  // a held caption notifies nobody until a moderator approves it).
  if (postStatus === "published" && !postHeld) {
    void notifyCaptionMentions({ postId: post.id, authorId: clerkId, caption: post.caption });
  }

  // Validate + tag products (must belong to the posting seller)
  const taggedProducts: any[] = [];
  if (taggedProductIds && taggedProductIds.length > 0) {
    const validIds = taggedProductIds.filter((id) => UUID_RE.test(id));
    if (validIds.length > 0) {
      const sellerProds = await db
        .select({ id: products.id, name: products.name, images: products.images })
        .from(products)
        .where(and(inArray(products.id, validIds), isNull(products.deletedAt), isBuyer ? undefined : eq(products.ownerId, authorId)));

      if (sellerProds.length > 0) {
        await db.insert(postTaggedProducts).values(
          sellerProds.map((p, i) => ({ postId: post.id, productId: p.id, position: i })),
        );
        taggedProducts.push(...sellerProds);
      }
    }
  }

  const createdLocation = (await locationsByPlaceId([post.placeId])).get(post.placeId ?? "") ?? null;
  const [withQuote] = await attachQuoteData([post], clerkId);
  // Auto captions: additive, fire-and-forget, no-op unless the flag + AI keys are on.
  if (post.mediaType === "video" && postStatus === "published" && !captionHeld) {
    scheduleAutoCaptions(post.id);
  }
  // People tags: pending for accounts that approve tags manually; notified once public.
  await recordPostUserTags({
    postId: post.id,
    taggerId: clerkId,
    taggedUserIds,
    notify: postStatus === "published" && !postHeld && resolvedVisibility.isPublic !== false,
    post,
  }).catch((err) => req.log.error({ err, postId: post.id }, "Could not record people tags"));
  const remixOf = (await remixCredits([post])).get(post.id) ?? null;
  // HLS streaming copy: additive, fire-and-forget, no-op unless MUX_* env is set.
  if (post.mediaType === "video" && postStatus === "published" && !postHeld) {
    scheduleHlsTranscode(post.id, singleVideo ? slideRecords[0].path : mediaPath);
  }

  const [withCredit] = await attachCredits([withQuote]);
  return res.status(201).json({
    ...withCredit,
    postedAs: postAsOfficial ? POST_AS_OFFICIAL : undefined,
    location: createdLocation,
    taggedProducts,
    remixOf,
    moderation: postHeld
      ? {
          status: "held",
          message: captionHeld
            ? "Your caption is in review. The post stays hidden from others until a moderator approves it."
            : MEDIA_HELD_MESSAGE,
        }
      : { status: "visible" },
  });
}

router.post("/", requireAuth, rateLimit("post-create"), validateBody(createPostBody), publishPost);

/**
 * Trusted, development-only bulk-import entry point. Uses the exact composer
 * publisher, including ownership, credits, moderation, tagging and media ACLs.
 * Not mounted as a route, and never grants a human or the official account an
 * admin role. The CLI is already running with workspace/database authority.
 */
export async function publishOfficialStarterPost(
  body: Record<string, unknown>,
  origin: string,
): Promise<Record<string, any>> {
  if (process.env.NODE_ENV !== "development" || process.env.REPLIT_DEPLOYMENT === "1") {
    throw new Error("Starter import is allowed only in development.");
  }
  const url = new URL(origin);
  const req = {
    body: createPostBody.parse({ ...body, postAs: POST_AS_OFFICIAL, surface: "thread" }),
    clerkUserId: OFFICIAL_ACCOUNT_CLERK_ID,
    protocol: url.protocol.replace(":", ""),
    get: (name: string) => name.toLowerCase() === "host" ? url.host : undefined,
    log: { info: console.info, warn: console.warn, error: console.error, debug: console.debug },
  } as unknown as Request;
  let status = 200;
  let result: Record<string, any> | undefined;
  const res = {
    status(code: number) { status = code; return this; },
    json(value: Record<string, any>) { result = value; return this; },
  } as unknown as Response;
  trustedOfficialSeedRequests.add(req);
  try {
    await publishPost(req, res);
    if (status !== 201 || !result?.id) {
      throw new Error(`Official publisher returned ${status}: ${JSON.stringify(result)}`);
    }
    return result;
  } finally {
    trustedOfficialSeedRequests.delete(req);
  }
}

// ─── GET /api/posts/official ─────────────────────────────────────────────────
// Admins only: the @brandthread account's published, scheduled and draft
// Threads (newest first) for the bulk-upload screen. Visible to admins even
// while OFFICIAL_SEED_CONTENT_PUBLIC is off.
router.get("/official", requireAuth, async (req, res) => {
  const clerkId = (req as any).clerkUserId as string;
  if (!(await isPlatformAdmin(clerkId))) return res.status(403).json({ error: "Admin access required" });
  const rows = await db.select().from(posts)
    .where(and(
      eq(posts.userId, OFFICIAL_ACCOUNT_CLERK_ID),
      inArray(posts.postStatus, ["draft", "scheduled", "published"]),
    ))
    .orderBy(desc(posts.createdAt))
    .limit(100);
  const details = await postDetails(rows, clerkId);
  const credits = new Map((await attachCredits(rows.map((r) => ({ id: r.id, creditHandle: r.creditHandle, creditName: r.creditName }))))
    .map((r) => [r.id, r.credit]));
  return res.json({ posts: details.map((d: any) => ({ ...d, credit: credits.get(d.id) ?? null })) });
});

// ─── GET /api/posts/mine ─────────────────────────────────────────────────────
// Authenticated own-post library (buyer or seller). Unlike /api/public/posts
// this includes only the caller's own published, draft, and scheduled posts —
// buyers need this too, to resume their own drafts (item 117).
// Query params: ?limit=&offset= (default 100, capped at MAX_PAGE_LIMIT) — a
// long-lived seller's full post history was previously loaded unbounded.
const MINE_STATUS_FILTERS = ["draft", "scheduled", "published", "archived"] as const;
router.get("/mine", requireAuth, async (req, res) => {
  const clerkId = (req as any).clerkUserId as string;
  if (!await posterAccountType(clerkId)) {
    return res.status(403).json({ error: "Only buyer and seller accounts can manage posts.", code: "ACCOUNT_TYPE_REQUIRED" });
  }
  const page = parsePagination(req.query, { limit: 100 });
  if (!page.success) return res.status(400).json({ error: "Invalid pagination", code: "VALIDATION_ERROR" });
  const { limit, offset } = page.data;
  try {
    const statusFilter = typeof req.query.status === "string" ? req.query.status : undefined;
    if (statusFilter !== undefined && !MINE_STATUS_FILTERS.includes(statusFilter as never)) {
      return res.status(400).json({ error: `status must be one of ${MINE_STATUS_FILTERS.join(", ")}`, code: "VALIDATION_ERROR" });
    }
    const rows = await db.select().from(posts)
      .where(and(
        eq(posts.userId, clerkId),
        statusFilter
          ? eq(posts.postStatus, statusFilter)
          : inArray(posts.postStatus, ["draft", "scheduled", "published", "archived"]),
      ))
      // Pinned posts first, newest pin first (Pin to your profile; lib/postPins.ts).
      .orderBy(pinnedFirst(posts.id), desc(posts.createdAt))
      .limit(limit)
      .offset(offset);
    setPaginationHeaders(res, page.data, rows.length);
    const pins = await pinnedAtByPostId(rows.map((row) => row.id));
    return res.json((await postDetails(rows, clerkId)).map((post: any) => ({ ...post, pinnedAt: pins.get(post.id) ?? null })));
  } catch (err) {
    req.log.error({ err, clerkId }, "Failed to fetch seller posts");
    return res.status(500).json({ error: "Failed to fetch seller posts" });
  }
});

// ─── PATCH /api/posts/:id ────────────────────────────────────────────────────
router.patch("/:id", requireAuth, validateBody(updatePostBody), async (req, res) => {
  const clerkId = (req as any).clerkUserId as string;
  const id = req.params.id;
  if (typeof id !== "string" || !UUID_RE.test(id)) {
    return res.status(404).json({ error: "Post not found" });
  }
  const posterType = await posterAccountType(clerkId);
  if (!posterType) {
    return res.status(403).json({ error: "Only buyer and seller accounts can manage posts.", code: "ACCOUNT_TYPE_REQUIRED" });
  }
  const isBuyerPoster = posterType === "buyer";

  const body = req.body as Record<string, unknown>;
  const [existing] = await db.select().from(posts)
    .where(and(eq(posts.id, id), eq(posts.userId, clerkId))).limit(1);
  // A deleted post is gone (its Mux asset is already scheduled for removal);
  // PATCH must not edit it or bring it back.
  if (!existing || existing.postStatus === "deleted") return res.status(404).json({ error: "Post not found" });

  // Buyer posting rules apply on update too (item 117: buyers can resume
  // their own drafts, but the same restrictions as creation still hold —
  // see the matching isBuyer block in POST / above).
  if (isBuyerPoster) {
    const nextMediaType = (body.mediaType as string | undefined) ?? existing.mediaType;
    if (nextMediaType !== "photo" && nextMediaType !== "slideshow" && nextMediaType !== "video") {
      return res.status(403).json({ error: "Buyer accounts can post photos, slideshows and videos.", code: "BUYER_MEDIA_TYPE" });
    }
    if (body.surface === "thread" || existing.surface === "thread") {
      return res.status(403).json({ error: "Buyer accounts cannot post to Threads.", code: "BUYER_NO_THREADS" });
    }
    if (Array.isArray(body.taggedProductIds) && body.taggedProductIds.length > 0) {
      const ids = body.taggedProductIds.filter((id: unknown): id is string => typeof id === "string");
      if (ids.length !== body.taggedProductIds.length || ids.length > MAX_BUYER_TAGS
        || (await productsMissingFromCloset(clerkId, ids)).length > 0) {
        return res.status(403).json({ error: "You can tag pieces from your closet only.", code: "BUYER_NO_PRODUCT_TAGS" });
      }
    }
    if (body.scheduledAt) {
      return res.status(403).json({ error: "Buyer posts cannot be scheduled.", code: "BUYER_NO_SCHEDULING" });
    }
  }

  const updates: Partial<typeof posts.$inferInsert> = {};
  if (body.mediaUrl !== undefined) {
    if (typeof body.mediaUrl !== "string") return res.status(400).json({ error: "mediaUrl must be a string" });
    updates.mediaUrl = body.mediaUrl;
  }
  if (body.thumbnailUrl !== undefined) {
    if (body.thumbnailUrl !== null && typeof body.thumbnailUrl !== "string") {
      return res.status(400).json({ error: "thumbnailUrl must be a string or null" });
    }
    updates.thumbnailUrl = body.thumbnailUrl as string | null;
  }
  if (body.mediaUrls !== undefined) {
    if (!Array.isArray(body.mediaUrls) || body.mediaUrls.some((url) => typeof url !== "string")) {
      return res.status(400).json({ error: "mediaUrls must be an array of strings" });
    }
    updates.mediaUrls = body.mediaUrls as string[];
    updates.mediaUrl = (body.mediaUrls as string[])[0] ?? "";
  }
  if (body.mediaPaths !== undefined) {
    if (!Array.isArray(body.mediaPaths)) {
      return res.status(400).json({ error: "mediaPaths must be an array" });
    }
    const patchSurface = isPostSurface(body.surface) ? body.surface : (isPostSurface(existing.surface) ? existing.surface : "thread");
    const patchCap = MAX_SLIDES_BY_SURFACE[patchSurface];
    if ((body.mediaPaths as unknown[]).length > patchCap) {
      return res.status(400).json({ error: `mediaPaths: max ${patchCap} entries` });
    }
    if ((body.mediaPaths as unknown[]).some((p) => !validObjectPath(p))) {
      return res.status(400).json({ error: "mediaPaths must be an array of valid object paths" });
    }
    const patchPaths = body.mediaPaths as string[];
    if (new Set(patchPaths).size !== patchPaths.length) {
      return res.status(400).json({ error: "mediaPaths must not contain duplicates" });
    }
    updates.mediaPaths = patchPaths;
  }
  if (body.slideOverlays !== undefined) {
    // Strictly validate — cannot trust caller bypassed compose-slideshow
    const patchOverlayResult = validateSlideOverlays(body.slideOverlays);
    if (!patchOverlayResult.ok) {
      return res.status(400).json({ error: patchOverlayResult.error });
    }
    updates.slideOverlays = patchOverlayResult.records as any;
  }
  if (body.mediaType !== undefined) {
    if (typeof body.mediaType !== "string" || body.mediaType.trim() === "") {
      return res.status(400).json({ error: "mediaType must be a non-empty string" });
    }
    updates.mediaType = body.mediaType;
  }
  const replacementVideo = updates.mediaUrl ?? updates.mediaUrls?.[0];
  if ((updates.mediaUrl !== undefined || updates.mediaUrls !== undefined || updates.mediaType !== undefined) &&
    (updates.mediaType ?? existing.mediaType) !== "video") {
    updates.videoHlsUrl = null;
    updates.videoHlsStatus = null;
    updates.videoMuxAssetId = null;
  }
  if ((updates.mediaType ?? existing.mediaType) === "video" && replacementVideo) {
    const suffix = replacementVideo.match(/\/api\/(?:v1\/)?posts\/media\/(uploads\/[A-Za-z0-9._/-]+)$/)?.[1];
    if (suffix) {
      try {
        const path = await normalizeFeedVideoPath(`/objects/${suffix}`, clerkId);
        updates.mediaUrl = composedMediaUrl(req, path);
        updates.mediaUrls = [updates.mediaUrl];
        const master = feedStreamMasterPath(path);
        updates.videoHlsUrl = master ? composedMediaUrl(req, master) : null;
        updates.videoHlsStatus = master ? "ready" : null;
        updates.videoMuxAssetId = null;
      } catch (err) {
        req.log.error({ err }, "Could not prepare replacement feed video");
        return res.status(422).json({ error: "This video could not be prepared for playback.", code: "VIDEO_ENCODING_FAILED" });
      }
    }
  }
  if (body.surface !== undefined) {
    if (!isPostSurface(body.surface)) return res.status(400).json({ error: "surface must be 'thread' or 'profile'" });
    updates.surface = body.surface;
  }
  if (body.aspectRatio !== undefined) {
    if (!["9:16", "4:5", "3:4", "1:1"].includes(body.aspectRatio as string)) {
      return res.status(400).json({ error: "aspectRatio must be 9:16, 4:5, 3:4, or 1:1" });
    }
    updates.aspectRatio = body.aspectRatio as string;
  }
  if (body.caption !== undefined && typeof body.caption !== "string") {
    return res.status(400).json({ error: "caption must be a string" });
  }
  if (body.hashtags !== undefined && (!Array.isArray(body.hashtags) || body.hashtags.some((tag) => typeof tag !== "string"))) {
    return res.status(400).json({ error: "hashtags must be an array of strings" });
  }
  if (body.caption !== undefined || body.hashtags !== undefined) {
    const nextText = publicPostText(
      body.caption !== undefined ? body.caption : existing.caption,
      body.hashtags !== undefined ? body.hashtags : existing.hashtags,
    );
    const decision = evaluateContent(nextText, "public");
    if (decision.action === "reject") {
      return res.status(422).json({
        error: `${decision.reason} Edit your caption and try again.`,
        category: decision.category,
        code: "CONTENT_REJECTED",
      });
    }
    if (decision.action === "hold" && existing.moderationStatus === "visible") {
      updates.moderationStatus = "held";
      updates.moderationReason = decision.category;
      await enqueueAutoFilterReport({
        targetType: existing.mediaType === "video" ? "video" : "post",
        targetId: existing.id,
        ownerId: clerkId,
        excerpt: nextText,
        category: decision.category,
        label: existing.mediaType === "video" ? "Video" : "Post",
      });
    }
  }
  if (body.caption !== undefined) {
    if (typeof body.caption !== "string") return res.status(400).json({ error: "caption must be a string" });
    updates.caption = body.caption;
  }
  if (body.hashtags !== undefined) {
    if (!Array.isArray(body.hashtags) || body.hashtags.some((tag) => typeof tag !== "string")) {
      return res.status(400).json({ error: "hashtags must be an array of strings" });
    }
  }
  if (body.caption !== undefined || body.hashtags !== undefined) {
    updates.hashtags = mergeHashtags(
      body.hashtags !== undefined ? body.hashtags : existing.hashtags,
      body.caption !== undefined ? body.caption : existing.caption,
    );
  }
  const patchLocation = await resolvePostLocation(clerkId, body);
  if (!patchLocation.ok) {
    return res.status(patchLocation.status).json({ error: patchLocation.error, ...(patchLocation.code ? { code: patchLocation.code } : {}) });
  }
  if (patchLocation.placeId !== undefined) updates.placeId = patchLocation.placeId;
  if (body.styleTags !== undefined) {
    if (!Array.isArray(body.styleTags) || body.styleTags.some((tag) => typeof tag !== "string")) {
      return res.status(400).json({ error: "styleTags must be an array of strings" });
    }
    updates.styleTags = body.styleTags as string[];
  }
  if (body.sound !== undefined) {
    if (body.sound !== null && (typeof body.sound !== "object" || Array.isArray(body.sound))) {
      return res.status(400).json({ error: "sound must be an object or null" });
    }
    updates.sound = body.sound as typeof posts.$inferInsert.sound;
  }
  if (body.visibility !== undefined) {
    if (!body.visibility || typeof body.visibility !== "object" || Array.isArray(body.visibility)) {
      return res.status(400).json({ error: "visibility must be an object" });
    }
    const visibility = body.visibility as Record<string, unknown>;
    if (["allowComments", "allowReposts", "showLikeCount"].some((key) => typeof visibility[key] !== "boolean")) {
      return res.status(400).json({ error: "visibility controls must be booleans" });
    }
    if (visibility.isPublic !== undefined && typeof visibility.isPublic !== "boolean") {
      return res.status(400).json({ error: "visibility.isPublic must be a boolean" });
    }
    if (visibility.allowDownloads !== undefined && typeof visibility.allowDownloads !== "boolean") {
      return res.status(400).json({ error: "visibility.allowDownloads must be a boolean" });
    }
    updates.visibility = body.visibility as typeof posts.$inferInsert.visibility;
  }
  if (body.postStatus !== undefined && (
    typeof body.postStatus !== "string" || !POST_STATUSES.includes(body.postStatus as PostStatus)
  )) {
    return res.status(400).json({ error: `postStatus must be one of ${POST_STATUSES.join(", ")}` });
  }

  const parsedScheduledAt = parseScheduledAt(body.scheduledAt);
  if (body.scheduledAt !== undefined && parsedScheduledAt === undefined) {
    return res.status(400).json({ error: "scheduledAt must be a valid ISO date or null" });
  }
  if (parsedScheduledAt) {
    const windowError = scheduleWindowError(parsedScheduledAt);
    if (windowError) return res.status(400).json({ error: windowError, code: "INVALID_SCHEDULE_TIME" });
  }
  if (body.isDraft !== undefined && typeof body.isDraft !== "boolean") {
    return res.status(400).json({ error: "isDraft must be a boolean" });
  }
  const wantsDraft = body.isDraft === true || body.postStatus === "draft";
  const scheduled = body.scheduledAt !== undefined ? parsedScheduledAt : existing.scheduledAt;
  if (wantsDraft && scheduled) {
    return res.status(400).json({ error: "Draft posts cannot also be scheduled" });
  }

  const now = new Date();
  const requestedStatus = body.postStatus as PostStatus | undefined;
  let nextStatus = existing.postStatus as PostStatus;
  if (requestedStatus === "deleted") nextStatus = "deleted";
  else if (wantsDraft) nextStatus = "draft";
  else if (requestedStatus === "archived") nextStatus = "archived";
  else if (scheduled && scheduled.getTime() > now.getTime()) nextStatus = "scheduled";
  else if (requestedStatus === "published" || body.isDraft === false || body.scheduledAt !== undefined) nextStatus = "published";

  // Going live (draft/archived -> published or scheduled) is posting: the same
  // suspension / deletion gate as POST /, /schedule and /publish-now.
  const goesLive = (nextStatus === "published" || nextStatus === "scheduled")
    && existing.postStatus !== "published" && existing.postStatus !== "scheduled";
  if (goesLive) {
    const restriction = await publishingRestriction(clerkId);
    if (restriction) return res.status(restriction.status).json(restriction.body);
  }

  updates.postStatus = nextStatus;
  updates.scheduledAt = nextStatus === "scheduled" ? scheduled : null;
  updates.publishedAt = nextStatus === "published" ? (existing.publishedAt ?? now) : existing.publishedAt;
  updates.updatedAt = now;
  const nextVisibility = (updates.visibility ?? existing.visibility) as typeof posts.$inferInsert.visibility;
  const nextMediaPaths = [
    ...composedMediaPaths({
      mediaUrl: (updates.mediaUrl as string | undefined) ?? existing.mediaUrl,
      thumbnailUrl: (updates.thumbnailUrl as string | null | undefined) ?? existing.thumbnailUrl,
    }),
    // Include all slide media paths (new or existing)
    ...((updates.mediaPaths as string[] | undefined) ?? existing.mediaPaths ?? []),
    // Carousel posters
    ...(existing.slides ?? []).map((sl) => sl.thumbnailPath),
  ].filter((p): p is string => !!p);

  const taggedProductIds = body.taggedProductIds;
  if (taggedProductIds !== undefined && (
    !Array.isArray(taggedProductIds) || taggedProductIds.some((productId) => typeof productId !== "string")
  )) {
    return res.status(400).json({ error: "taggedProductIds must be an array of strings" });
  }

  if (
    updates.mediaUrl !== undefined || updates.mediaUrls !== undefined ||
    updates.mediaPaths !== undefined || updates.thumbnailUrl !== undefined
  ) {
    // Media changed: re-measure so the stored pixel sizes stay true.
    const dims = await measurePostMedia({
      mediaUrl: updates.mediaUrl ?? existing.mediaUrl,
      thumbnailUrl: updates.thumbnailUrl !== undefined ? updates.thumbnailUrl : existing.thumbnailUrl,
      mediaUrls: updates.mediaUrls ?? existing.mediaUrls,
      mediaPaths: updates.mediaPaths ?? existing.mediaPaths,
      slides: existing.slides,
    }).catch(() => null);
    if (dims) {
      Object.assign(updates, {
        mediaWidth: dims.mediaWidth,
        mediaHeight: dims.mediaHeight,
        thumbnailWidth: dims.thumbnailWidth,
        thumbnailHeight: dims.thumbnailHeight,
        mediaDimensions: dims.mediaDimensions,
      });
    }
  }

  try {
    // Demote before the database transition; promote only after it. This keeps
    // failures closed rather than exposing unpublished composed objects.
    const shouldBePublic = nextStatus === "published" && nextVisibility?.isPublic !== false;
    if (!shouldBePublic) {
      await setComposedMediaVisibility(clerkId, nextMediaPaths, "private");
    }
    const updated = await db.transaction(async (tx) => {
      const [post] = await tx.update(posts).set(updates).where(eq(posts.id, id)).returning();
      if (updates.hashtags !== undefined) {
        await syncPostHashtags(id, updates.hashtags, post.createdAt, tx as any);
      }
      if (taggedProductIds !== undefined) {
        const validIds = (taggedProductIds as string[]).filter((productId) => UUID_RE.test(productId));
        const ownedProducts = validIds.length > 0
          ? await tx.select({ id: products.id }).from(products)
            .where(and(inArray(products.id, validIds), isNull(products.deletedAt), isBuyerPoster ? undefined : eq(products.ownerId, clerkId)))
          : [];
        await tx.delete(postTaggedProducts).where(eq(postTaggedProducts.postId, id));
        if (ownedProducts.length > 0) {
          await tx.insert(postTaggedProducts).values(
            ownedProducts.map((product, position) => ({ postId: id, productId: product.id, position })),
          );
        }
      }
      return post;
    });
    if (shouldBePublic) {
      await setComposedMediaVisibility(clerkId, nextMediaPaths, "public");
    }
    // People tags follow the caption's @handles; tagged people hear once it's live.
    if (updates.caption !== undefined) await syncAndNotifyPostUserTags(updated, req.log);
    else await notifyPostUserTags(updated.id).catch(() => {});
    return res.json((await postDetails([updated], clerkId))[0]);
  } catch (err) {
    req.log.error({ err, clerkId, postId: id }, "Failed to update seller post");
    return res.status(500).json({ error: "Failed to update post" });
  }
});

// ─── Drafts & scheduling (see docs/social/drafts-and-scheduling.md) ──────────

async function loadOwnedPost(req: any, res: any) {
  const clerkId = req.clerkUserId as string;
  const id = req.params.id;
  if (typeof id !== "string" || !UUID_RE.test(id)) {
    res.status(404).json({ error: "Post not found" });
    return null;
  }
  // Admins manage @brandthread posts as if they were their own.
  const official = await loadOfficialPostForAdmin(clerkId, id);
  if (official) return { clerkId, posterType: "seller" as const, existing: official };
  const posterType = await posterAccountType(clerkId);
  if (!posterType) {
    res.status(403).json({ error: "Only buyer and seller accounts can manage posts.", code: "ACCOUNT_TYPE_REQUIRED" });
    return null;
  }
  const [existing] = await db.select().from(posts)
    .where(and(eq(posts.id, id), eq(posts.userId, clerkId))).limit(1);
  if (!existing) {
    res.status(404).json({ error: "Post not found" });
    return null;
  }
  return { clerkId, posterType, existing };
}

/** The official post `id` when `clerkId` is a platform admin, else null. */
async function loadOfficialPostForAdmin(clerkId: string, id: string) {
  const [row] = await db.select().from(posts)
    .where(and(eq(posts.id, id), eq(posts.userId, OFFICIAL_ACCOUNT_CLERK_ID))).limit(1);
  if (!row || !(await isPlatformAdmin(clerkId))) return null;
  return row;
}

// POST /api/posts/:id/schedule { scheduledAt } — draft or scheduled -> scheduled (also reschedules)
router.post("/:id/schedule", requireAuth, validateBody(schedulePostBody), async (req, res) => {
  const ctx = await loadOwnedPost(req, res);
  if (!ctx) return;
  const { clerkId, posterType, existing } = ctx;
  if (posterType === "buyer") {
    return res.status(403).json({ error: "Buyer posts cannot be scheduled.", code: "BUYER_NO_SCHEDULING" });
  }
  if (existing.postStatus !== "draft" && existing.postStatus !== "scheduled") {
    return res.status(409).json({ error: "Only drafts and scheduled posts can be scheduled.", code: "POST_NOT_SCHEDULABLE" });
  }
  const restriction = await publishingRestriction(clerkId);
  if (restriction) return res.status(restriction.status).json(restriction.body);
  const at = parseScheduledAt((req.body as Record<string, unknown>)?.scheduledAt);
  if (!at) return res.status(400).json({ error: "scheduledAt must be a valid ISO date", code: "INVALID_SCHEDULE_TIME" });
  const windowError = scheduleWindowError(at);
  if (windowError) return res.status(400).json({ error: windowError, code: "INVALID_SCHEDULE_TIME" });
  const [updated] = await db.update(posts)
    .set({ postStatus: "scheduled", scheduledAt: at, updatedAt: new Date() })
    .where(and(eq(posts.id, existing.id), inArray(posts.postStatus, ["draft", "scheduled"])))
    .returning();
  if (!updated) return res.status(409).json({ error: "Post is no longer schedulable.", code: "POST_NOT_SCHEDULABLE" });
  return res.json((await postDetails([updated]))[0]);
});

// POST /api/posts/:id/unschedule — scheduled -> draft
router.post("/:id/unschedule", requireAuth, async (req, res) => {
  const ctx = await loadOwnedPost(req, res);
  if (!ctx) return;
  const { existing } = ctx;
  if (existing.postStatus === "draft") return res.json((await postDetails([existing]))[0]);
  if (existing.postStatus !== "scheduled") {
    return res.status(409).json({ error: "Only scheduled posts can be moved back to drafts.", code: "POST_NOT_SCHEDULED" });
  }
  const now = new Date();
  const [updated] = await db.update(posts)
    .set({ postStatus: "draft", scheduledAt: null, updatedAt: now })
    .where(and(eq(posts.id, existing.id), eq(posts.postStatus, "scheduled"), gte(posts.scheduledAt, now)))
    .returning();
  if (!updated) return res.status(409).json({ error: "This post is already going live.", code: "POST_ALREADY_LIVE" });
  return res.json((await postDetails([updated]))[0]);
});

// POST /api/posts/:id/publish-now — draft or scheduled -> published (idempotent for published)
router.post("/:id/publish-now", requireAuth, async (req, res) => {
  const ctx = await loadOwnedPost(req, res);
  if (!ctx) return;
  const { clerkId, existing } = ctx;
  if (existing.postStatus === "published") return res.json((await postDetails([existing]))[0]);
  if (existing.postStatus !== "draft" && existing.postStatus !== "scheduled") {
    return res.status(409).json({ error: "Only drafts and scheduled posts can be published.", code: "POST_NOT_PUBLISHABLE" });
  }
  const restriction = await publishingRestriction(clerkId);
  if (restriction) return res.status(restriction.status).json(restriction.body);
  const now = new Date();
  const [updated] = await db.update(posts)
    .set({ postStatus: "published", scheduledAt: null, publishedAt: now, createdAt: now, updatedAt: now })
    .where(and(eq(posts.id, existing.id), inArray(posts.postStatus, ["draft", "scheduled"])))
    .returning();
  if (!updated) {
    const [current] = await db.select().from(posts).where(eq(posts.id, existing.id)).limit(1);
    return res.json((await postDetails([current]))[0]);
  }
  await onPostPublished(updated);
  return res.json((await postDetails([updated]))[0]);
});

// ─── DELETE /api/posts/:id ───────────────────────────────────────────────────
router.delete("/:id", requireAuth, async (req, res) => {
  const clerkId = (req as any).clerkUserId as string;
  const id = req.params.id;
  if (typeof id !== "string" || !UUID_RE.test(id)) {
    return res.status(404).json({ error: "Post not found" });
  }
  // Fetch existing post to get all media paths for cleanup
  const official = await loadOfficialPostForAdmin(clerkId, id);
  const authorId = official ? OFFICIAL_ACCOUNT_CLERK_ID : clerkId;
  const [existing] = official ? [official] : await db.select().from(posts)
    .where(and(eq(posts.id, id), eq(posts.userId, clerkId))).limit(1);
  if (!existing) return res.status(404).json({ error: "Post not found" });

  const [deleted] = await db.update(posts)
    .set({ postStatus: "deleted", scheduledAt: null, updatedAt: new Date() })
    .where(and(eq(posts.id, id), eq(posts.userId, authorId)))
    .returning({ id: posts.id });
  if (!deleted) return res.status(404).json({ error: "Post not found" });
  scheduleMuxAssetRemoval(existing.videoMuxAssetId);

  // Fire-and-forget: clean up all composed slide media paths
  const slidePaths = [
    ...(existing.mediaPaths ?? []),
    ...(existing.slides ?? []).map((sl) => sl.thumbnailPath),
  ].filter(Boolean);
  if (slidePaths.length > 0) {
    Promise.all(
      slidePaths.map((p) =>
        setComposedMediaVisibility(clerkId, [p], "private").catch(() => {}),
      ),
    ).catch(() => {});
  }

  return res.json({ id: deleted.id, deleted: true });
});

// ─── GET /api/posts/:id/analytics ────────────────────────────────────────────
// Owner-only, server-verified post performance.
//
// Metric availability:
// - likes/reposts: always returned from durable interaction rows.
// - views: returned only after explicit `view` events have been recorded.
// - saves: current live saves from saved_items (`item_type = post`).
// - product clicks: explicit `shop_click` events.
// - conversions: non-cancelled orders whose source_post_id matches this post.
// - retention: average watch time only when valid `watch_time` samples exist.
//
// We intentionally do not derive views from feed delivery, infer completion
// rate without media duration, or fabricate unavailable values.
router.get("/:id/analytics", requireAuth, async (req, res) => {
  const ownerId = (req as any).clerkUserId as string;
  const { id } = req.params;
  if (typeof id !== "string" || !UUID_RE.test(id)) {
    return res.status(404).json({ error: "Post analytics not found" });
  }

  const [post] = await db
    .select({
      id: posts.id,
      mediaType: posts.mediaType,
      mediaUrl: posts.mediaUrl,
      caption: posts.caption,
      createdAt: posts.createdAt,
    })
    .from(posts)
    .where(and(eq(posts.id, id), eq(posts.userId, ownerId)))
    .limit(1);

  // Deliberately return the same response for a missing post and another
  // seller's post so this endpoint never reveals ownership information.
  if (!post) {
    return res.status(404).json({ error: "Post analytics not found" });
  }

  try {
    const [interactionRows, saveRows, conversionRows, watchRows, commentCounts] = await Promise.all([
      db
        .select({
          type: interactions.type,
          count: sql<number>`count(*)::int`,
          uniqueUsers: sql<number>`count(distinct ${interactions.userId})::int`,
        })
        .from(interactions)
        .where(and(
          eq(interactions.postId, id),
          inArray(interactions.type, ["like", "repost", "view", "shop_click", "share"]),
          // The owner opening their own post is not an audience signal.
          ne(interactions.userId, ownerId),
        ))
        .groupBy(interactions.type),
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(savedItems)
        .where(and(eq(savedItems.itemType, "post"), eq(savedItems.targetId, id))),
      db
        .select({
          count: sql<number>`count(*)::int`,
          revenueCents: sql<number>`coalesce(sum(${orders.totalCents}), 0)::int`,
        })
        .from(orders)
        .where(and(
          eq(orders.ownerId, ownerId),
          eq(orders.sourcePostId, id),
          sql`${orders.status} != 'cancelled'`,
        )),
      db
        .select({ value: interactions.value })
        .from(interactions)
        .where(and(eq(interactions.postId, id), eq(interactions.type, "watch_time"))),
      visibleCommentCounts([id]),
    ]);

    const interactionsByType = new Map(
      interactionRows.map((row) => [
        row.type,
        { count: Number(row.count), uniqueUsers: Number(row.uniqueUsers) },
      ]),
    );
    const views = interactionsByType.get("view");
    const productClicks = interactionsByType.get("shop_click");
    const validWatchSeconds = watchRows
      .map((row) => Number(row.value))
      .filter((value) => Number.isFinite(value) && value >= 0);
    const conversionCount = Number(conversionRows[0]?.count ?? 0);
    const productClickCount = productClicks?.count ?? 0;

    return res.json({
      post: {
        ...post,
        createdAt: post.createdAt.toISOString(),
      },
      metrics: {
        likes: interactionsByType.get("like")?.count ?? 0,
        reposts: interactionsByType.get("repost")?.count ?? 0,
        shares: interactionsByType.get("share")?.count ?? 0,
        comments: commentCounts.get(id) ?? 0,
        views: views
          ? { tracked: true, count: views.count, uniqueViewers: views.uniqueUsers }
          : { tracked: false, count: null, uniqueViewers: null },
        saves: {
          tracked: true,
          count: Number(saveRows[0]?.count ?? 0),
        },
        productClicks: {
          tracked: true,
          count: productClickCount,
          uniqueClickers: productClicks?.uniqueUsers ?? 0,
        },
        conversions: {
          tracked: true,
          orders: conversionCount,
          revenueCents: Number(conversionRows[0]?.revenueCents ?? 0),
          rate: productClickCount > 0 ? conversionCount / productClickCount : null,
        },
        retention: validWatchSeconds.length > 0
          ? {
              tracked: true,
              sampleCount: validWatchSeconds.length,
              averageWatchTimeSeconds:
                validWatchSeconds.reduce((sum, seconds) => sum + seconds, 0) /
                validWatchSeconds.length,
            }
          : {
              tracked: false,
              sampleCount: 0,
              averageWatchTimeSeconds: null,
            },
      },
    });
  } catch (err) {
    req.log.error({ err, ownerId, postId: id }, "Failed to load post analytics");
    return res.status(500).json({ error: "Failed to load post analytics" });
  }
});

// ─── Recently watched buyer videos ───────────────────────────────────────────
// Keep this static route before /:id so "watched-videos" is not treated as an id.
router.get("/watched-videos", requireAuth, async (req, res) => {
  const viewerId = (req as any).clerkUserId as string;
  const cursorValue = req.query.cursor;
  let cursor: { timestamp: Date; postId: string } | null = null;
  if (cursorValue !== undefined) {
    if (typeof cursorValue !== "string" || cursorValue.length === 0 || cursorValue.length > 256) {
      return res.status(400).json({ error: "Invalid cursor" });
    }
    try {
      const parsed = JSON.parse(Buffer.from(cursorValue, "base64url").toString("utf8")) as {
        timestamp?: unknown;
        postId?: unknown;
      };
      if (
        typeof parsed.timestamp !== "string" ||
        typeof parsed.postId !== "string" ||
        !UUID_RE.test(parsed.postId)
      ) {
        return res.status(400).json({ error: "Invalid cursor" });
      }
      const timestamp = new Date(parsed.timestamp);
      if (Number.isNaN(timestamp.getTime()) || timestamp.toISOString() !== parsed.timestamp) {
        return res.status(400).json({ error: "Invalid cursor" });
      }
      cursor = { timestamp, postId: parsed.postId };
    } catch {
      return res.status(400).json({ error: "Invalid cursor" });
    }
  }

  // History is always bounded by the server clock, not by a client-supplied
  // date. Access and visibility are re-evaluated on every page.
  const cutoff = new Date(Date.now() - 36 * 60 * 60 * 1000);
  const rows = await db.select({
    postId: posts.id,
    authorId: posts.userId,
    authorName: sql<string>`COALESCE(NULLIF(${users.brandName}, ''), NULLIF(${users.displayName}, ''), '@' || NULLIF(${users.username}, ''), 'Someone')`,
    authorAccountType: users.accountType,
    caption: posts.caption,
    thumbnailUrl: posts.thumbnailUrl,
    watchedAt: interactions.createdAt,
  }).from(interactions)
    .innerJoin(posts, eq(posts.id, interactions.postId))
    .innerJoin(users, eq(users.clerkId, posts.userId))
    .where(and(
      eq(interactions.userId, viewerId),
      eq(interactions.type, "video_watched"),
      gte(interactions.createdAt, cutoff),
      watchedPostAccessCondition(viewerId),
      ...(cursor ? [
        or(
          lt(interactions.createdAt, cursor.timestamp),
          and(
            eq(interactions.createdAt, cursor.timestamp),
            lt(posts.id, cursor.postId),
          ),
        ),
      ] : []),
    ))
    .orderBy(desc(interactions.createdAt), desc(posts.id))
    .limit(51);

  const hasMore = rows.length > 50;
  const page = hasMore ? rows.slice(0, 50) : rows;
  const last = page[page.length - 1];
  const nextCursor = hasMore && last
    ? Buffer.from(JSON.stringify({ timestamp: last.watchedAt.toISOString(), postId: last.postId })).toString("base64url")
    : null;
  return res.json({
    items: page.map((row) => ({
      ...row,
      thumbnailUrl: composedMediaPath(row.thumbnailUrl)
        ? composedMediaUrl(req, composedMediaPath(row.thumbnailUrl)!)
        : row.thumbnailUrl,
    })),
    nextCursor,
  });
});

// ─── GET /api/posts/my-reposts ──────────────────────────────────────────────
// Reposts on your own profile (polish #146, TikTok's Reposts tab): posts you
// reposted, newest first, still visible to you. Cursor-paged like
// /watched-videos.
router.get("/my-reposts", requireAuth, async (req, res) => {
  const viewerId = (req as any).clerkUserId as string;
  const cursorValue = req.query.cursor;
  let cursor: { timestamp: Date; postId: string } | null = null;
  if (cursorValue !== undefined) {
    try {
      if (typeof cursorValue !== "string" || cursorValue.length === 0 || cursorValue.length > 256) throw new Error("bad");
      const parsed = JSON.parse(Buffer.from(cursorValue, "base64url").toString("utf8")) as { timestamp?: unknown; postId?: unknown };
      if (typeof parsed.timestamp !== "string" || typeof parsed.postId !== "string" || !UUID_RE.test(parsed.postId)) throw new Error("bad");
      const timestamp = new Date(parsed.timestamp);
      if (Number.isNaN(timestamp.getTime()) || timestamp.toISOString() !== parsed.timestamp) throw new Error("bad");
      cursor = { timestamp, postId: parsed.postId };
    } catch {
      return res.status(400).json({ error: "Invalid cursor" });
    }
  }

  const rows = await db.select({
    postId: posts.id,
    authorId: posts.userId,
    authorName: sql<string>`COALESCE(NULLIF(${users.brandName}, ''), NULLIF(${users.displayName}, ''), '@' || NULLIF(${users.username}, ''), 'Someone')`,
    authorAccountType: users.accountType,
    caption: posts.caption,
    mediaType: posts.mediaType,
    mediaUrl: posts.mediaUrl,
    thumbnailUrl: posts.thumbnailUrl,
    repostedAt: interactions.createdAt,
  }).from(interactions)
    .innerJoin(posts, eq(posts.id, interactions.postId))
    .innerJoin(users, eq(users.clerkId, posts.userId))
    .where(and(
      eq(interactions.userId, viewerId),
      eq(interactions.type, "repost"),
      watchedPostAccessCondition(viewerId),
      ...(cursor ? [
        or(
          lt(interactions.createdAt, cursor.timestamp),
          and(eq(interactions.createdAt, cursor.timestamp), lt(posts.id, cursor.postId)),
        ),
      ] : []),
    ))
    .orderBy(desc(interactions.createdAt), desc(posts.id))
    .limit(61);

  const hasMore = rows.length > 60;
  const page = hasMore ? rows.slice(0, 60) : rows;
  const last = page[page.length - 1];
  const nextCursor = hasMore && last
    ? Buffer.from(JSON.stringify({ timestamp: last.repostedAt.toISOString(), postId: last.postId })).toString("base64url")
    : null;
  const resolveMedia = (url: string | null) =>
    url && composedMediaPath(url) ? composedMediaUrl(req, composedMediaPath(url)!) : url;
  return res.json({
    items: page.map(({ mediaUrl, ...row }) => ({
      ...row,
      // Photo posts have no separate thumbnail: the photo is the cover.
      thumbnailUrl: resolveMedia(row.thumbnailUrl ?? (row.mediaType === "video" ? null : mediaUrl)),
    })),
    nextCursor,
  });
});

router.post("/:id/watched", requireAuth, async (req, res) => {
  const viewerId = (req as any).clerkUserId as string;
  const { id } = req.params;
  if (typeof id !== "string" || !UUID_RE.test(id)) {
    return res.status(404).json({ error: "Post not found" });
  }

  const [post] = await db.select({ id: posts.id }).from(posts)
    .innerJoin(users, eq(users.clerkId, posts.userId))
    .where(and(eq(posts.id, id), watchedPostAccessCondition(viewerId)))
    .limit(1);
  if (!post) return res.status(404).json({ error: "Post not found" });

  const watchedAt = new Date();
  await db.insert(interactions).values({
    userId: viewerId,
    postId: id,
    type: "video_watched",
    clientEventId: `video-watched:${id}`,
  }).onConflictDoUpdate({
    target: [interactions.userId, interactions.clientEventId],
    targetWhere: sql`${interactions.clientEventId} IS NOT NULL`,
    set: { createdAt: watchedAt },
  });

  return res.json({ action: "recorded", watchedAt });
});

// ─── GET /api/posts/:id ──────────────────────────────────────────────────────
router.get("/:id", async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(404).json({ error: "Post not found" });

  const [post] = await db.select().from(posts)
    .where(and(eq(posts.id, id), visiblePostCondition(new Date(), optionalViewerId(req))))
    .limit(1);
  if (!post) return res.status(404).json({ error: "Post not found" });
  const viewerId = optionalViewerId(req);
  if (viewerId && viewerId !== post.userId && await isBlockedEitherWay(viewerId, post.userId)) {
    return res.status(404).json({ error: "Post not found" });
  }
  // A buyer's profile POST is for the buyer and their mutual friends — never a public link.
  if (post.surface === "profile" && viewerId !== post.userId) {
    const [author] = await db.select({ accountType: users.accountType }).from(users).where(eq(users.clerkId, post.userId)).limit(1);
    if (author?.accountType === "buyer") {
      const edges = viewerId ? await db.select({ followerId: follows.followerId }).from(follows).where(or(
        and(eq(follows.followerId, viewerId), eq(follows.followingId, post.userId)),
        and(eq(follows.followerId, post.userId), eq(follows.followingId, viewerId)),
      )) : [];
      const mutual = !!viewerId && edges.some((e) => e.followerId === viewerId) && edges.some((e) => e.followerId === post.userId);
      // A fit check linked to a product is shown on that product's page (F6 fits).
      if (!mutual && !(await isFitCheckPost(post.id))) return res.status(404).json({ error: "Post not found" });
      if (!(await ownerAllows("whoCanSeePosts", post.userId, viewerId!))) {
        return res.status(404).json({ error: "Post not found" });
      }
    }
  }

  const [sellerRows, tags, likeRows, repostRows, commentCounts, shareRows, saveRows, publicReadRows] = await Promise.all([
    db.select({ displayName: users.displayName, brandName: users.brandName, verified: users.verified, username: users.username, isOfficial: users.isOfficialAccount,
      accountType: users.accountType, avatarUrl: sql<string | null>`coalesce(${users.profileImageUrl}, ${users.avatarUrl})` })
      .from(users).where(eq(users.clerkId, post.userId)).limit(1),
    db.select({
      productId: postTaggedProducts.productId,
      position:  postTaggedProducts.position,
      name:      products.name,
      images:    products.images,
    }).from(postTaggedProducts)
      .leftJoin(products, eq(products.id, postTaggedProducts.productId))
      .where(and(eq(postTaggedProducts.postId, id), taggedProductVisibleTo(viewerId)))
      .orderBy(postTaggedProducts.position),
    db.select({ count: count() }).from(interactions)
      .where(and(eq(interactions.postId, id), eq(interactions.type, "like"))),
    db.select({ count: count() }).from(interactions)
      .where(and(eq(interactions.postId, id), eq(interactions.type, "repost"))),
    visibleCommentCounts([id], viewerId),
    db.select({ count: count() }).from(interactions)
      .where(and(eq(interactions.postId, id), eq(interactions.type, "share"))),
    db.select({ count: count() }).from(savedItems)
      .where(and(eq(savedItems.targetId, id), eq(savedItems.itemType, "post"))),
    db.select({ id: posts.id }).from(posts)
      .where(and(eq(posts.id, id), publicPostCondition(new Date()))).limit(1),
  ]);

  const minPriceByProduct = await productMinPrices(tags.map((t) => t.productId));
  const stateFor = await viewerPostStates(viewerId, [post.id]);
  const singleLocation = await locationsByPlaceId([post.placeId]);
  const [withCredit] = await attachCredits([withLocation(post, singleLocation)]);
  const [detail] = await attachPostExtras(await attachQuoteData([{
    ...withCredit,
    ...stateFor(post.id),
    seller:       sellerRows[0] ?? null,
    taggedProducts: tags.map((t) => ({ ...t, priceCents: minPriceByProduct[t.productId] ?? 0 })),
    likeCount:    post.visibility?.showLikeCount === false ? null : likeRows[0]?.count ?? 0,
    repostCount:  repostRows[0]?.count ?? 0,
    sharesCount: shareRows[0]?.count ?? 0,
    savesCount: saveRows[0]?.count ?? 0,
    // A friend's buyer post is readable but is not public resharing material.
    canReshareToStory: post.userId === viewerId || (sellerRows[0]?.accountType === "seller" && publicReadRows.length > 0),
    commentsCount: commentCounts.get(id) ?? 0,
  }], viewerId));
  return res.json(detail);
});

// ─── GET /api/posts/:id/quotes ───────────────────────────────────────────────
// Public, paginated list of quote reposts of a post (newest first). Same
// visibility as any public post read; viewers never see quotes by people in a
// block relation with them. The original itself must be publicly visible.
router.get("/:id/quotes", async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(404).json({ error: "Post not found" });
  const page = parsePagination(req.query, { limit: 20 });
  if (!page.success || page.data.limit > 50) {
    return res.status(400).json({ error: "Invalid pagination", code: "VALIDATION_ERROR" });
  }
  const { limit, offset } = page.data;
  const viewerId = optionalViewerId(req);
  try {
    const [original] = await db.select({ id: posts.id, userId: posts.userId }).from(posts)
      .where(and(eq(posts.id, id), publicPostCondition()))
      .limit(1);
    if (!original || (viewerId && await isBlockedEitherWay(viewerId, original.userId))) {
      return res.status(404).json({ error: "Post not found" });
    }
    const rows = await db.select({
      id: posts.id,
      userId: posts.userId,
      caption: posts.caption,
      mediaUrl: posts.mediaUrl,
      thumbnailUrl: posts.thumbnailUrl,
      mediaType: posts.mediaType,
      createdAt: posts.createdAt,
      displayName: users.displayName,
      brandName: users.brandName,
      username: users.username,
      accountType: users.accountType,
    }).from(posts)
      .innerJoin(users, eq(users.clerkId, posts.userId))
      .where(and(
        eq(posts.quotedPostId, id),
        eq(posts.repostKind, "quote"),
        publicPostCondition(),
        notBlockedWith(viewerId, posts.userId),
      ))
      .orderBy(desc(posts.createdAt), posts.id)
      .limit(limit)
      .offset(offset);
    setPaginationHeaders(res, page.data, rows.length);
    return res.json(rows.map((row) => ({
      id: row.id,
      userId: row.userId,
      caption: row.caption ?? "",
      thumbnailUrl: postCardImage(row),
      mediaType: row.mediaType,
      createdAt: row.createdAt,
      author: {
        displayName: row.displayName ?? null,
        brandName: row.accountType === "seller" ? row.brandName ?? null : null,
        username: row.username ?? null,
      },
    })));
  } catch (err) {
    req.log.error({ err, postId: id }, "Failed to fetch quotes");
    return res.status(500).json({ error: "Failed to fetch quotes" });
  }
});

// ─── POST /api/posts/:id/interact ────────────────────────────────────────────
router.post("/:id/interact", requireAuth, rateLimit("post-interact"), validateBody(interactBody), async (req, res) => {
  const clerkId = (req as any).clerkUserId as string;
  const { id } = req.params;
  if (typeof id !== "string" || !UUID_RE.test(id)) {
    return res.status(404).json({ error: "Post not found" });
  }
  const { type, value } = req.body as {
    type: "like" | "repost" | "view" | "watch_time" | "shop_click" | "share" | "not_interested";
    value?: string;
  };

  // "share" is a new interaction type added for Discover's seller-ranking
  // job (see jobs/computeSellerRanking.ts): it records a buyer sharing a
  // post out of the app (share sheet, copy link, etc.), which previously had
  // no tracking at all. Non-idempotent, like view/watch_time/shop_click —
  // one row is recorded per share tap.
  // "not_interested" records the feed's "Not interested" action so ranking
  // can downweight similar posts for this buyer; also non-idempotent.
  const RECORDED_ONLY_TYPES = ["view", "watch_time", "shop_click", "share", "not_interested"];
  if (!["like", "repost", ...RECORDED_ONLY_TYPES].includes(type)) {
    return res.status(400).json({ error: "type must be like, repost, view, watch_time, shop_click, share, or not_interested" });
  }
  // "Not interested" carries an optional reason from the long-press sheet:
  // "video" (just this post) or "creator" (stop recommending this seller).
  if (type === "not_interested" && parseNotInterestedReason(value) === null) {
    return res.status(400).json({ error: "not_interested value must be video or creator" });
  }
  const [visiblePost] = await db.select({ id: posts.id, visibility: posts.visibility, ownerId: posts.userId }).from(posts)
    .where(and(eq(posts.id, id), visiblePostCondition(new Date(), clerkId)))
    .limit(1);
  if (!visiblePost) return res.status(404).json({ error: "Post not found" });
  // Blocked in either direction: behave exactly like a missing post (same as comments).
  if (visiblePost.ownerId && visiblePost.ownerId !== clerkId && await isBlockedEitherWay(clerkId, visiblePost.ownerId)) {
    return res.status(404).json({ error: "Post not found" });
  }
  // Owners always see their own count; everyone else gets none when the owner hides like counts.
  const countFor = (n: number): number | undefined =>
    visiblePost.visibility?.showLikeCount === false && visiblePost.ownerId !== clerkId ? undefined : n;
  if (type === "repost" && visiblePost.visibility?.allowReposts === false) {
    return res.status(403).json({ error: "Reposts are disabled for this post" });
  }
  // The owner's account-wide "Allow reposts" setting (lib/interactionSettings.ts).
  // Undoing an existing repost stays possible.
  if (
    type === "repost" && value !== "remove" && visiblePost.ownerId && visiblePost.ownerId !== clerkId
    && !(await repostsAllowedBy(visiblePost.ownerId))
  ) {
    return res.status(403).json({ error: "This account doesn't allow reposts.", code: "REPOSTS_DISABLED" });
  }
  // Brands repost a buyer's post only after the buyer approves (F6 fits).
  if (type === "repost" && value !== "remove" && await brandRepostBlocked(clerkId, visiblePost.ownerId, id)) {
    return res.status(403).json(REPOST_PERMISSION_REQUIRED);
  }

  if (RECORDED_ONLY_TYPES.includes(type)) {
    await db.insert(interactions).values({ userId: clerkId, postId: id, type, value: value ?? null });
    if (type === "share") void notifyPostShare({ postId: id, sharerId: clerkId });
    if (type === "not_interested") {
      // Persist the hide so For You never serves this post again; the taste
      // penalty applies only for a newly hidden post (retries don't stack).
      const hidden = await hidePostFromForYou(clerkId, { id, sellerId: visiblePost.ownerId ?? null })
        .catch(() => false);
      if (hidden) void recordPostSignal(clerkId, id, "not_interested");
    } else {
      void recordPostSignal(clerkId, id, type, value ?? null);
    }
    if (type === "share") {
      const [total] = await db.select({ count: count() }).from(interactions)
        .where(and(eq(interactions.postId, id), eq(interactions.type, "share")));
      return res.json({ action: "recorded", count: total.count });
    }
    return res.json({ action: "recorded" });
  }

  // Likes are idempotent: a retry or concurrent request must not create a
  // second effective like. The partial unique index is the serialization
  // boundary; ON CONFLICT handles the losing concurrent insert. Clients that
  // need to unlike send value="remove"; an omitted value always means "like".
  if (type === "like") {
    const removing = value === "remove";
    if (removing) {
      await db.delete(interactions).where(and(
        eq(interactions.userId, clerkId),
        eq(interactions.postId, id),
        eq(interactions.type, type),
      ));
    } else {
      const inserted = await db
        .insert(interactions)
        .values({ userId: clerkId, postId: id, type, value: null })
        .onConflictDoNothing({
          target: [interactions.userId, interactions.postId],
          where: sql`type = 'like' AND post_id IS NOT NULL`,
        })
        .returning({ id: interactions.id });
      // Only a genuinely new like notifies the owner (single path: notifyPostLike,
      // deduped per liker+post) and feeds the taste profile; retries are silent.
      if (inserted.length > 0) {
        void notifyPostLike({ postId: id, likerId: clerkId });
        void recordPostSignal(clerkId, id, "like");
      }
    }

    const [{ count: newCount }] = await db
      .select({ count: count() })
      .from(interactions)
      .where(and(eq(interactions.postId, id), eq(interactions.type, type)));

    return res.json({ action: removing ? "removed" : "added", count: countFor(newCount) });
  }

  // Reposts are explicit and idempotent. Omitted value means add; callers that
  // need to undo a repost send value="remove". The partial unique index is the
  // serialization boundary for retries and rapid concurrent taps.
  const removing = value === "remove";
  if (removing) {
    await db.delete(interactions).where(and(
      eq(interactions.userId, clerkId),
      eq(interactions.postId, id),
      eq(interactions.type, type),
    ));
  } else {
    const inserted = await db
      .insert(interactions)
      .values({ userId: clerkId, postId: id, type, value: null })
      .onConflictDoNothing({
        target: [interactions.userId, interactions.postId],
        where: sql`type = 'repost' AND post_id IS NOT NULL`,
      })
      .returning({ id: interactions.id });
    // Only a genuinely new repost notifies the owner; retries are silent.
    if (inserted.length > 0) {
      void notifyRepost({ postId: id, reposterId: clerkId });
      void recordPostSignal(clerkId, id, "repost");
    }
  }

  const [{ count: newCount }] = await db
    .select({ count: count() })
    .from(interactions)
    .where(and(eq(interactions.postId, id), eq(interactions.type, type)));

  return res.json({ action: removing ? "removed" : "added", count: newCount });
});

export default router;

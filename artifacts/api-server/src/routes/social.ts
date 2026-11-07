import { publicErrorMessage } from "../lib/apiError";
/**
 * Buyer-to-buyer social graph.
 *
 * POST   /api/social/follow              — follow a buyer   { userId }
 * DELETE /api/social/follow/:userId      — unfollow
 * GET    /api/social/following           — users I follow (?sort=default|latest|earliest, ?q=)
 * GET    /api/social/followers           — users who follow me (isFollowingBack flag, ?q=)
 * GET    /api/social/status/:userId      — { isFollowing, isFollowedBy, isMutual }
 * GET    /api/social/profile/:userId     — public buyer profile + follow counts
 * GET    /api/social/search?q=&limit=    — search buyers by name / username
 * GET    /api/social/suggested?limit=    — "Suggested for you" (Activity tab)
 * POST   /api/social/suggested/:userId/dismiss — hide a suggestion
 * GET    /api/social/me/liked-posts?cursor=&limit= — posts I liked, newest like first
 * DELETE /api/social/notes/me            — clear my active note (idempotent)
 * GET    /api/social/follow-back-dismissals         — { userIds } I hid from "Follow back"
 * POST   /api/social/follow-back-dismissals/:userId — hide one follow-back prompt
 */
import { Router } from "express";
import { emitUserBlocked } from "../lib/blockEvents";
import { attachQuoteData } from "../lib/quotedPosts";
import { locationsByPlaceId } from "../lib/places";
import { publicCoverFields } from "../lib/profileCover";
import { withStorefrontBannerAdopted } from "../lib/storefrontBanner";
import { ObjectStorageService } from "../lib/objectStorage";

const bannerStorage = new ObjectStorageService();
import { db, users, follows, storyHighlightItems, closeFriends, stories, storyMentions, storyLikes, storyViews, notes, blocks, followRequests, posts, postUserTags, interactions, notificationsFeed, suggestionDismissals, followBackDismissals, activityMutes, savedItems, feedNotInterested } from "@workspace/db";
import { eq, and, or, ilike, ne, inArray, notInArray, sql, gt, lt, desc, asc, count, isNull } from "drizzle-orm";
import { requireAuth } from "../middlewares/requireAuth";
import { getUserAppSettings } from "../lib/userAppSettingsStore";
import { rateLimit } from "../middlewares/rateLimit";
import { publishNotification } from "./notifications-feed";
import { resolveToClerkId } from "./public";
import { evaluateContent, matchesMutedWords } from "../lib/contentModerator";
import { publicPostCondition, publicProfileLikes, visibleCommentCounts, officialPostVisibleTo } from "../lib/postVisibility";
import { teenVisibleTo } from "../lib/teenPrivacy";
import {
  authorInGoodStanding,
  blockRelation,
  mutedPhrasesFor,
  mutedUserIds,
  notBlockedWith,
  notMutedBy,
  profilesById,
  publishingRestriction,
  optionalViewerId,
} from "../lib/safety";
import {
  ownerAllows, ownersAllowing, privacySettingsOf, resolveAccountPrivacy, stricterReplyPerm, userIsSearchable,
} from "../lib/privacySettings";
import { actorFieldsFromProfile, notifyStoryLike, notifyStoryMention, notifyStoryReshare } from "../lib/activityEvents";
import { viewerRelations, audienceAllows, viewerMayOpenAudience, followGateAllows, closeFriendOfAuthorIds } from "../lib/storyAccess";
import { normalizeNoteAudience, parseNoteAudience } from '../lib/noteAudience';
import { sanitizeStoryOverlays, withStickerState, StickerValidationError } from "../lib/storyStickers";
import { MEDIA_HELD_MESSAGE, MEDIA_REJECTED_MESSAGE } from "../lib/mediaModeration";
import { isFlagged, recordHeldMedia, recordRejectedUpload, screenMediaRefs } from "../lib/mediaModerationStore";
import { storyListedFor } from "../lib/storyVisibility";
import { authorsHidingStoriesFrom, storyHiddenFrom } from "../lib/interactionSettings";
import { sanitizeStoryMentions, recordStoryMentions, withOriginalInfo } from "../lib/storyMentions";
import { finishListPage, parseListPage, parsePagination, setPaginationHeaders } from "../lib/pagination";
import { containsSearchPattern, normalizeSearchTerm } from "../lib/search";
import { viewerPostStates } from "../lib/viewerPostState";
import { followingSortDirection } from "../lib/followingSort";
import { promotePendingRequestsOnFollow } from "../lib/conversationRouting";
import { viewerCanSeeContent } from "../lib/privateAccount";
import { afterBlockChange, afterFollowChange } from "../lib/relationshipCaches";
import { cappedUnknown, jsonList, jsonValue, looseBody, optBoolish, validateBody } from "../middlewares/bodySchemas";
import { pinnedAtIso, pinnedAtSql, pinnedFirst as pinnedFirstOrder } from "../lib/postPins";
import { publicPronouns, publicStyleBadge } from "../lib/profileExtras";
import { postDimsPayload } from "../lib/mediaDimensions";
import { postDimsColumns } from "../lib/postDimsColumns";
import { isUuid } from "../lib/uuid";

// Typo-tolerance threshold for pg_trgm similarity() — mirrors public.ts's
// search endpoint so people search behaves consistently with product/brand
// search (near-miss spellings still match, exact substrings still win).
const PEOPLE_SIMILARITY_THRESHOLD = 0.25;

/** SQL predicate: substring match OR trigram-similarity match (typo tolerance). */
function fuzzyMatch(column: any, term: string, pattern: string) {
  return sql`(${ilike(column, pattern)} OR similarity(${column}, ${term}) > ${PEOPLE_SIMILARITY_THRESHOLD})`;
}

/** Best-of(substring exactness, trigram similarity) — used to rank people-search relevance. */
function relevanceScore(column: any, term: string) {
  return sql<number>`GREATEST(similarity(${column}, ${term}), CASE WHEN ${column} ILIKE ${"%" + term + "%"} THEN 0.999 ELSE 0 END)`;
}

const router = Router();

// ── Request body schemas ─────────────────────────────────────────────────────
// Shape + size guards; handlers keep their own required-field / enum checks.
const userIdBody = looseBody({ userId: cappedUnknown(200) });
const seeLessBody = looseBody({ type: cappedUnknown(100), actorId: cappedUnknown(200) });
const createStoryBody = looseBody({
  media:           jsonList(100, 2_000_000),
  originalStoryId: cappedUnknown(200),
  repliesDisabled: optBoolish,
  privacy:         jsonValue(2_000),
});
const storyLikeBody = looseBody({ liked: optBoolish });
const createNoteBody = looseBody({ text: cappedUnknown(2_000) });
// Public profile headers contain no account data. All relationship mutations,
// private posts, stories, notes and lists retain the existing auth middleware.
router.use((req, res, next) => {
  if (req.method === "GET" && /^\/profile\/[^/]+\/?$/.test(req.path)) {
    (req as any).clerkUserId = optionalViewerId(req) ?? "";
    next();
    return;
  }
  requireAuth(req, res, next);
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

const AVATAR_COLORS = [
  "#8B5CF6","#EC4899","#3B82F6","#10B981","#F59E0B",
  "#EF4444","#6366F1","#14B8A6","#F97316","#64748B",
];
function avatarColor(userId: string): string {
  let h = 0;
  for (let i = 0; i < userId.length; i++) h = (h * 31 + userId.charCodeAt(i)) | 0;
  return AVATAR_COLORS[Math.abs(h) % AVATAR_COLORS.length];
}
function initials(name: string): string {
  const p = name.trim().split(/\s+/);
  return p.length >= 2
    ? `${p[0][0]}${p[p.length - 1][0]}`.toUpperCase()
    : name.slice(0, 2).toUpperCase();
}

type UserRow = typeof users.$inferSelect;
export function formatUser(u: UserRow) {
  const nm = u.displayName || u.brandName || (u.username ? `@${u.username}` : "Unknown");
  return {
    userId:      u.clerkId,
    name:        nm,
    username:    u.username ?? null,
    displayName: u.displayName ?? null,
    bio:         u.bio ?? null,
    // Uploaded profile photos win over the Clerk avatar; private /objects/
    // storage paths are never exposed.
    avatarUrl:   (typeof u.profileImageUrl === "string" && u.profileImageUrl.startsWith("http")
      ? u.profileImageUrl
      : (u as any).avatarUrl) ?? null,
    accountType: u.accountType,
    initials:    initials(nm),
    color:       avatarColor(u.clerkId),
    handle:      u.username ? `@${u.username}` : `@${nm.toLowerCase().replace(/\s+/g, "")}`,
    // Profile cover video (null while unset or moderated away).
    ...publicCoverFields(u),
  };
}

/**
 * Buyer/seller role tag shown next to a name in account search results.
 * Sellers show their storefront name when they've set one, so a shopper can
 * tell "Vault Studio" apart from a same-named personal account at a glance.
 */
export function roleTagFor(u: UserRow): string {
  if (u.accountType === "buyer") return "Buyer";
  const store = u.brandName?.trim();
  return store ? store : "Seller";
}

function countOne(arr: { n: number }[] | undefined) {
  return arr?.[0]?.n ?? 0;
}

async function followingCount(userId: string): Promise<number> {
  const [row] = await db.select({ n: sql<number>`cast(count(*) as int)` })
    .from(follows).where(eq(follows.followerId, userId));
  return row?.n ?? 0;
}

async function followerCount(userId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`cast(count(*) as int)` })
    .from(follows)
    .where(eq(follows.followingId, userId));
  return row?.n ?? 0;
}

async function followerCountIn(tx: any, userId: string): Promise<number> {
  const [row] = await tx.select({ n: sql<number>`cast(count(*) as int)` })
    .from(follows).where(eq(follows.followingId, userId));
  return row?.n ?? 0;
}

function relationshipLockKey(firstUserId: string, secondUserId: string): string {
  return JSON.stringify([firstUserId, secondUserId].sort());
}

async function buildBuyerPosts(
  viewerId: string,
  authorIds: string[],
  limit: number,
  offset: number,
  postId?: string,
  /** Profile grid only: pinned posts first (most recently pinned first). */
  pinnedFirstOrOptions: boolean | { excludeNotInterested?: boolean } = false,
  opts: { excludeNotInterested?: boolean } = typeof pinnedFirstOrOptions === "object" ? pinnedFirstOrOptions : {},
) {
  const pinnedFirst = typeof pinnedFirstOrOptions === "boolean" ? pinnedFirstOrOptions : false;
  if (authorIds.length === 0) return [];
  const pageRows = await db.select({
    id: posts.id,
    userId: posts.userId,
    mediaUrl: posts.mediaUrl,
    mediaUrls: posts.mediaUrls,
    thumbnailUrl: posts.thumbnailUrl,
    slides: posts.slides,
    ...postDimsColumns,
    aspectRatio: posts.aspectRatio,
    mediaType: posts.mediaType,
    caption: posts.caption,
    placeId: posts.placeId,
    styleTags: posts.styleTags,
    postStatus: posts.postStatus,
    createdAt: posts.createdAt,
    pinnedAt: pinnedAtSql(posts.id),
    name: users.name,
    displayName: users.displayName,
    username: users.username,
  }).from(posts)
    .innerJoin(users, and(
      eq(users.clerkId, posts.userId),
      eq(users.accountType, "buyer"),
      inArray(posts.userId, authorIds),
    ))
    .where(and(
      sql`${posts.postStatus} NOT IN ('deleted', 'archived')`,
      // A draft is never visible to anyone except its own author viewing
      // their own profile (item 117: buyer drafts resume) — this never
      // leaks another author's draft even when authorIds has several people.
      sql`(${posts.postStatus} != 'draft' OR ${posts.userId} = ${viewerId})`,
      eq(posts.moderationStatus, "visible"),
      authorInGoodStanding(posts.userId),
      notBlockedWith(viewerId, posts.userId),
      ...(postId ? [eq(posts.id, postId)] : []),
      // Feeds honour the viewer's "Not interested" hides (undoable via
      // DELETE /api/feed/not-interested/:postId); profiles still show them.
      ...(opts.excludeNotInterested
        ? [sql`NOT EXISTS (SELECT 1 FROM ${feedNotInterested} WHERE ${feedNotInterested.userId} = ${viewerId} AND ${feedNotInterested.postId} = ${posts.id})`]
        : []),
    ))
    // Pinned posts first, newest pin first (Pin to your profile; lib/postPins.ts).
    .orderBy(...(pinnedFirst ? [pinnedFirstOrder(posts.id), desc(posts.createdAt)] : [desc(posts.createdAt)]))
    .limit(limit)
    .offset(offset);

  const muted = await mutedPhrasesFor(viewerId);
  const rows = muted.length === 0
    ? pageRows
    : pageRows.filter((row) => row.userId === viewerId || !matchesMutedWords(row.caption, muted));
  if (rows.length === 0) return [];
  const postIds = rows.map((row) => row.id);
  const [likeRows, repostRows, commentRows, myRows, savedRows] = await Promise.all([
    db.select({ postId: interactions.postId, n: count() }).from(interactions)
      .where(and(inArray(interactions.postId, postIds), eq(interactions.type, "like")))
      .groupBy(interactions.postId),
    db.select({ postId: interactions.postId, n: count() }).from(interactions)
      .where(and(inArray(interactions.postId, postIds), eq(interactions.type, "repost")))
      .groupBy(interactions.postId),
    visibleCommentCounts(postIds, viewerId),
    db.select({ postId: interactions.postId, type: interactions.type }).from(interactions)
      .where(and(
        inArray(interactions.postId, postIds),
        eq(interactions.userId, viewerId),
        inArray(interactions.type, ["like", "repost"]),
      )),
    db.select({ targetId: savedItems.targetId }).from(savedItems)
      .where(and(eq(savedItems.userId, viewerId), inArray(savedItems.targetId, postIds))),
  ]);
  const saved = new Set(savedRows.map((row) => row.targetId));
  const counts = (rows: Array<{ postId: string | null; n: number }>) =>
    new Map(rows.filter((row) => row.postId).map((row) => [row.postId as string, Number(row.n)]));
  const likes = counts(likeRows);
  const reposts = counts(repostRows);
  const comments = commentRows;
  const locations = await locationsByPlaceId(rows.map((row) => row.placeId));
  const stateFor = await viewerPostStates(viewerId, postIds);
  const mine = new Map<string, Set<string>>();
  for (const row of myRows) {
    if (!row.postId) continue;
    if (!mine.has(row.postId)) mine.set(row.postId, new Set());
    mine.get(row.postId)!.add(row.type);
  }

  const mapped = rows.map((row) => {
    const name = row.displayName || (row.username ? `@${row.username}` : "Buyer");
    return {
      id: row.id,
      authorId: row.userId,
      authorName: name,
      authorHandle: row.username ? `@${row.username}` : `@${name.toLowerCase().replace(/\s+/g, "")}`,
      authorInitials: initials(name),
      authorColor: avatarColor(row.userId),
      authorAccountType: "buyer",
      feedEligibility: "profile_only",
      profileVisibility: "friends_only",
      type: row.mediaType,
      mediaUrl: row.mediaUrl,
      mediaUrls: row.mediaUrls ?? [],
      thumbnailUrl: row.thumbnailUrl ?? null,
      slides: row.slides ?? [],
      ...postDimsPayload(row),
      aspectRatio: row.aspectRatio,
      caption: row.caption ?? "",
      location: row.placeId ? locations.get(row.placeId) ?? null : null,
      hashtags: row.styleTags ?? [],
      mediaColors: [avatarColor(row.userId), "#07070f"],
      likesCount: likes.get(row.id) ?? 0,
      commentsCount: comments.get(row.id) ?? 0,
      repostsCount: reposts.get(row.id) ?? 0,
      likedByMe: mine.get(row.id)?.has("like") ?? false,
      repostedByMe: mine.get(row.id)?.has("repost") ?? false,
      savedByMe: stateFor(row.id).savedByMe,
      isArchived: false,
      isDraft: row.postStatus === "draft",
      pinnedAt: pinnedAtIso(row.pinnedAt),
      createdAt: row.createdAt,
      updatedAt: row.createdAt,
    };
  });
  return attachQuoteData(mapped, viewerId);
}

// ─── POST /api/social/follow ──────────────────────────────────────────────────
router.post("/follow", rateLimit("follow"), validateBody(userIdBody), async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const { userId: requestedUserId } = req.body as { userId?: string };
  if (!requestedUserId || typeof requestedUserId !== "string") {
    res.status(400).json({ error: "userId required" }); return;
  }
  // Same alias rule as GET /status and /profile: a users.id UUID resolves to
  // the canonical Clerk id, so every surface can follow with whichever id it holds.
  const userId = (await resolveToClerkId(requestedUserId)) ?? requestedUserId;
  if (userId === myId) {
    res.status(400).json({ error: "Cannot follow yourself" }); return;
  }
  const [target] = await db.select({ clerkId: users.clerkId, isPrivate: users.isPrivate })
    .from(users).where(eq(users.clerkId, userId)).limit(1);
  if (!target) { res.status(404).json({ error: "User not found" }); return; }

  // Privacy screen: "Who can send friend requests". Already following stays a no-op.
  const [alreadyFollowing] = await db.select({ f: follows.followerId }).from(follows)
    .where(and(eq(follows.followerId, myId), eq(follows.followingId, userId))).limit(1);
  if (!alreadyFollowing && !(await ownerAllows("whoCanSendFriendRequests", userId, myId))) {
    res.status(403).json({
      error: "This person isn't accepting friend requests from you right now.",
      code: "FRIEND_REQUESTS_RESTRICTED",
    });
    return;
  }

  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(
        hashtextextended(${relationshipLockKey(myId, userId)}, 0)
      )
    `);
    const [blockRow] = await tx.select({ blockerId: blocks.blockerId }).from(blocks)
      .where(or(
        and(eq(blocks.blockerId, userId), eq(blocks.blockedId, myId)),
        and(eq(blocks.blockerId, myId), eq(blocks.blockedId, userId)),
      )).limit(1);
    if (blockRow) return { blocked: true as const, requested: false as const, inserted: [], followersCount: 0 };

    // Private account: anyone not already following sends a request instead
    // (deduped by the PK; already-following stays a no-op follow below).
    if (target.isPrivate) {
      const [already] = await tx.select({ f: follows.followerId }).from(follows)
        .where(and(eq(follows.followerId, myId), eq(follows.followingId, userId))).limit(1);
      if (!already) {
        const requestRows = await tx.insert(followRequests)
          .values({ requesterId: myId, targetId: userId })
          .onConflictDoNothing()
          .returning();
        return { blocked: false as const, requested: true as const, inserted: requestRows, followersCount: await followerCountIn(tx, userId) };
      }
    }

    const inserted = await tx.insert(follows)
      .values({ followerId: myId, followingId: userId })
      .onConflictDoNothing()
      .returning();
    const [countRow] = await tx
      .select({ n: sql<number>`cast(count(*) as int)` })
      .from(follows)
      .where(eq(follows.followingId, userId));
    return { blocked: false as const, requested: false as const, inserted, followersCount: countRow?.n ?? 0 };
  });
  if (result.blocked) {
    res.status(403).json({ error: "Unable to follow this user.", code: "BLOCKED" }); return;
  }
  if (result.requested) {
    // Only a genuinely new request notifies the target (retries are deduped).
    if (result.inserted.length > 0) {
      (async () => {
        try {
          const profile = (await profilesById([myId])).get(myId);
          if (profile && !profile.deleted && !profile.suspended) {
            const actor = actorFieldsFromProfile(profile);
            await publishNotification({
              userId, category: "social", type: "follow_request",
              title: `${actor.actorName} requested to follow you`,
              ...actor, targetId: myId, targetType: "user",
            });
          }
        } catch { /* non-critical */ }
      })();
    }
    res.status(202).json({ ok: true, isFollowing: false, status: "requested", followersCount: result.followersCount });
    return;
  }

  // Finish inbox routing before acknowledging the follow, so an immediate
  // refresh cannot show the old pending request. Also retry idempotent routing
  // on an already-existing follow if an earlier non-critical promotion failed.
  await promotePendingRequestsOnFollow(myId, userId).catch(() => { /* non-critical */ });

  // Only notify when this is a genuinely new follow (not a duplicate/retry)
  if (result.inserted.length > 0) {
    (async () => {
      try {
        const profile = (await profilesById([myId])).get(myId);
        if (profile && !profile.deleted && !profile.suspended) {
          const actor = actorFieldsFromProfile(profile);
          // "Follow back" only offered when the relationship was one-way;
          // when userId already followed myId, this follow completes the
          // pair, so it reads as a follow-back rather than a fresh follow.
          const [alreadyFollowing] = await db
            .select({ followerId: follows.followerId })
            .from(follows)
            .where(and(eq(follows.followerId, userId), eq(follows.followingId, myId)))
            .limit(1);
          await publishNotification({
            userId:        userId,
            category:      "social",
            type:          "new_follower",
            title:         alreadyFollowing ? `${actor.actorName} followed you back` : `${actor.actorName} started following you`,
            ...actor,
            targetId:      myId,
            targetType:    "user",
            cta:           alreadyFollowing ? undefined : "Follow back",
          });
        }
      } catch { /* non-critical */ }
    })();
  }

  if (result.inserted.length > 0) await afterFollowChange(myId);
  res.json({ ok: true, isFollowing: true, followersCount: result.followersCount, followingCount: await followingCount(myId) });
});

// ─── DELETE /api/social/follow/:userId ───────────────────────────────────────
router.delete("/follow/:userId", rateLimit("follow"), async (req, res) => {
  const myId   = (req as any).clerkUserId as string;
  const target = (await resolveToClerkId(req.params.userId as string)) ?? (req.params.userId as string);
  const followersCount = await db.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(
        hashtextextended(${relationshipLockKey(myId, target)}, 0)
      )
    `);
    await tx.delete(follows)
      .where(and(eq(follows.followerId, myId), eq(follows.followingId, target)));
    // Also cancels a pending follow request to a private account.
    await tx.delete(followRequests)
      .where(and(eq(followRequests.requesterId, myId), eq(followRequests.targetId, target)));
    await tx.delete(notificationsFeed)
      .where(and(
        eq(notificationsFeed.userId, target),
        eq(notificationsFeed.type, "follow_request"),
        eq(notificationsFeed.actorId, myId),
      ));
    // An unfollow right after a follow (or a follow/unfollow bounce) must not
    // leave a stale "started following you" notification in the target's
    // Activity tab for a relationship that no longer exists.
    await tx.delete(notificationsFeed)
      .where(and(
        eq(notificationsFeed.userId, target),
        eq(notificationsFeed.type, "new_follower"),
        eq(notificationsFeed.actorId, myId),
        // Read rows too: an already-seen "started following you" for a
        // relationship that no longer exists made Activity disagree with
        // the follower count (QA-0037).
      ));
    const [countRow] = await tx
      .select({ n: sql<number>`cast(count(*) as int)` })
      .from(follows)
      .where(eq(follows.followingId, target));
    return countRow?.n ?? 0;
  });
  await afterFollowChange(myId);
  res.json({ ok: true, isFollowing: false, followersCount, followingCount: await followingCount(myId) });
});

// ─── DELETE /api/social/followers/:userId — remove a follower ───────────────
// Instagram's "Remove follower": distinct from unfollow (DELETE /follow/:id,
// which removes *me* following someone) — this removes *them* from following
// *me*. The target is never notified (mirrors Instagram: "We won't tell them
// they were removed from your followers"), so unlike unfollow this never
// touches the target's own notification feed, only the acting user's.
router.delete("/followers/:userId", rateLimit("follow"), async (req, res) => {
  const myId   = (req as any).clerkUserId as string;
  const target = req.params.userId as string;
  if (target === myId) { res.status(400).json({ error: "Cannot remove yourself" }); return; }

  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(
        hashtextextended(${relationshipLockKey(myId, target)}, 0)
      )
    `);
    const deleted = await tx.delete(follows)
      .where(and(eq(follows.followerId, target), eq(follows.followingId, myId)))
      .returning();
    // Clear any "started following you" row in MY OWN feed for this actor —
    // it's no longer true and would let me follow-back a removed follower
    // from a stale row. Never touches the target's feed.
    if (deleted.length > 0) {
      await tx.delete(notificationsFeed)
        .where(and(
          eq(notificationsFeed.userId, myId),
          eq(notificationsFeed.type, "new_follower"),
          eq(notificationsFeed.actorId, target),
        ));
    }
    const [countRow] = await tx
      .select({ n: sql<number>`cast(count(*) as int)` })
      .from(follows)
      .where(eq(follows.followingId, myId));
    return { removed: deleted.length > 0, followersCount: countRow?.n ?? 0 };
  });
  if (result.removed) await afterFollowChange(target);

  res.json({ ok: true, removed: result.removed, followersCount: result.followersCount });
});

// ─── POST /api/social/followers/:userId/dismiss ─────────────────────────────
// "Dismiss" on a follower in Connections > Incoming: hides the follow-back
// prompt for that follower on every device. Unlike DELETE /followers/:userId
// the follow is kept — it only stamps follows.follow_back_dismissed_at, which
// GET /followers reports back (as followBackDismissed) on the viewer's own list.
router.post("/followers/:userId/dismiss", rateLimit("follow"), async (req, res) => {
  const myId   = (req as any).clerkUserId as string;
  const target = req.params.userId as string;
  if (target === myId) { res.status(400).json({ error: "Cannot dismiss yourself" }); return; }
  const updated = await db.update(follows)
    .set({ followBackDismissedAt: new Date() })
    .where(and(eq(follows.followerId, target), eq(follows.followingId, myId)))
    .returning({ followerId: follows.followerId });
  if (!updated.length) { res.status(404).json({ error: "Not following you", code: "NOT_FOUND" }); return; }
  res.json({ ok: true, dismissed: true });
});

// ─── POST /api/social/see-less — mute a notification type or actor ─────────
// Instagram's "See less" from the Activity "..." menu. Persists a per-user
// preference (activity_mutes) that both future publishNotification() calls
// and the feed's own read query respect, so it survives refresh and other
// devices — not just client-side row hiding. Body: exactly one of
// { type: string } (mute a whole notification type, e.g. "new_follower") or
// { actorId: string } (mute everything from one person).
router.post("/see-less", validateBody(seeLessBody), async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const { type, actorId } = req.body as { type?: string; actorId?: string };
  if ((!type && !actorId) || (type && actorId)) {
    res.status(400).json({ error: "Provide exactly one of type or actorId" }); return;
  }
  const muteKey = type ? `type:${type}` : `actor:${actorId}`;

  await db.insert(activityMutes).values({ userId: myId, muteKey }).onConflictDoNothing();

  // Also hide whatever already-published rows this matches so it takes
  // effect immediately, not just on the next event.
  const rowFilter = type
    ? and(eq(notificationsFeed.userId, myId), eq(notificationsFeed.type, type))
    : and(eq(notificationsFeed.userId, myId), eq(notificationsFeed.actorId, actorId as string));
  await db.update(notificationsFeed).set({ isMuted: true }).where(rowFilter);

  res.json({ ok: true, muteKey });
});

// ─── GET /api/social/status/:userId ──────────────────────────────────────────
// Accepts users.clerkId or users.id (UUID) — resolves to canonical clerkId.
// ─── GET /api/social/status?ids=a,b,c ────────────────────────────────────────
// Batch follow state for a page of accounts (feed rail, suggestion lists):
// one query instead of one GET /status/:id per row, so a Follow badge never
// shows "not following" while dozens of per-row requests are in flight.
// Ids may be Clerk ids or users.id aliases; the map is keyed by the id as sent.
router.get("/status", async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const raw = typeof req.query.ids === "string" ? req.query.ids : "";
  const ids = [...new Set(raw.split(",").map((id) => id.trim()).filter(Boolean))].slice(0, 100);
  if (ids.length === 0) { res.json({}); return; }
  const canonical = new Map<string, string>();
  await Promise.all(ids.map(async (id) => canonical.set(id, (await resolveToClerkId(id)) ?? id)));
  const others = [...new Set(canonical.values())];
  const rows = await db.select({ followerId: follows.followerId, followingId: follows.followingId })
    .from(follows)
    .where(or(
      and(eq(follows.followerId, myId), inArray(follows.followingId, others)),
      and(inArray(follows.followerId, others), eq(follows.followingId, myId)),
    ));
  const iFollow = new Set(rows.filter((r) => r.followerId === myId).map((r) => r.followingId));
  const followsMe = new Set(rows.filter((r) => r.followingId === myId).map((r) => r.followerId));
  const out: Record<string, { isFollowing: boolean; isFollowedBy: boolean; isMutual: boolean }> = {};
  for (const [id, other] of canonical) {
    const isFollowing = iFollow.has(other);
    const isFollowedBy = followsMe.has(other);
    out[id] = { isFollowing, isFollowedBy, isMutual: isFollowing && isFollowedBy };
  }
  res.json(out);
});

router.get("/status/:userId", async (req, res) => {
  const myId  = (req as any).clerkUserId as string;
  const rawId = req.params.userId;

  // Resolve UUID alias → canonical clerkId.
  const canonicalClerkId = await resolveToClerkId(rawId);
  if (!canonicalClerkId) {
    res.json({ isFollowing: false, isFollowedBy: false, isMutual: false, followersCount: 0 });
    return;
  }
  const other = canonicalClerkId;

  const [iFollowRow] = await db
    .select({ n: sql<number>`cast(count(*) as int)` })
    .from(follows)
    .where(and(eq(follows.followerId, myId), eq(follows.followingId, other)));
  const [theyFollowRow] = await db
    .select({ n: sql<number>`cast(count(*) as int)` })
    .from(follows)
    .where(and(eq(follows.followerId, other), eq(follows.followingId, myId)));

  const isFollowing  = (iFollowRow?.n   ?? 0) > 0;
  const isFollowedBy = (theyFollowRow?.n ?? 0) > 0;
  const [reqRow] = isFollowing ? [] : await db.select({ r: followRequests.requesterId }).from(followRequests)
    .where(and(eq(followRequests.requesterId, myId), eq(followRequests.targetId, other))).limit(1);
  const [privRow] = await db.select({ p: users.isPrivate }).from(users).where(eq(users.clerkId, other)).limit(1);
  res.json({
    isFollowing,
    isFollowedBy,
    isMutual: isFollowing && isFollowedBy,
    followersCount: await followerCount(other),
    isPrivate: privRow?.p === true,
    status: isFollowing ? "following" : reqRow ? "requested" : "none",
  });
});

// ─── GET /api/social/profile/:userId ─────────────────────────────────────────
// Accepts users.clerkId or users.id (UUID) — resolves to canonical clerkId
// before applying block/privacy/follow checks.
router.get("/profile/:userId", async (req, res) => {
  const myId  = (req as any).clerkUserId as string;
  const rawId = req.params.userId;

  // Resolve UUID alias → canonical clerkId.
  const canonicalClerkId = await resolveToClerkId(rawId);
  if (!canonicalClerkId) { res.status(404).json({ error: "User not found" }); return; }
  const other = canonicalClerkId;

  const [userRow] = await db.select().from(users).where(and(
    eq(users.clerkId, other), officialPostVisibleTo(myId || null, users.clerkId),
  )).limit(1);
  if (!userRow) { res.status(404).json({ error: "User not found" }); return; }
  // One banner: a former storefront banner becomes the profile banner.
  const user = myId ? await withStorefrontBannerAdopted(req, userRow, bannerStorage) : userRow;

  if (user.deletedAt || user.suspendedAt) { res.status(404).json({ error: "User not found" }); return; }

  // If the target has blocked the viewer, the profile is invisible (404).
  // If the viewer blocked them, show only enough to recognise and unblock.
  const relation = !myId || other === myId ? "none" : await blockRelation(myId, other);
  if (relation === "blocked_me" || relation === "mutual") {
    res.status(404).json({ error: "User not found" }); return;
  }
  if (relation === "blocked_by_me") {
    res.json({
      ...formatUser(user),
      bio: null,
      followersCount: 0,
      followingCount: 0,
      likesCount: 0,
      postsCount: 0,
      isFollowing: false,
      isFollowedBy: false,
      isMutual: false,
      iBlockedThem: true,
    });
    return;
  }
  const iBlockedThem = false;

  const [follsRow] = await db
    .select({ n: sql<number>`cast(count(*) as int)` })
    .from(follows).where(eq(follows.followingId, other));
  const [fingRow] = await db
    .select({ n: sql<number>`cast(count(*) as int)` })
    .from(follows).where(eq(follows.followerId, other));
  const [iFollowRow] = await db
    .select({ n: sql<number>`cast(count(*) as int)` })
    .from(follows).where(and(eq(follows.followerId, myId), eq(follows.followingId, other)));
  const [theyFollowRow] = await db
    .select({ n: sql<number>`cast(count(*) as int)` })
    .from(follows).where(and(eq(follows.followerId, other), eq(follows.followingId, myId)));

  const isFollowing  = (iFollowRow?.n   ?? 0) > 0;
  const isFollowedBy = (theyFollowRow?.n ?? 0) > 0;

  const [reqRow] = isFollowing || other === myId ? [] : await db.select({ r: followRequests.requesterId }).from(followRequests)
    .where(and(eq(followRequests.requesterId, myId), eq(followRequests.targetId, other))).limit(1);

  // Every live post the account published (buyer or seller) — a seller's
  // count was always 0 because of a buyer-only join.
  const [postsRow] = await db.select({ n: sql<number>`cast(count(*) as int)` })
    .from(posts)
    .where(and(
      eq(posts.userId, other),
      sql`${posts.postStatus} NOT IN ('deleted', 'archived', 'draft')`,
      ne(posts.moderationStatus, "removed"),
    ));
  const likesCount = await publicProfileLikes(other);

  res.json({
    ...formatUser(user),
    followersCount: follsRow?.n ?? 0,
    followingCount: fingRow?.n  ?? 0,
    likesCount,
    postsCount:     postsRow?.n ?? 0,
    isFollowing,
    isFollowedBy,
    isMutual: isFollowing && isFollowedBy,
    iBlockedThem,
    // Public profile extras (migration 271); the style badge only when enabled.
    pronouns:   publicPronouns(user.pronouns),
    styleBadge: publicStyleBadge(user.styleBadge),
    // Private accounts: header data stays visible; content is follower-only.
    isPrivate: user.isPrivate === true,
    followRequested: !!reqRow,
    contentHidden: user.isPrivate === true && other !== myId && !isFollowing,
    // Bio link (profile endpoint only — formatUser stays unchanged).
    website: user.website ?? null,
    // "Followed by …" line — only when looking at someone else.
    ...(myId && other !== myId ? { mutualFollowers: await mutualFollowersFor(myId, other) } : {}),
  });
});

// ─── GET /api/social/me/liked-posts ──────────────────────────────────────────
// "Posts you've liked": my current likes (unliking deletes the interaction
// row), newest like first, cursor-paginated on (likedAt, likeId). Only posts I
// can still open: the public-post rule (published, not held/removed, author
// not suspended/deleted, private authors only when I follow them), no block
// either way, not hidden with "Not interested", the author's "Who can see your
// posts" setting, and my muted words — same filters as feeds and profiles.
const LIKED_POSTS_DEFAULT_LIMIT = 30;
const LIKED_POSTS_MAX_LIMIT = 50;

export function encodeLikedCursor(likedAt: Date, likeId: string): string {
  return Buffer.from(`${likedAt.toISOString()}|${likeId}`, "utf8").toString("base64url");
}
export function decodeLikedCursor(raw: string): { likedAt: Date; likeId: string } | null {
  let decoded: string;
  try { decoded = Buffer.from(raw, "base64url").toString("utf8"); } catch { return null; }
  const sep = decoded.indexOf("|");
  if (sep <= 0) return null;
  const likedAt = new Date(decoded.slice(0, sep));
  const likeId = decoded.slice(sep + 1);
  if (Number.isNaN(likedAt.getTime()) || !/^[0-9a-f-]{36}$/i.test(likeId)) return null;
  return { likedAt, likeId };
}

type LikedPostRow = {
  mediaType: string; mediaUrl: string; mediaUrls: string[] | null; thumbnailUrl: string | null;
  slides: Array<{ kind: "photo" | "video"; url: string; thumbnailUrl: string }> | null;
};
export function likedPostMedia(row: LikedPostRow) {
  const slides = Array.isArray(row.slides) ? row.slides.filter((s) => typeof s?.url === "string" && s.url) : [];
  const listed = Array.isArray(row.mediaUrls) ? row.mediaUrls.filter((u) => typeof u === "string" && u) : [];
  const mediaUris = listed.length > 0 ? listed : slides.length > 0 ? slides.map((s) => s.url) : row.mediaUrl ? [row.mediaUrl] : [];
  const mediaType: "image" | "video" = row.mediaType === "video" ? "video" : "image";
  const thumbnailUri = row.thumbnailUrl
    || slides.find((s) => s.thumbnailUrl)?.thumbnailUrl
    || (mediaType === "image" ? mediaUris[0] ?? null : null)
    || null;
  return { thumbnailUri, mediaUris, mediaType };
}

router.get("/me/liked-posts", async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const rawLimit = parseInt(String(req.query.limit ?? LIKED_POSTS_DEFAULT_LIMIT), 10);
  const limit = Math.min(Math.max(Number.isFinite(rawLimit) ? rawLimit : LIKED_POSTS_DEFAULT_LIMIT, 1), LIKED_POSTS_MAX_LIMIT);
  const rawCursor = typeof req.query.cursor === "string" ? req.query.cursor : "";
  const cursor = rawCursor ? decodeLikedCursor(rawCursor) : null;
  if (rawCursor && !cursor) {
    res.status(400).json({ error: "Invalid cursor", code: "VALIDATION_ERROR" }); return;
  }

  const rows = await db.select({
    likeId: interactions.id,
    likedAt: interactions.createdAt,
    id: posts.id,
    userId: posts.userId,
    mediaType: posts.mediaType,
    mediaUrl: posts.mediaUrl,
    mediaUrls: posts.mediaUrls,
    thumbnailUrl: posts.thumbnailUrl,
    slides: posts.slides,
    caption: posts.caption,
    styleTags: posts.styleTags,
  }).from(interactions)
    .innerJoin(posts, eq(posts.id, interactions.postId))
    .where(and(
      eq(interactions.userId, myId),
      eq(interactions.type, "like"),
      publicPostCondition(new Date(), myId),
      notBlockedWith(myId, posts.userId),
      sql`NOT EXISTS (SELECT 1 FROM ${feedNotInterested} WHERE ${feedNotInterested.userId} = ${myId} AND ${feedNotInterested.postId} = ${posts.id})`,
      ...(cursor
        ? [or(
          lt(interactions.createdAt, cursor.likedAt),
          and(eq(interactions.createdAt, cursor.likedAt), lt(interactions.id, cursor.likeId)),
        )]
        : []),
    ))
    .orderBy(desc(interactions.createdAt), desc(interactions.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const last = pageRows[pageRows.length - 1];
  const nextCursor = hasMore && last ? encodeLikedCursor(last.likedAt, last.likeId) : null;

  const authorIds = [...new Set(pageRows.map((row) => row.userId))];
  const [allowed, muted, profiles] = await Promise.all([
    ownersAllowing("whoCanSeePosts", authorIds.filter((id) => id !== myId), myId),
    mutedPhrasesFor(myId),
    profilesById(authorIds),
  ]);
  const visible = pageRows.filter((row) =>
    (row.userId === myId || allowed.has(row.userId))
    && (row.userId === myId || muted.length === 0
      || !matchesMutedWords([row.caption ?? "", ...(row.styleTags ?? [])].join(" "), muted)));

  res.json({
    posts: visible.map((row) => ({
      id: row.id,
      ...likedPostMedia(row),
      caption: row.caption ?? null,
      authorId: row.userId,
      authorName: profiles.get(row.userId)?.name ?? "Brandthread member",
      likedAt: row.likedAt.toISOString(),
    })),
    nextCursor,
  });
});

// ─── GET /api/social/posts/:postId ───────────────────────────────────────────
// A single post by id, in the same normalized BuyerPost shape as
// /profile/:userId/posts — for opening a specific post (e.g. from a saved
// item or collection) without knowing the author in advance. Applies the
// same visibility rule as the list route: viewable if it's the viewer's own
// post, or the author is a mutual friend.
router.get("/posts/:postId", async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const { postId } = req.params;
  // posts.id is a uuid column: a malformed id would 500 in Postgres.
  if (!isUuid(postId)) { res.status(404).json({ error: "Post not found" }); return; }

  const [row] = await db.select({ userId: posts.userId }).from(posts)
    .where(eq(posts.id, postId)).limit(1);
  if (!row) { res.status(404).json({ error: "Post not found" }); return; }
  const authorId = row.userId;

  if (authorId !== myId) {
    if ((await blockRelation(myId, authorId)) !== "none") {
      res.status(404).json({ error: "Post not found" }); return;
    }
    const mutual = await db.execute(sql`
      SELECT 1
      FROM follows mine
      JOIN follows theirs
        ON theirs.follower_id = mine.following_id
       AND theirs.following_id = ${myId}
      WHERE mine.follower_id = ${myId}
        AND mine.following_id = ${authorId}
      LIMIT 1
    `);
    if ((((mutual as any).rows ?? []) as any[]).length === 0) {
      res.status(403).json({ error: "Posts are available to friends only" }); return;
    }
    if (!(await ownerAllows("whoCanSeePosts", authorId, myId))) {
      res.status(403).json({ error: "This person has limited who can see their posts.", code: "POSTS_PRIVATE" }); return;
    }
  }

  const [found] = await buildBuyerPosts(myId, [authorId], 1, 0, postId);
  if (!found) { res.status(404).json({ error: "Post not found" }); return; }
  res.json(found);
});

// Accepts users.clerkId or users.id (UUID) — resolves before block/friend checks.
router.get("/profile/:userId/posts", async (req, res) => {
  const myId  = (req as any).clerkUserId as string;
  const rawId = req.params.userId;
  const limit  = Math.min(Math.max(parseInt(String(req.query.limit  ?? "30"), 10) || 30, 1), 50);
  const offset = Math.max(parseInt(String(req.query.offset ?? "0"),  10) || 0, 0);

  // Resolve UUID alias → canonical clerkId.
  const canonicalClerkId = await resolveToClerkId(rawId);
  if (!canonicalClerkId) { res.status(404).json({ error: "User not found" }); return; }
  const other = canonicalClerkId;

  if (other !== myId && (await blockRelation(myId, other)) !== "none") {
    res.status(404).json({ error: "User not found" }); return;
  }
  if (other !== myId) {
    const mutual = await db.execute(sql`
      SELECT 1
      FROM follows mine
      JOIN follows theirs
        ON theirs.follower_id = mine.following_id
       AND theirs.following_id = ${myId}
      WHERE mine.follower_id = ${myId}
        AND mine.following_id = ${other}
      LIMIT 1
    `);
    if ((((mutual as any).rows ?? []) as any[]).length === 0) {
      res.status(403).json({ error: "Posts are available to friends only" }); return;
    }
    if (!(await ownerAllows("whoCanSeePosts", other, myId))) {
      res.status(403).json({ error: "This person has limited who can see their posts.", code: "POSTS_PRIVATE" }); return;
    }
  }
  res.json(await buildBuyerPosts(myId, [other], limit, offset, undefined, true));
});

// ─── GET /api/social/profile/:userId/tagged ──────────────────────────────────
// The profile "Tagged" tab: public posts (and live story mentions) where someone tagged this account.
// Public for any signed-in viewer (like Instagram) and returns only the
// tagged post's own public card — never anything about the tagged account's
// private data. Block-aware in both directions (the profile and each author).
router.get("/profile/:userId/tagged", async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const page = parsePagination(req.query, { limit: 30 });
  if (!page.success) { res.status(400).json({ error: "Invalid pagination", code: "VALIDATION_ERROR" }); return; }
  const other = await resolveToClerkId(req.params.userId);
  if (!other) { res.status(404).json({ error: "User not found" }); return; }
  if (other !== myId && (await blockRelation(myId, other)) !== "none") {
    res.status(404).json({ error: "User not found" }); return;
  }
  if (other !== myId && !(await viewerCanSeeContent(myId, other))) { res.json([]); return; }
  if (other !== myId && !(await ownerAllows("whoCanSeePosts", other, myId))) { res.json([]); return; }
  const { limit, offset } = page.data;
  const window = limit + offset;
  const rows = await db.select({
    id: posts.id,
    userId: posts.userId,
    mediaUrl: posts.mediaUrl,
    thumbnailUrl: posts.thumbnailUrl,
    ...postDimsColumns,
    mediaType: posts.mediaType,
    caption: posts.caption,
    createdAt: posts.createdAt,
    authorName: users.displayName,
    authorUsername: users.username,
  }).from(postUserTags)
    .innerJoin(posts, eq(posts.id, postUserTags.postId))
    .innerJoin(users, eq(users.clerkId, posts.userId))
    .where(and(
      eq(postUserTags.taggedUserId, other),
      eq(postUserTags.status, "approved"),
      publicPostCondition(new Date(), myId),
      notBlockedWith(myId, posts.userId),
    ))
    .orderBy(desc(postUserTags.createdAt))
    .limit(window);

  // Story mentions (#544): live, non-removed stories that tagged this account.
  // Only stories a stranger could open anyway — not friends-only, author not
  // blocked either way, author still in good standing, and (as for any story)
  // the viewer follows the author unless they are the author or the tagged account.
  const storyRows = await db
    .select({ story: stories })
    .from(storyMentions)
    .innerJoin(stories, eq(stories.id, storyMentions.storyId))
    .where(and(
      eq(storyMentions.mentionedUserId, other),
      eq(storyMentions.status, "approved"), // pending tags stay off the Tagged tab until approved
      gt(stories.expiresAt, new Date()),
      storyListedFor(myId),
      notInArray(stories.privacyVisibility, ["friends", "close_friends"]),
      notBlockedWith(myId, stories.authorId),
      authorInGoodStanding(stories.authorId),
    ))
    .orderBy(desc(stories.createdAt))
    .limit(window);
  const followed = await viewerFollowsSet(myId, [...new Set(storyRows.map((r) => r.story.authorId))]);
  const storyItems = storyRows
    .filter((r) => r.story.authorId === myId || other === myId || followed.has(r.story.authorId))
    .map((r) => {
      const media = Array.isArray(r.story.media) ? (r.story.media as any[]) : [];
      const pick = (m: any) => (typeof m?.imageUri === "string" ? m.imageUri : typeof m?.url === "string" ? m.url : null);
      return {
        id: r.story.id,
        authorId: r.story.authorId,
        authorName: r.story.authorName ?? null,
        authorUsername: (r.story.authorHandle ?? "").replace(/^@/, "") || null,
        mediaUrl: media.map(pick).find((u) => !!u) ?? "",
        thumbnailUrl: media.map(pick).find((u) => !!u) ?? null,
        mediaType: "story",
        caption: null as string | null,
        createdAt: r.story.createdAt,
        source: "story" as const,
      };
    });

  // Each tagging author's own "Who can see your posts" applies too.
  const allowedAuthors = await ownersAllowing("whoCanSeePosts", [...new Set(rows.map((r) => r.userId))], myId);
  const postItems = rows.filter((r) => r.userId === myId || allowedAuthors.has(r.userId)).map((r) => ({
    id: r.id,
    authorId: r.userId,
    authorName: r.authorName ?? null,
    authorUsername: r.authorUsername ?? null,
    mediaUrl: r.mediaUrl,
    thumbnailUrl: r.thumbnailUrl ?? null,
    ...postDimsPayload(r),
    mediaType: r.mediaType,
    caption: r.caption ?? null,
    createdAt: r.createdAt,
    source: "post" as const,
  }));
  const merged = [...postItems, ...storyItems]
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(offset, offset + limit);
  setPaginationHeaders(res, page.data, merged.length);
  res.json(merged);
});

// ─── GET /api/social/profile/:userId/reposts ─────────────────────────────────
// The profile "Reposts" tab: public posts this account reposted, newest
// repost first (quote reposts are excluded — they are the account's own
// posts). Same visibility rules and row shape as the Tagged tab above.
router.get("/profile/:userId/reposts", async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const page = parsePagination(req.query, { limit: 30 });
  if (!page.success) { res.status(400).json({ error: "Invalid pagination", code: "VALIDATION_ERROR" }); return; }
  const other = await resolveToClerkId(req.params.userId);
  if (!other) { res.status(404).json({ error: "User not found" }); return; }
  if (other !== myId && (await blockRelation(myId, other)) !== "none") {
    res.status(404).json({ error: "User not found" }); return;
  }
  if (other !== myId && !(await viewerCanSeeContent(myId, other))) { res.json([]); return; }
  const { limit, offset } = page.data;
  const rows = await db.select({
    id: posts.id,
    userId: posts.userId,
    mediaUrl: posts.mediaUrl,
    thumbnailUrl: posts.thumbnailUrl,
    mediaType: posts.mediaType,
    caption: posts.caption,
    repostedAt: interactions.createdAt,
    authorName: users.displayName,
    authorUsername: users.username,
  }).from(interactions)
    .innerJoin(posts, eq(posts.id, interactions.postId))
    .innerJoin(users, eq(users.clerkId, posts.userId))
    .where(and(
      eq(interactions.userId, other),
      eq(interactions.type, "repost"),
      sql`${interactions.value} IS DISTINCT FROM 'quote'`,
      publicPostCondition(new Date(), myId),
      notBlockedWith(myId, posts.userId),
    ))
    .orderBy(desc(interactions.createdAt))
    .limit(limit)
    .offset(offset);
  const items = rows.map((r) => ({
    id: r.id,
    authorId: r.userId,
    authorName: r.authorName ?? null,
    authorUsername: r.authorUsername ?? null,
    mediaUrl: r.mediaUrl,
    thumbnailUrl: r.thumbnailUrl ?? null,
    mediaType: r.mediaType,
    caption: r.caption ?? null,
    createdAt: r.repostedAt,
    source: "post" as const,
  }));
  setPaginationHeaders(res, page.data, items.length);
  res.json(items);
});

router.get("/friends/activity", async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? "30"), 10) || 30, 1), 50);
  const offset = Math.max(parseInt(String(req.query.offset ?? "0"), 10) || 0, 0);
  const mutualRows = await db.execute(sql`
    SELECT f1.following_id
    FROM follows f1
    JOIN follows f2
      ON f2.follower_id = f1.following_id
     AND f2.following_id = ${myId}
    JOIN users u ON u.clerk_id = f1.following_id AND u.account_type = 'buyer'
    WHERE f1.follower_id = ${myId}
  `);
  const friendIds = (((mutualRows as any).rows ?? []) as any[])
    .map((row: any) => String(row.following_id));
  // People I muted drop out of my friends feed (one-way), as do friends whose
  // "Who can see your posts" leaves me out.
  const [muted, allowed] = await Promise.all([
    mutedUserIds(myId, "posts"),
    ownersAllowing("whoCanSeePosts", friendIds, myId),
  ]);
  const authorIds = friendIds.filter((id) => !muted.has(id) && allowed.has(id));
  res.json(await buildBuyerPosts(myId, authorIds, limit, offset, undefined, { excludeNotInterested: true }));
});

/**
 * Whose follower/following list is being read: the viewer by default, or the
 * profile named by `?userId=` (Clerk ID or users.id alias). Another person's
 * list is hidden (404) when either side has blocked the other. Returns null
 * after sending the error response.
 */
async function resolveListOwner(req: any, res: any, myId: string): Promise<string | null> {
  const raw = typeof req.query.userId === "string" ? req.query.userId.trim() : "";
  if (!raw || raw === myId) return myId;
  const owner = await resolveToClerkId(raw);
  if (!owner) { res.status(404).json({ error: "User not found" }); return null; }
  if (owner !== myId && (await blockRelation(myId, owner)) !== "none") {
    res.status(404).json({ error: "User not found" }); return null;
  }
  // Private account: follower/following lists are for approved followers only.
  if (owner !== myId && !(await viewerCanSeeContent(myId, owner))) { res.json([]); return null; }
  // Privacy screen: "Who can see your friends list".
  if (owner !== myId && !(await ownerAllows("whoCanSeeFriendsList", owner, myId))) {
    res.status(403).json({ error: "This person keeps their friends list private.", code: "FRIENDS_LIST_PRIVATE" });
    return null;
  }
  return owner;
}

/** Which of `ids` the viewer follows — drives the list's Follow / Following state. */
async function viewerFollowsSet(myId: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await db
    .select({ followingId: follows.followingId })
    .from(follows)
    .where(and(eq(follows.followerId, myId), inArray(follows.followingId, ids)));
  return new Set(rows.map(r => r.followingId));
}

/** Which of `ids` follow `userId` — used for the "Follows you" mutual tag. */
async function followersOfSet(userId: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await db
    .select({ followerId: follows.followerId })
    .from(follows)
    .where(and(eq(follows.followingId, userId), inArray(follows.followerId, ids)));
  return new Set(rows.map(r => r.followerId));
}

/**
 * Optional `?q=` filter for the follower/following lists (Instagram's search
 * field at the top of both tabs): case-insensitive, escaped substring match on
 * the listed person's public username / display name, applied in SQL so it
 * composes with pagination. Private account names must not identify matches.
 */
function listSearchCondition(q: unknown, userIdColumn: any) {
  const term = normalizeSearchTerm(q);
  if (!term) return undefined;
  const pattern = containsSearchPattern(term);
  return sql`EXISTS (
    SELECT 1 FROM users lu
    WHERE lu.clerk_id = ${userIdColumn}
      AND (lu.username ILIKE ${pattern} OR lu.display_name ILIKE ${pattern})
  )`;
}

/**
 * "Followed by maya, leo and 3 others" (Instagram profile header): people the
 * viewer follows who also follow `targetId`, excluding anyone with a block
 * either way with the viewer or the target and accounts not in good standing.
 * Up to 3 users, most recent follow of the target first, plus the total count.
 */
export async function mutualFollowersFor(viewerId: string, targetId: string) {
  const base = sql`
    FROM follows mine
    JOIN follows theirs
      ON theirs.follower_id = mine.following_id
     AND theirs.following_id = ${targetId}
    JOIN users mu ON mu.clerk_id = mine.following_id
    WHERE mine.follower_id = ${viewerId}
      AND mine.following_id <> ${targetId}
      AND mine.following_id <> ${viewerId}
      AND mu.suspended_at IS NULL AND mu.deleted_at IS NULL AND mu.deletion_requested_at IS NULL
      AND ${notBlockedWith(viewerId, sql`mine.following_id`)}
      AND ${notBlockedWith(targetId, sql`mine.following_id`)}`;
  const [countResult, userResult] = await Promise.all([
    db.execute(sql`SELECT cast(count(*) as int) AS n ${base}`),
    db.execute(sql`SELECT mu.clerk_id AS clerk_id ${base} ORDER BY theirs.created_at DESC LIMIT 3`),
  ]);
  const n = Number(((countResult as any).rows ?? [])[0]?.n ?? 0);
  const ids = (((userResult as any).rows ?? []) as any[]).map((row) => String(row.clerk_id));
  const userRows = ids.length ? await db.select().from(users).where(inArray(users.clerkId, ids)) : [];
  const byId = new Map(userRows.map((u) => [u.clerkId, formatUser(u)]));
  return {
    users: ids.filter((id) => byId.has(id)).map((id) => {
      const u = byId.get(id)!;
      return { userId: u.userId, username: u.username, displayName: u.displayName ?? u.name, avatarUrl: u.avatarUrl };
    }),
    count: n,
  };
}

// ─── GET /api/social/following ────────────────────────────────────────────────
// Query params: ?userId=&limit=&offset= (default 100, capped at MAX_PAGE_LIMIT).
// Without userId the list is the viewer's own.
// ?sort= "default" (recently-followed first, same as before) | "latest"
// (alias of default) | "earliest" (oldest follow first) — the Following
// list's "Sort by" bottom sheet (Mobbin: Instagram's own Following list).
router.get("/following", async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const page = parsePagination(req.query, { limit: 100 });
  if (!page.success) { res.status(400).json({ error: "Invalid pagination", code: "VALIDATION_ERROR" }); return; }
  const ownerId = await resolveListOwner(req, res, myId);
  if (!ownerId) return;
  const { limit, offset } = page.data;
  const direction = followingSortDirection(req.query.sort);
  const orderClause = direction === "asc" ? asc(follows.createdAt) : desc(follows.createdAt);
  const rows = await db
    .select({ followingId: follows.followingId, createdAt: follows.createdAt })
    // On someone else's list, people with a block either way against the viewer are left out.
    .from(follows).where(and(eq(follows.followerId, ownerId), notBlockedWith(myId, follows.followingId), listSearchCondition(req.query.q, follows.followingId)))
    .orderBy(orderClause)
    .limit(limit).offset(offset);
  setPaginationHeaders(res, page.data, rows.length);
  if (!rows.length) { res.json([]); return; }

  const ids      = rows.map(r => r.followingId);
  const userRows = await db.select().from(users).where(inArray(users.clerkId, ids));
  const byId     = Object.fromEntries(userRows.map(u => [u.clerkId, u]));
  const iFollow  = ownerId === myId ? new Set(ids) : await viewerFollowsSet(myId, ids);
  // "Follows you" tag: whether each listed person follows the viewer — on
  // the viewer's own list and on anyone else's (Instagram shows it on both).
  const followsMeSet = await followersOfSet(myId, ids);

  res.json(rows.map(r => ({
    ...(byId[r.followingId] ? formatUser(byId[r.followingId]) : {
      userId: r.followingId, name: "Unknown", username: null, displayName: null,
      bio: null, avatarUrl: null, accountType: "buyer",
      initials: "?", color: avatarColor(r.followingId), handle: "@unknown",
    }),
    followedAt: r.createdAt,
    isFollowing: iFollow.has(r.followingId),
    followsMe: followsMeSet.has(r.followingId),
  })));
});

// ─── GET /api/social/followers ────────────────────────────────────────────────
// Query params: ?userId=&limit=&offset= (default 100, capped at MAX_PAGE_LIMIT).
// Without userId the list is the viewer's own.
router.get("/followers", async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const page = parsePagination(req.query, { limit: 100 });
  if (!page.success) { res.status(400).json({ error: "Invalid pagination", code: "VALIDATION_ERROR" }); return; }
  const ownerId = await resolveListOwner(req, res, myId);
  if (!ownerId) return;
  const { limit, offset } = page.data;
  const rows = await db
    .select({ followerId: follows.followerId, createdAt: follows.createdAt, followBackDismissedAt: follows.followBackDismissedAt })
    .from(follows).where(and(eq(follows.followingId, ownerId), notBlockedWith(myId, follows.followerId), listSearchCondition(req.query.q, follows.followerId)))
    .orderBy(desc(follows.createdAt))
    .limit(limit).offset(offset);
  setPaginationHeaders(res, page.data, rows.length);
  if (!rows.length) { res.json([]); return; }

  const ids      = rows.map(r => r.followerId);
  const userRows = await db.select().from(users).where(inArray(users.clerkId, ids));
  const byId     = Object.fromEntries(userRows.map(u => [u.clerkId, u]));

  // Who the viewer already follows (on their own list: who they follow back)
  const iFollowBack = await viewerFollowsSet(myId, ids);
  const followsMeSet = await followersOfSet(myId, ids);

  res.json(rows.map(r => ({
    ...(byId[r.followerId] ? formatUser(byId[r.followerId]) : {
      userId: r.followerId, name: "Unknown", username: null, displayName: null,
      bio: null, avatarUrl: null, accountType: "buyer",
      initials: "?", color: avatarColor(r.followerId), handle: "@unknown",
    }),
    followedAt:       r.createdAt,
    isFollowingBack:  iFollowBack.has(r.followerId),
    isFollowing:      iFollowBack.has(r.followerId),
    followsMe:        followsMeSet.has(r.followerId),
    // Only meaningful (and only exposed) on the viewer's own list.
    ...(ownerId === myId ? { followBackDismissed: r.followBackDismissedAt != null } : {}),
  })));
});

// ─── GET /api/social/search?q=&limit= ────────────────────────────────────────
// Matches both buyer and seller (and "both") real user profiles — this is a
// people search, not a brand/storefront directory — ranked exact match, then
// prefix match, then contains/fuzzy match; verified accounts and accounts
// with more followers are tie-broken ahead within each tier.
router.get("/search", async (req, res) => {
  const myId  = (req as any).clerkUserId as string;
  // A repeated ?q= arrives as an array; a negative ?limit= would reach LIMIT.
  const q     = (typeof req.query.q === "string" ? req.query.q : "").trim();
  const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? "20"), 10) || 20, 1), 50);
  if (q.length < 1) { res.json([]); return; }

  const term = normalizeSearchTerm(q);
  if (term.length < 2) { res.json([]); return; }
  const pattern = containsSearchPattern(term);
  const escapedTerm = term.replace(/[\\%_]/g, (character) => `\\${character}`);
  const prefixPattern = `${escapedTerm}%`;
  const nameCol = sql`COALESCE(NULLIF(${users.displayName}, ''), NULLIF(${users.brandName}, ''), '@' || NULLIF(${users.username}, ''), '')`;
  const relevance = relevanceScore(nameCol, term);
  // 0 = exact match, 1 = prefix match, 2 = contains/fuzzy match — on either
  // the display name or the @handle, whichever ranks the row better.
  const matchTier = sql<number>`LEAST(
    CASE WHEN ${nameCol} ILIKE ${escapedTerm} THEN 0
         WHEN ${nameCol} ILIKE ${prefixPattern} THEN 1
         ELSE 2 END,
    CASE WHEN COALESCE(${users.username}, '') ILIKE ${escapedTerm} THEN 0
         WHEN COALESCE(${users.username}, '') ILIKE ${prefixPattern} THEN 1
         ELSE 2 END
  )`;
  // Follower count isn't a column — a correlated subquery is the simplest
  // correct way to fold it into ORDER BY without a full aggregate query.
  const followerCountExpr = sql<number>`(SELECT COUNT(*)::int FROM ${follows} f WHERE f.following_id = ${users.clerkId})`;

  const rows = await db.select().from(users)
    .where(
      and(
        inArray(users.accountType, ["buyer", "seller", "both"]),
        eq(users.isSystemAccount, false),
        ne(users.clerkId, myId),
        isNull(users.suspendedAt),
        isNull(users.deletedAt), isNull(users.deletionRequestedAt),
        notBlockedWith(myId, users.clerkId),
        // Privacy screen: "Appear in search" off hides the account from people search.
        userIsSearchable(), teenVisibleTo(myId),
        // A private account name must not be usable to discover its public profile.
        or(
          fuzzyMatch(users.displayName, term, pattern),
          fuzzyMatch(users.username,    term, pattern),
          fuzzyMatch(users.brandName,   term, pattern),
        )
      )
    )
    .orderBy(asc(matchTier), desc(users.verified), desc(followerCountExpr), desc(relevance), asc(users.clerkId))
    .limit(limit);

  if (!rows.length) { res.json([]); return; }

  const ids = rows.map(u => u.clerkId);
  const followingSet = new Set(
    (await db
      .select({ followingId: follows.followingId })
      .from(follows)
      .where(and(eq(follows.followerId, myId), inArray(follows.followingId, ids)))
    ).map(r => r.followingId)
  );

  res.json(rows.map(u => ({
    ...formatUser(u),
    isFollowing: followingSet.has(u.clerkId),
    verified: u.verified,
    roleTag: roleTagFor(u),
  })));
});

// ─── GET /api/social/suggested?limit= — "Suggested for you" ─────────────────
// Ranked by mutual-follow count (people followed by accounts the viewer
// follows), then filled out with recently-joined buyers. Excludes people the
// viewer already follows, blocks, or has dismissed from this list.
const NEW_ON_BRANDTHREAD_DAYS = 14;

router.get("/suggested", async (req, res) => {
  const myId  = (req as any).clerkUserId as string;
  const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? "20"), 10) || 20, 1), 50);

  const [followingRows, dismissedRows, blockedRows] = await Promise.all([
    db.select({ followingId: follows.followingId }).from(follows).where(eq(follows.followerId, myId)),
    db.select({ suggestedUserId: suggestionDismissals.suggestedUserId }).from(suggestionDismissals)
      .where(eq(suggestionDismissals.userId, myId)),
    db.select({ blockerId: blocks.blockerId, blockedId: blocks.blockedId }).from(blocks)
      .where(or(eq(blocks.blockerId, myId), eq(blocks.blockedId, myId))),
  ]);
  const followingIds = followingRows.map(r => r.followingId);
  const excluded = new Set<string>([
    myId,
    ...followingIds,
    ...dismissedRows.map(r => r.suggestedUserId),
    ...blockedRows.flatMap(b => [b.blockerId === myId ? b.blockedId : b.blockerId]),
  ]);

  // Mutual-follow candidates: people followed by people I follow.
  const mutualRows = followingIds.length === 0 ? [] : await db
    .select({
      candidateId: follows.followingId,
      mutualCount: sql<number>`count(*)::int`,
      sampleMutualName: sql<string | null>`(array_agg(coalesce(nullif(${users.displayName}, ''), '@' || nullif(${users.username}, '')) order by ${follows.createdAt} desc))[1]`,
    })
    .from(follows)
    .innerJoin(users, eq(users.clerkId, follows.followerId))
    .where(and(
      inArray(follows.followerId, followingIds),
      ne(follows.followingId, myId),
      // A self-follow row must never count as a "mutual" — otherwise a
      // candidate can be shown as "Followed by <candidate's own name>".
      ne(follows.followerId, follows.followingId),
      // Suspended / deleted candidates must not take the page's slots.
      sql`EXISTS (SELECT 1 FROM users cu WHERE cu.clerk_id = ${follows.followingId}
        AND cu.suspended_at IS NULL AND cu.deleted_at IS NULL AND cu.deletion_requested_at IS NULL)`,
    ))
    .groupBy(follows.followingId)
    .orderBy(desc(sql`count(*)`))
    .limit(limit * 2);
  const mutualIds = mutualRows
    .map((row) => row.candidateId)
    .filter((id) => !excluded.has(id));

  const fillCount = Math.max(0, limit - mutualIds.length);
  const excludeFromFresh = [...excluded, ...mutualIds];
  const freshRows = fillCount === 0 ? [] : await db.select({ clerkId: users.clerkId, createdAt: users.createdAt }).from(users)
    .where(and(
      eq(users.accountType, "buyer"),
      isNull(users.suspendedAt),
      isNull(users.deletedAt), isNull(users.deletionRequestedAt),
      ne(users.clerkId, myId),
      userIsSearchable(), teenVisibleTo(myId),
      excludeFromFresh.length > 0 ? notInArray(users.clerkId, excludeFromFresh) : undefined,
    ))
    .orderBy(desc(users.createdAt))
    .limit(fillCount);

  const candidateIds = [...mutualIds, ...freshRows.map((r) => r.clerkId)].slice(0, limit);
  if (candidateIds.length === 0) { res.json([]); return; }

  // Mutual-follow candidates come straight from the follow graph, so the
  // account-standing filter the fresh fill applies must be repeated here.
  const userRows = await db.select().from(users).where(and(
    inArray(users.clerkId, candidateIds),
    userIsSearchable(), teenVisibleTo(myId),
    isNull(users.suspendedAt),
    isNull(users.deletedAt), isNull(users.deletionRequestedAt),
  ));
  const byId = new Map(userRows.map((u) => [u.clerkId, u]));
  const mutualById = new Map(mutualRows.map((row) => [row.candidateId, row]));
  const freshById = new Map(freshRows.map((r) => [r.clerkId, r]));
  const cutoff = Date.now() - NEW_ON_BRANDTHREAD_DAYS * 24 * 60 * 60 * 1000;

  res.json(candidateIds.map((id) => {
    const user = byId.get(id);
    // Not searchable = not suggested either (applies to mutual-follow candidates too).
    if (!user || !resolveAccountPrivacy(user.privacySettings).searchable) return null;
    const mutual = mutualById.get(id);
    const mutualCount = mutual ? Number(mutual.mutualCount) : 0;
    const fresh = freshById.get(id);
    let reason: string;
    if (mutualCount > 0 && mutual?.sampleMutualName) {
      reason = mutualCount > 1
        ? `Followed by ${mutual.sampleMutualName} + ${mutualCount - 1} other${mutualCount - 1 === 1 ? "" : "s"}`
        : `Followed by ${mutual.sampleMutualName}`;
    } else if (fresh?.createdAt && fresh.createdAt.getTime() >= cutoff) {
      reason = "New on Brandthread";
    } else {
      reason = "Suggested for you";
    }
    return { ...formatUser(user), reason, mutualCount };
  }).filter(Boolean));
});

router.post("/suggested/:userId/dismiss", async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const target = req.params.userId as string;
  await db.insert(suggestionDismissals)
    .values({ userId: myId, suggestedUserId: target })
    .onConflictDoNothing();
  res.json({ ok: true });
});

// ─── Follow-back dismissals ──────────────────────────────────────────────────
// The X on a "Follow back" prompt hides that follower's prompt for this
// viewer on every device (same shape as suggestion_dismissals above).
const FOLLOW_BACK_DISMISSALS_MAX = 1000;

router.get("/follow-back-dismissals", async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const rows = await db.select({ userId: followBackDismissals.dismissedUserId })
    .from(followBackDismissals)
    .where(eq(followBackDismissals.userId, myId))
    .orderBy(desc(followBackDismissals.createdAt))
    .limit(FOLLOW_BACK_DISMISSALS_MAX);
  res.json({ userIds: rows.map((row) => row.userId) });
});

router.post("/follow-back-dismissals/:userId", async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const raw = String(req.params.userId ?? "").trim();
  if (!raw || raw.length > 200) {
    res.status(400).json({ error: "userId required", code: "VALIDATION_ERROR" }); return;
  }
  // Accept a users.id alias as well as a Clerk ID (same rule as /block).
  const target = (await resolveToClerkId(raw)) ?? raw;
  if (target === myId) {
    res.status(400).json({ error: "Cannot dismiss yourself", code: "VALIDATION_ERROR" }); return;
  }
  await db.insert(followBackDismissals)
    .values({ userId: myId, dismissedUserId: target })
    .onConflictDoNothing();
  res.json({ ok: true });
});

// ═══════════════════════════════════════════════════════════════════════════════
// STORIES
// ═══════════════════════════════════════════════════════════════════════════════

function buildStoryView(row: typeof stories.$inferSelect, likedByMe: boolean) {
  return {
    id:                row.id,
    authorId:          row.authorId,
    authorName:        row.authorName,
    authorHandle:      row.authorHandle  ?? "",
    authorInitials:    row.authorInitials ?? "",
    authorColor:       row.authorColor   ?? "#8B5CF6",
    authorAccountType: row.authorAccountType,
    media:             (row.media as any[]) ?? [],
    repliesDisabled:   row.repliesDisabled,
    privacy: {
      // 'close_friends' is reported as closeFriendsOnly on a public-typed story
      // so clients that only know 'public' | 'friends' keep working.
      visibility:        row.privacyVisibility === "close_friends" ? "public" : row.privacyVisibility,
      replyPermission:   row.privacyReplyPerm,
      hiddenFromUserIds: [],
      closeFriendsOnly:  row.privacyVisibility === "friends" || row.privacyVisibility === "close_friends",
    },
    viewers:    [],          // viewer list omitted for listing; fetch separately if needed
    likesCount: row.likesCount,
    viewsCount: row.viewsCount,
    likedByMe,
    originalStoryId:  row.originalStoryId  ?? null,
    originalAuthorId: row.originalAuthorId ?? null,
    createdAt: new Date(row.createdAt).getTime(),
    expiresAt: new Date(row.expiresAt).getTime(),
  };
}

async function isFollowing(followerId: string, followingId: string): Promise<boolean> {
  const [row] = await db.select({ followerId: follows.followerId }).from(follows)
    .where(and(eq(follows.followerId, followerId), eq(follows.followingId, followingId)))
    .limit(1);
  return !!row;
}

/** Loads {id, moderationStatus, expiresAt} for an active (non-expired, visible) story. */
async function loadActiveStory(storyId: string) {
  if (!isUuid(storyId)) return null; // stories.id is a uuid column
  const [row] = await db.select().from(stories).where(eq(stories.id, storyId)).limit(1);
  if (!row) return null;
  if (row.moderationStatus === "removed" || row.moderationStatus === "held") return null;
  if (new Date(row.expiresAt).getTime() <= Date.now()) return null;
  return row;
}

/** Upper bound on media items in one story and rows returned by story list endpoints. */
const MAX_STORY_MEDIA_ITEMS = 20;
const STORY_LIST_CAP = 100;

// ─── POST /api/social/stories — create a story ───────────────────────────────
router.post("/stories", validateBody(createStoryBody), async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const { media: rawMedia, repliesDisabled, privacy, originalStoryId } = req.body as {
    media:              any[];
    originalStoryId?:   string;
    repliesDisabled?:   boolean;
    privacy?: { visibility?: string; replyPermission?: string; closeFriendsOnly?: boolean; };
  };

  if (!Array.isArray(rawMedia) || rawMedia.length === 0) {
    res.status(400).json({ error: "media[] required" }); return;
  }
  if (rawMedia.length > MAX_STORY_MEDIA_ITEMS) {
    res.status(400).json({ error: `A story can have up to ${MAX_STORY_MEDIA_ITEMS} items`, code: "VALIDATION_ERROR" }); return;
  }

  const restriction = await publishingRestriction(myId);
  if (restriction) { res.status(restriction.status).json(restriction.body); return; }

  // Author identity is derived server-side from the users table — the client
  // cannot spoof its display name, handle, or (critically) account type by
  // sending arbitrary authorName/authorAccountType fields.
  const [me] = await db.select({
    name: users.name, displayName: users.displayName, username: users.username,
    accountType: users.accountType,
  }).from(users).where(eq(users.clerkId, myId)).limit(1);
  if (!me) { res.status(403).json({ error: "Account not found" }); return; }
  const myName = me.displayName || (me.username ? `@${me.username}` : "Brandthread member");
  const accountPrivacy = await privacySettingsOf(myId);

  // Slurs and threats are filtered everywhere, including story text.
  const storyText = rawMedia
    .flatMap((item: any) => [item?.caption, item?.text, ...(Array.isArray(item?.textOverlays) ? item.textOverlays.map((o: any) => o?.text) : [])])
    .filter((value: unknown): value is string => typeof value === "string")
    .join(" ");
  const storyDecision = evaluateContent(storyText, "dm");
  if (storyDecision.action === "reject" && (storyDecision.category === "hate_speech" || storyDecision.category === "harassment")) {
    res.status(422).json({ error: storyDecision.reason, category: storyDecision.category, code: "CONTENT_REJECTED" }); return;
  }

  // Reshare ("Add to your story"): only someone the original story tagged may
  // reshare it, and only while the original is still live.
  let reshareOf: typeof stories.$inferSelect | null = null;
  if (originalStoryId !== undefined && originalStoryId !== null) {
    if (typeof originalStoryId !== "string" || !/^[0-9a-f-]{36}$/i.test(originalStoryId)) {
      res.status(400).json({ error: "Invalid originalStoryId", code: "VALIDATION_ERROR" }); return;
    }
    const original = await loadActiveStory(originalStoryId);
    if (!original || (await blockRelation(myId, original.authorId)) !== "none") {
      res.status(410).json({ error: "Story unavailable", code: "STORY_UNAVAILABLE" }); return;
    }
    const [tagged] = await db.select({ storyId: storyMentions.storyId }).from(storyMentions)
      .where(and(eq(storyMentions.storyId, originalStoryId), eq(storyMentions.mentionedUserId, myId))).limit(1);
    if (!tagged) {
      res.status(403).json({ error: "Only people tagged in a story can share it", code: "NOT_TAGGED" }); return;
    }
    reshareOf = original;
  }

  // Mention stickers (and "@name" typed into text) are verified server-side:
  // untaggable people (self, blocked either way, deleted/suspended) are dropped silently.
  // Stickers are whitelisted first (unknown types / fields dropped, ids validated, counts capped).
  let cleanMedia: any[];
  try {
    cleanMedia = await sanitizeStoryOverlays(rawMedia, { authorId: myId, accountType: me.accountType });
  } catch (err) {
    if (err instanceof StickerValidationError) {
      res.status(err.status).json({ error: publicErrorMessage(err.status, err), code: err.code }); return;
    }
    throw err;
  }
  const { media, mentions } = await sanitizeStoryMentions(cleanMedia, myId);

  // Automatic media screening (off when the AI integration env is missing).
  const storyUrls = (media as any[]).map((item) => ({
    url: typeof item?.uri === "string" ? item.uri : typeof item?.url === "string" ? item.url : "",
    video: item?.type === "video",
  })).filter((item) => /^https?:\/\//i.test(item.url));
  const storyVerdict = storyUrls.length > 0
    ? await screenMediaRefs({
        images: storyUrls.filter((item) => !item.video).map((item) => item.url),
        videos: storyUrls.filter((item) => item.video).map((item) => item.url),
        extraHosts: [req.get("host") ?? ""].filter(Boolean),
      })
    : null;
  if (storyVerdict?.verdict === "reject") {
    void recordRejectedUpload({ ownerId: myId, surface: "story", verdict: storyVerdict });
    res.status(422).json({ error: MEDIA_REJECTED_MESSAGE, code: "IMAGE_REJECTED", categories: storyVerdict.categories }); return;
  }
  const storyHeld = !!storyVerdict && isFlagged(storyVerdict);

  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
  // Only the three stored reply permissions are accepted; anything else
  // (unknown strings, objects) falls back to the account default instead of
  // being written to stories.privacy_reply_perm.
  const rawReplyPerm = privacy?.replyPermission;
  const explicitReplyPerm = rawReplyPerm === "everyone" || rawReplyPerm === "friends" || rawReplyPerm === "off"
    ? rawReplyPerm : undefined;
  const accountStoryReplies = (repliesDisabled === undefined || explicitReplyPerm === undefined)
    ? (await getUserAppSettings(myId)).settings.storyReplies
    : "everyone";
  // Close Friends wins over the coarser visibility: the mobile client sends
  // { visibility: 'public', closeFriendsOnly: true } for a Close Friends story.
  const visibility = privacy?.closeFriendsOnly === true
    ? "close_friends"
    : privacy?.visibility === "friends" ? "friends" : "public";

  // An explicit per-story choice wins; otherwise use the account default.
  const replyPerm = explicitReplyPerm ?? accountStoryReplies;

  const [row] = await db.insert(stories).values({
    authorId:           myId,
    authorName:         myName,
    authorHandle:        me.username ? `@${me.username}` : `@${myName.toLowerCase().replace(/\s+/g, "")}`,
    authorInitials:      initials(myName),
    authorColor:         avatarColor(myId),
    authorAccountType:   me.accountType ?? "buyer",
    media,
    // Unspecified per-story reply settings follow the account's "Story
    // replies" setting (Settings → Who can message and see me).
    repliesDisabled:    repliesDisabled ?? replyPerm === "off",
    privacyVisibility:  visibility,
    privacyReplyPerm:   replyPerm === "off" ? "everyone" : replyPerm,
    originalStoryId:    reshareOf?.id ?? null,
    originalAuthorId:   reshareOf?.authorId ?? null,
    moderationStatus:   storyHeld ? "held" : "visible",
    moderationReason:   storyHeld ? `media:${storyVerdict!.categories.join(",")}`.slice(0, 200) : null,
    expiresAt,
  }).returning();

  // A Close Friends story is invisible to anyone outside the list, so only
  // list members are recorded / notified as tagged (others would get a dead link).
  let taggable = mentions;
  if (visibility === "close_friends" && mentions.length) {
    const members = await db.select({ id: closeFriends.friendId }).from(closeFriends)
      .where(and(eq(closeFriends.userId, myId), inArray(closeFriends.friendId, mentions.map((m) => m.userId))));
    const memberSet = new Set(members.map((m) => m.id));
    taggable = mentions.filter((m) => memberSet.has(m.userId));
  }
  if (storyHeld && storyVerdict) {
    await recordHeldMedia({
      targetType: "story", targetId: row.id, ownerId: myId, verdict: storyVerdict,
      refs: storyUrls.map((item) => item.url).filter((url) => !url.includes("?")).slice(0, 4),
      excerpt: `Story by ${myName}`, label: "Story",
    });
  }

  const pendingMentions = await recordStoryMentions(row.id, myId, taggable);
  for (const mention of storyHeld ? [] : taggable.filter((m) => !pendingMentions?.has(m.userId))) {
    void notifyStoryMention({
      storyId: row.id, taggerId: myId, mentionedUserId: mention.userId, media, slide: mention.sticker.slide,
    });
  }
  if (reshareOf) {
    // Resharing handles the tag (same as "Not now", but it was acted on).
    await db.update(storyMentions)
      .set({ handledAt: new Date(), handledAction: "reshared" })
      .where(and(eq(storyMentions.storyId, reshareOf.id), eq(storyMentions.mentionedUserId, myId)));
    void notifyStoryReshare({
      reshareStoryId: row.id, resharerId: myId, originalAuthorId: reshareOf.authorId, media: reshareOf.media,
    });
  }

  const [view] = await withStickerState(await withOriginalInfo([buildStoryView(row, false)]), myId);
  res.status(201).json(storyHeld ? { ...view, moderation: { status: "held", message: MEDIA_HELD_MESSAGE } } : view);
});

// ─── GET /api/social/stories/me — my active stories ─────────────────────────
router.get("/stories/me", async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const now  = new Date();
  const rows = await db.select().from(stories)
    .where(and(eq(stories.authorId, myId), gt(stories.expiresAt, now), storyListedFor(myId)))
    .orderBy(asc(stories.createdAt)).limit(STORY_LIST_CAP);

  const likedSet = rows.length
    ? new Set(
        (await db.select({ storyId: storyLikes.storyId }).from(storyLikes)
          .where(and(eq(storyLikes.userId, myId),
                     inArray(storyLikes.storyId, rows.map(r => r.id)))))
        .map(r => r.storyId)
      )
    : new Set<string>();

  res.json(await withStickerState(await withOriginalInfo(rows.map(r => buildStoryView(r, likedSet.has(r.id)))), myId));
});

// ─── GET /api/social/stories/user/:userId — another user's active stories ────
// Stories are visible only to the author's followers (spec: "24h stories
// visible to their followers"); a 'friends' privacy setting additionally
// requires the relationship to be mutual.
router.get("/stories/user/:userId", async (req, res) => {
  const myId    = (req as any).clerkUserId as string;
  const authorId = req.params.userId;
  const now     = new Date();

  if (authorId !== myId) {
    if ((await blockRelation(myId, authorId)) !== "none") { res.json([]); return; }
    // "Hide story from" (lib/interactionSettings.ts).
    if (await storyHiddenFrom(authorId, myId)) { res.json([]); return; }
  }
  const rel = await viewerRelations(myId, [authorId]);
  // Followers, plus people on the author's Close Friends list (CF stories only).
  if (authorId !== myId && !rel.following.has(authorId) && !rel.closeFriendOf.has(authorId)) { res.json([]); return; }

  const rows = await db.select().from(stories)
    .where(and(eq(stories.authorId, authorId), gt(stories.expiresAt, now), storyListedFor(myId)))
    .orderBy(asc(stories.createdAt)).limit(STORY_LIST_CAP);

  if (!rows.length) { res.json([]); return; }

  const finalRows = rows.filter((r) => followGateAllows(r.privacyVisibility, authorId, myId, rel)
    && audienceAllows(r.privacyVisibility, authorId, myId, rel));

  if (!finalRows.length) { res.json([]); return; }

  const likedSet = new Set(
    (await db.select({ storyId: storyLikes.storyId }).from(storyLikes)
      .where(and(eq(storyLikes.userId, myId),
                 inArray(storyLikes.storyId, finalRows.map(r => r.id)))))
    .map(r => r.storyId)
  );
  // `seenByMe` lets the profile header show the story ring only while
  // something is still unseen (seen-only stories keep a seamless avatar).
  const seenSet = new Set(
    (await db.select({ storyId: storyViews.storyId }).from(storyViews)
      .where(and(eq(storyViews.userId, myId),
                 inArray(storyViews.storyId, finalRows.map(r => r.id)))))
    .map(r => r.storyId)
  );

  const views = await withStickerState(await withOriginalInfo(finalRows.map(r => buildStoryView(r, likedSet.has(r.id)))), myId);
  res.json(views.map((v) => ({ ...v, seenByMe: authorId === myId || seenSet.has(v.id) })));
});

// ─── GET /api/social/stories/following — stories tray ────────────────────────
// One entry per followed author (plus myself, if I have an active story),
// each with `seen` = true only once every one of that author's active
// stories has been viewed by me — this drives the ring color in the tray.
router.get("/stories/following", async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const now  = new Date();

  const followingRows = await db.select({ followingId: follows.followingId })
    .from(follows).where(and(
      eq(follows.followerId, myId),
      // Muted accounts (Mute > Stories) leave the tray, still followed.
      sql`NOT EXISTS (SELECT 1 FROM account_mutes am WHERE am.user_id = ${myId} AND am.muted_user_id = ${follows.followingId} AND am.mute_stories)`,
    ));
  const authorIds = Array.from(new Set([myId, ...followingRows.map((r) => r.followingId), ...(await closeFriendOfAuthorIds(myId))]));

  const rows = await db.select().from(stories)
    .where(and(inArray(stories.authorId, authorIds), gt(stories.expiresAt, now), storyListedFor(myId)))
    .orderBy(desc(stories.createdAt))
    .limit(STORY_LIST_CAP * 10);
  if (!rows.length) { res.json([]); return; }

  const blockedIds = new Set(
    (await db.select({ blockerId: blocks.blockerId, blockedId: blocks.blockedId }).from(blocks)
      .where(or(eq(blocks.blockerId, myId), eq(blocks.blockedId, myId))))
      .flatMap((b) => [b.blockerId === myId ? b.blockedId : b.blockerId]),
  );

  const mutedIds = await mutedUserIds(myId, "stories");
  const rel = await viewerRelations(myId, rows.map((r) => r.authorId));
  const hidingAuthors = await authorsHidingStoriesFrom(myId, Array.from(new Set(rows.map((r) => r.authorId))));
  const visibleRows = rows.filter((r) => {
    if (r.authorId === myId) return true;
    if (blockedIds.has(r.authorId)) return false;
    if (hidingAuthors.has(r.authorId) || mutedIds.has(r.authorId)) return false;
    return followGateAllows(r.privacyVisibility, r.authorId, myId, rel)
      && audienceAllows(r.privacyVisibility, r.authorId, myId, rel);
  });
  if (!visibleRows.length) { res.json([]); return; }

  const viewedRows = await db.select({ storyId: storyViews.storyId }).from(storyViews)
    .where(and(eq(storyViews.userId, myId), inArray(storyViews.storyId, visibleRows.map((r) => r.id))));
  const viewedSet = new Set(viewedRows.map((r) => r.storyId));

  const byAuthor = new Map<string, typeof visibleRows>();
  for (const row of visibleRows) {
    if (!byAuthor.has(row.authorId)) byAuthor.set(row.authorId, []);
    byAuthor.get(row.authorId)!.push(row);
  }

  // Real profile photos for the tray (the stories table only stores the
  // fallback initials/color captured at post time) — one extra lookup,
  // keyed by clerkId, no new table. Guarded against an empty author list
  // (an empty inArray(...) is invalid SQL) even though the earlier
  // rows.length/visibleRows.length checks should already rule it out.
  const authorIdsForLookup = Array.from(byAuthor.keys());
  const authorRows = authorIdsForLookup.length
    ? await db.select({
        clerkId: users.clerkId, profileImageUrl: users.profileImageUrl, avatarUrl: users.avatarUrl,
      }).from(users).where(inArray(users.clerkId, authorIdsForLookup))
    : [];
  const avatarByAuthor = new Map(authorRows.map((u) => [
    u.clerkId,
    (typeof u.profileImageUrl === "string" && u.profileImageUrl.startsWith("http") ? u.profileImageUrl : u.avatarUrl) ?? null,
  ]));

  const result = Array.from(byAuthor.entries()).map(([authorId, authorStories]) => {
    const latest = authorStories[0];
    return {
      authorId,
      authorName:        latest.authorName,
      authorHandle:      latest.authorHandle ?? "",
      authorInitials:    latest.authorInitials ?? "",
      authorColor:       latest.authorColor ?? "#8B5CF6",
      authorAccountType: latest.authorAccountType,
      avatarUrl:         avatarByAuthor.get(authorId) ?? null,
      isMe:              authorId === myId,
      storyIds:          authorStories.map((s) => s.id),
      seen:              authorStories.every((s) => viewedSet.has(s.id)),
      closeFriendsOnly:  authorStories.some((s) => s.privacyVisibility === "friends" || s.privacyVisibility === "close_friends"),
      latestCreatedAt:   new Date(latest.createdAt).getTime(),
    };
  });

  result.sort((a, b) => {
    if (a.isMe !== b.isMe) return a.isMe ? -1 : 1;
    if (a.seen !== b.seen) return a.seen ? 1 : -1;
    return b.latestCreatedAt - a.latestCreatedAt;
  });

  res.json(result);
});

// ─── GET /api/social/stories/:id/viewers — seen-by list (owner only) ─────────
router.get("/stories/:id/viewers", async (req, res) => {
  const myId    = (req as any).clerkUserId as string;
  const storyId = req.params.id;
  if (!isUuid(storyId)) { res.status(404).json({ error: "Story not found" }); return; }

  const [story] = await db.select({ authorId: stories.authorId }).from(stories)
    .where(eq(stories.id, storyId)).limit(1);
  if (!story) { res.status(404).json({ error: "Story not found" }); return; }
  if (story.authorId !== myId) { res.status(403).json({ error: "Only the author can see who viewed this story" }); return; }

  const viewRows = await db.select({ userId: storyViews.userId, viewedAt: storyViews.viewedAt })
    .from(storyViews).where(eq(storyViews.storyId, storyId))
    .orderBy(desc(storyViews.viewedAt))
    .limit(500);
  if (!viewRows.length) { res.json([]); return; }

  const profiles = await profilesById(viewRows.map((r) => r.userId));
  res.json(viewRows.map((r) => {
    const p = profiles.get(r.userId);
    return {
      userId:    r.userId,
      name:      p?.deleted ? "Deleted account" : p?.name ?? "Brandthread member",
      handle:    p?.handle ?? "",
      initials:  p?.initials ?? "BM",
      avatarUrl: p?.avatarUrl ?? null,
      viewedAt:  r.viewedAt,
    };
  }));
});

// ─── DELETE /api/social/stories/:id — author removes their own story early ───
router.delete("/stories/:id", async (req, res) => {
  const myId    = (req as any).clerkUserId as string;
  const storyId = req.params.id;
  if (!isUuid(storyId)) { res.status(404).json({ error: "Story not found" }); return; }
  const [deleted] = await db.delete(stories)
    .where(and(eq(stories.id, storyId), eq(stories.authorId, myId)))
    .returning({ id: stories.id });
  if (!deleted) { res.status(404).json({ error: "Story not found" }); return; }
  // Deleting a story early also takes it out of any highlight (expiry does not).
  await db.delete(storyHighlightItems).where(eq(storyHighlightItems.storyId, storyId));
  res.json({ id: deleted.id, deleted: true });
});

// ─── POST /api/social/stories/:id/like — toggle like ─────────────────────────
router.post("/stories/:id/like", validateBody(storyLikeBody), async (req, res) => {
  const myId    = (req as any).clerkUserId as string;
  const storyId = req.params.id;

  const story = await loadActiveStory(storyId);
  if (!story) { res.status(404).json({ error: "Story not found" }); return; }
  if (story.authorId !== myId && (await blockRelation(myId, story.authorId)) !== "none") {
    res.status(404).json({ error: "Story not found" }); return;
  }
  if (await storyHiddenFrom(story.authorId, myId) || !(await viewerMayOpenAudience(story.privacyVisibility, story.authorId, myId))) {
    res.status(404).json({ error: "Story not found" }); return;
  }

  // Counter changes are driven only by rows actually inserted/deleted, so
  // concurrent taps and retries cannot make likes_count drift from story_likes.
  const removing = (req.body as { liked?: unknown } | undefined)?.liked === false;
  let liked: boolean;
  const deleted = await db.delete(storyLikes)
    .where(and(eq(storyLikes.storyId, storyId), eq(storyLikes.userId, myId)))
    .returning({ storyId: storyLikes.storyId });
  if (deleted.length > 0) {
    await db.update(stories)
      .set({ likesCount: sql`GREATEST(likes_count - ${deleted.length}, 0)` })
      .where(eq(stories.id, storyId));
    liked = false;
  } else if (removing) {
    liked = false;
  } else {
    const inserted = await db.insert(storyLikes).values({ storyId, userId: myId })
      .onConflictDoNothing()
      .returning({ storyId: storyLikes.storyId });
    if (inserted.length > 0) {
      await db.update(stories)
        .set({ likesCount: sql`likes_count + 1` })
        .where(eq(stories.id, storyId));
      void notifyStoryLike({ storyId, likerId: myId });
    }
    liked = true;
  }

  const [row] = await db.select({ likesCount: stories.likesCount })
    .from(stories).where(eq(stories.id, storyId)).limit(1);
  res.json({ liked, likesCount: row?.likesCount ?? 0 });
});

// ─── POST /api/social/stories/:id/view — record a view ───────────────────────
router.post("/stories/:id/view", async (req, res) => {
  const myId    = (req as any).clerkUserId as string;
  const storyId = req.params.id;

  const story = await loadActiveStory(storyId);
  if (!story) { res.status(404).json({ error: "Story not found" }); return; }
  // The author opening their own story is not a view (it inflated the count
  // and put the author in their own "Seen by" list).
  if (story.authorId === myId) { res.json({ ok: true, own: true }); return; }
  if (story.authorId !== myId && (await blockRelation(myId, story.authorId)) !== "none") {
    res.status(404).json({ error: "Story not found" }); return;
  }
  if (await storyHiddenFrom(story.authorId, myId) || !(await viewerMayOpenAudience(story.privacyVisibility, story.authorId, myId))) {
    res.status(404).json({ error: "Story not found" }); return;
  }

  const inserted = await db.insert(storyViews).values({ storyId, userId: myId })
    .onConflictDoNothing()
    .returning({ storyId: storyViews.storyId });
  if (inserted.length > 0) {
    await db.update(stories)
      .set({ viewsCount: sql`views_count + 1` })
      .where(eq(stories.id, storyId));
  } else {
    await db.update(storyViews)
      .set({ viewedAt: new Date() })
      .where(and(eq(storyViews.storyId, storyId), eq(storyViews.userId, myId)));
  }

  res.json({ ok: true });
});

// ═══════════════════════════════════════════════════════════════════════════════
// NOTES — bubble above story avatars (Instagram-style "Notes"). Structurally
// parallel to stories above: short-lived (24h TTL, same pattern as
// stories.expiresAt), per-author. Unlike stories, each author has at most
// one active note — posting a new one replaces the old (enforced by the
// unique index on notes.authorId via onConflictDoUpdate below).
// ═══════════════════════════════════════════════════════════════════════════════

const NOTE_MAX_CHARS = 60;

function buildNoteView(row: typeof notes.$inferSelect) {
  return {
    authorId:       row.authorId,
    authorName:     row.authorName,
    authorHandle:   row.authorHandle ?? "",
    authorInitials: row.authorInitials ?? "",
    authorColor:    row.authorColor ?? "#71717A",
    text:           row.text,
    audience:       normalizeNoteAudience(row.audience),
    createdAt:      new Date(row.createdAt).getTime(),
    expiresAt:      new Date(row.expiresAt).getTime(),
  };
}

// ─── POST /api/social/notes — post/replace my own note ───────────────────────
router.post("/notes", validateBody(createNoteBody), async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const { text: rawText, audience: rawAudience } = req.body as { text?: string; audience?: unknown };
  const text = typeof rawText === "string" ? rawText.trim() : "";
  if (!text) { res.status(400).json({ error: "text required" }); return; }
  const audience = parseNoteAudience(rawAudience);
  if (!audience) { res.status(400).json({ error: "audience must be friends or close_friends" }); return; }
  if (text.length > NOTE_MAX_CHARS) {
    res.status(400).json({ error: `Notes are limited to ${NOTE_MAX_CHARS} characters` }); return;
  }

  const restriction = await publishingRestriction(myId);
  if (restriction) { res.status(restriction.status).json(restriction.body); return; }

  // Slurs and threats are filtered everywhere, including note text.
  const decision = evaluateContent(text, "dm");
  if (decision.action === "reject" && (decision.category === "hate_speech" || decision.category === "harassment")) {
    res.status(422).json({ error: decision.reason, category: decision.category, code: "CONTENT_REJECTED" }); return;
  }

  const [me] = await db.select({
    name: users.name, displayName: users.displayName, username: users.username,
  }).from(users).where(eq(users.clerkId, myId)).limit(1);
  if (!me) { res.status(403).json({ error: "Account not found" }); return; }
  const myName = me.displayName || (me.username ? `@${me.username}` : "Brandthread member");
  const myHandle = me.username ? `@${me.username}` : `@${myName.toLowerCase().replace(/\s+/g, "")}`;

  const now = new Date();
  const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000);

  const [row] = await db.insert(notes).values({
    authorId:       myId,
    authorName:     myName,
    authorHandle:   myHandle,
    authorInitials: initials(myName),
    authorColor:    avatarColor(myId),
    text,
    audience,
    createdAt:      now,
    expiresAt,
  }).onConflictDoUpdate({
    target: notes.authorId,
    set: {
      authorName:     myName,
      authorHandle:   myHandle,
      authorInitials: initials(myName),
      authorColor:    avatarColor(myId),
      text,
      audience,
      createdAt:      now,
      expiresAt,
    },
  }).returning();

  res.status(201).json(buildNoteView(row));
});

// ─── GET /api/social/notes/following — active notes tray ────────────────────
// One entry per followed author (+ me) with a still-active (<24h) note —
// piggybacks on the same follow-graph lookup /stories/following runs, so the
// story tray can fetch "does this person have a note, and what does it say"
// alongside "does this person have an active story."
router.get("/notes/following", async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const now  = new Date();

  // Opt-in ?limit=&offset=; no params = same bare array, capped generously.
  // Follow graph + block filter run in SQL (instead of materialising every
  // followed id into an IN list); my own note always sorts first.
  const page = parseListPage(req.query, { defaultLimit: 200, maxLimit: 200 });
  const fetched = await db.select().from(notes)
    .where(and(
      gt(notes.expiresAt, now),
      or(
        eq(notes.authorId, myId),
        and(
          inArray(notes.authorId, db.select({ id: follows.followingId }).from(follows).where(eq(follows.followerId, myId))),
          // Filter audience before LIMIT/OFFSET so private notes cannot
          // consume visible page slots or leak through a paginated response.
          or(
            sql`${notes.audience} NOT IN ('friends', 'close_friends')`,
            and(
              eq(notes.audience, 'friends'),
              inArray(notes.authorId, db.select({ id: follows.followerId }).from(follows).where(eq(follows.followingId, myId))),
            ),
            and(
              eq(notes.audience, 'close_friends'),
              inArray(notes.authorId, db.select({ id: closeFriends.userId }).from(closeFriends).where(eq(closeFriends.friendId, myId))),
            ),
          ),
          sql`NOT EXISTS (SELECT 1 FROM ${blocks} WHERE (${blocks.blockerId} = ${myId} AND ${blocks.blockedId} = ${notes.authorId}) OR (${blocks.blockedId} = ${myId} AND ${blocks.blockerId} = ${notes.authorId}))`,
          notMutedBy(myId, notes.authorId, "stories"),
        ),
      ),
    ))
    .orderBy(sql`(${notes.authorId} = ${myId}) DESC`, desc(notes.createdAt), desc(notes.id))
    .limit(page.limit + 1)
    .offset(page.offset);
  res.json(finishListPage(res, page, fetched).map(buildNoteView));
});

// ─── DELETE /api/social/notes/me — clear my own note ────────────────────────
// Idempotent: deleting when there is no (or only an expired) note is still ok.
router.delete("/notes/me", async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  await db.delete(notes).where(eq(notes.authorId, myId));
  res.json({ ok: true });
});

// ─── Block CRUD ───────────────────────────────────────────────────────────────

// POST /api/social/block — block a user; also removes any mutual follows
router.post("/block", validateBody(userIdBody), async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const { userId: rawUserId } = req.body as { userId?: string };
  if (!rawUserId || typeof rawUserId !== "string") {
    res.status(400).json({ error: "userId required" }); return;
  }
  // Accept a users.id alias as well as a Clerk ID.
  const userId = (await resolveToClerkId(rawUserId)) ?? rawUserId;
  if (userId === myId) {
    res.status(400).json({ error: "Cannot block yourself" }); return;
  }

  await db.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(
        hashtextextended(${relationshipLockKey(myId, userId)}, 0)
      )
    `);
    await tx.insert(blocks).values({ blockerId: myId, blockedId: userId })
      .onConflictDoNothing();
    await tx.delete(follows).where(or(
      and(eq(follows.followerId, myId), eq(follows.followingId, userId)),
      and(eq(follows.followerId, userId), eq(follows.followingId, myId)),
    ));
    // Cancel any pending DM request between the two, in either direction.
    // Accepted conversations are untouched - they simply become unreachable
    // through the two-way block checks on the messaging routes.
    await tx.execute(sql`
      DELETE FROM conversations c
      WHERE c.is_request = true
        AND EXISTS (SELECT 1 FROM conversation_participants p1 WHERE p1.conversation_id = c.id AND p1.user_id = ${myId})
        AND EXISTS (SELECT 1 FROM conversation_participants p2 WHERE p2.conversation_id = c.id AND p2.user_id = ${userId})
    `);
    // Blocks remove pending follow requests in both directions.
    await tx.delete(followRequests).where(or(
      and(eq(followRequests.requesterId, myId), eq(followRequests.targetId, userId)),
      and(eq(followRequests.requesterId, userId), eq(followRequests.targetId, myId)),
    ));
  });
  await afterBlockChange(myId, userId);
  await emitUserBlocked(myId, userId);

  res.json({ ok: true });
});

// GET /api/social/block-status/:userId - whether I blocked them / they blocked me
router.get("/block-status/:userId", async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const target = (await resolveToClerkId(req.params.userId)) ?? req.params.userId;
  const relation = await blockRelation(myId, target);
  res.json({
    blockedByMe: relation === "blocked_by_me" || relation === "mutual",
    blockedMe: relation === "blocked_me" || relation === "mutual",
  });
});

// DELETE /api/social/block/:userId — unblock
router.delete("/block/:userId", async (req, res) => {
  const myId   = (req as any).clerkUserId as string;
  const target = (await resolveToClerkId(req.params.userId)) ?? req.params.userId;
  await db.delete(blocks)
    .where(and(eq(blocks.blockerId, myId), eq(blocks.blockedId, target)));
  await afterBlockChange(myId, target);
  res.json({ ok: true });
});

// GET /api/social/blocks — list users I have blocked
router.get("/blocks", async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const page = parsePagination(req.query, { limit: 100 });
  if (!page.success) { res.status(400).json({ error: "Invalid pagination", code: "VALIDATION_ERROR" }); return; }
  const { limit, offset } = page.data;
  const rows = await db
    .select({ blockedId: blocks.blockedId, createdAt: blocks.createdAt })
    .from(blocks)
    .where(eq(blocks.blockerId, myId))
    .orderBy(desc(blocks.createdAt)).limit(limit).offset(offset);
  setPaginationHeaders(res, page.data, rows.length);

  if (rows.length === 0) { res.json([]); return; }

  const profiles = await profilesById(rows.map((r) => r.blockedId));
  res.json(rows
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .map((r) => {
      const p = profiles.get(r.blockedId);
      return {
        userId:      r.blockedId,
        name:        p?.deleted ? "Deleted account" : p?.name ?? "Brandthread member",
        handle:      p?.handle ?? "",
        initials:    p?.initials ?? "BM",
        avatarUrl:   p?.avatarUrl ?? null,
        accountType: p?.accountType ?? null,
        color:       "#3F3F46",
        blockedAt:   r.createdAt,
      };
    }));
});

export default router;

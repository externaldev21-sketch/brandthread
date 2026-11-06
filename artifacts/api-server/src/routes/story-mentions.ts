/**
 * Story @mentions (Instagram-style tagging in stories).
 *
 * GET  /api/social/mention-search?q=          — people picker for the @mention sticker (following first, then everyone)
 * GET  /api/social/stories/mentions           — the Activity "Story mentions" rail: active stories that tagged me
 * GET  /api/social/stories/:id                — one story, if I may see it (author, tagged, or follower)
 * POST /api/social/stories/:id/mention-dismiss — "Not now": mark the tag handled without resharing
 * POST /api/social/stories/:id/mention-reply  — find/create the reply conversation, routed to Inbox or Requests
 *
 * Creating a story with mention stickers and resharing one ("Add to your story")
 * happen in POST /api/social/stories (social.ts) so they share its moderation
 * and publishing checks.
 */
import { Router } from "express";
import {
  db, users, follows, stories, storyMentions, storyLikes, storyViews,
  conversations, conversationParticipants, messages,
} from "@workspace/db";
import { and, asc, desc, eq, gt, inArray, isNull, ne, or, sql, notInArray } from "drizzle-orm";
import { finishListPage, parseListPage } from "../lib/pagination";
import { requireAuth } from "../middlewares/requireAuth";
import { moderateMessage } from "../lib/contentModerator";
import { publishNotification } from "./notifications-feed";
import { actorFieldsFromProfile } from "../lib/activityEvents";
import { rateLimit } from "../middlewares/rateLimit";
import { blockRelation, blockedUserIds, profilesById, publishingRestriction } from "../lib/safety";
import { ownerAllows, ownersAllowing, resolveAccountPrivacy, storyReplyDenial } from "../lib/privacySettings";
import { containsSearchPattern, normalizeSearchTerm } from "../lib/search";
import { storyListedFor } from "../lib/storyVisibility";
import { storyHiddenFrom } from "../lib/interactionSettings";
import { ensureStoryReplyConversation, withOriginalInfo } from "../lib/storyMentions";
import { audienceAllows, viewerMayOpenAudience, viewerRelations } from "../lib/storyAccess";
import { withStickerState } from "../lib/storyStickers";

/** Brand palette is black/white/silver: every avatar without a photo is a white monogram on this. */
const MONOGRAM_COLOR = "#1C1C1E";

const router = Router();
router.use(requireAuth);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Path params are plain `:id`; non-UUID ids fall through (so /stories/me etc. keep working).
router.param("id", (req, res, next, value) => {
  if (!UUID_RE.test(String(value))) { next("route"); return; }
  next();
});

function storyView(row: typeof stories.$inferSelect, likedByMe: boolean) {
  return {
    id: row.id,
    authorId: row.authorId,
    authorName: row.authorName,
    authorHandle: row.authorHandle ?? "",
    authorInitials: row.authorInitials ?? "",
    authorColor: row.authorColor ?? MONOGRAM_COLOR,
    authorAccountType: row.authorAccountType,
    media: (row.media as any[]) ?? [],
    repliesDisabled: row.repliesDisabled,
    privacy: {
      visibility: row.privacyVisibility === "close_friends" ? "public" : row.privacyVisibility,
      replyPermission: row.privacyReplyPerm,
      hiddenFromUserIds: [] as string[],
      closeFriendsOnly: row.privacyVisibility === "friends" || row.privacyVisibility === "close_friends",
    },
    viewers: [] as unknown[],
    likesCount: row.likesCount,
    viewsCount: row.viewsCount,
    likedByMe,
    originalStoryId: row.originalStoryId ?? null,
    originalAuthorId: row.originalAuthorId ?? null,
    createdAt: new Date(row.createdAt).getTime(),
    expiresAt: new Date(row.expiresAt).getTime(),
  };
}

function thumbnailFor(media: unknown, slide: number): string | null {
  const items = Array.isArray(media) ? media : [];
  const pick = (m: any) => (typeof m?.imageUri === "string" ? m.imageUri : typeof m?.url === "string" ? m.url : null);
  return pick(items[slide]) ?? items.map(pick).find((u) => !!u) ?? null;
}

// A story held by media screening is visible to its author only (same rule
// as lib/storyVisibility.storyListedFor).
const isLive = (row: { expiresAt: Date; moderationStatus: string; authorId: string }, viewerId: string) =>
  new Date(row.expiresAt).getTime() > Date.now() && row.moderationStatus !== "removed"
  && (row.moderationStatus !== "held" || row.authorId === viewerId);

// ─── People picker ────────────────────────────────────────────────────────────
router.get("/mention-search", async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  // A repeated ?q= arrives as an array; a negative ?limit= would reach LIMIT.
  const q = normalizeSearchTerm((typeof req.query.q === "string" ? req.query.q : "").trim().replace(/^@/, ""));
  const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? "20"), 10) || 20, 1), 50);

  const blocked = [...(await blockedUserIds(myId))];
  const followingRows = await db.select({ id: follows.followingId }).from(follows)
    .where(eq(follows.followerId, myId)).orderBy(desc(follows.createdAt));
  const followingIds = followingRows.map((r) => r.id);
  const followingSet = new Set(followingIds);

  const usable = and(
    ne(users.clerkId, myId),
    isNull(users.deletedAt), isNull(users.deletionRequestedAt),
    isNull(users.suspendedAt),
    eq(users.isSystemAccount, false),
    inArray(users.accountType, ["buyer", "seller", "both"]),
    ...(blocked.length ? [notInArray(users.clerkId, blocked)] : []),
  );
  const nameMatch = q.length >= 1
    ? (() => {
      const pattern = containsSearchPattern(q);
      return or(
        sql`${users.username} ILIKE ${pattern}`, sql`${users.displayName} ILIKE ${pattern}`,
        sql`${users.name} ILIKE ${pattern}`, sql`${users.brandName} ILIKE ${pattern}`,
      );
    })()
    : undefined;

  const rows = await db.select().from(users)
    .where(and(usable, ...(nameMatch ? [nameMatch] : []), ...(q.length === 0 && followingIds.length ? [inArray(users.clerkId, followingIds)] : [])))
    .orderBy(asc(sql`COALESCE(NULLIF(${users.username}, ''), ${users.displayName})`))
    .limit(q.length === 0 ? limit : 200);

  // Privacy screen: only people who let me mention them, and (unless I
  // already follow them) only people who appear in search.
  const mentionable = await ownersAllowing("whoCanMention", rows.map((u) => u.clerkId), myId);
  const pickable = rows.filter((u) => mentionable.has(u.clerkId)
    && (followingSet.has(u.clerkId) || resolveAccountPrivacy(u.privacySettings).searchable));
  const people = pickable.map((u) => {
    const name = (u.accountType === "seller" ? u.brandName : null) || u.displayName || (u.username ? `@${u.username}` : "Brandthread member");
    return {
      userId: u.clerkId,
      name,
      username: u.username ?? null,
      handle: u.username ? `@${u.username}` : "",
      avatarUrl: (typeof u.profileImageUrl === "string" && u.profileImageUrl.startsWith("http") ? u.profileImageUrl : u.avatarUrl) ?? null,
      initials: name.trim().split(/\s+/).slice(0, 2).map((p) => p[0]).join("").toUpperCase() || "?",
      color: MONOGRAM_COLOR,
      isFollowing: followingSet.has(u.clerkId),
    };
  });
  // People I follow first, then everyone else.
  people.sort((a, b) => Number(b.isFollowing) - Number(a.isFollowing));
  res.json(people.slice(0, limit));
});

// ─── Activity rail ────────────────────────────────────────────────────────────
router.get("/stories/mentions", async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  // Opt-in ?limit=&offset= over the raw (pre-visibility-filter) mention rows;
  // no params = same { items, unseenCount } shape, capped generously.
  const page = parseListPage(req.query, { defaultLimit: 200, maxLimit: 200 });
  const fetched = await db
    .select({ story: stories, mention: storyMentions })
    .from(storyMentions)
    .innerJoin(stories, eq(stories.id, storyMentions.storyId))
    .where(and(
      eq(storyMentions.mentionedUserId, myId),
      eq(storyMentions.status, "approved"), // pending tags wait in Pending tags
      gt(stories.expiresAt, new Date()),
      storyListedFor(myId),
    ))
    .orderBy(desc(stories.createdAt), desc(storyMentions.storyId))
    .limit(page.limit + 1)
    .offset(page.offset);
  const rows = finishListPage(res, page, fetched);

  const blocked = await blockedUserIds(myId);
  // A Close Friends story is only for the author's list: a tag alone does not open it.
  const rel = await viewerRelations(myId, rows.map((r) => r.story.authorId));
  const visible = rows.filter((r) => !blocked.has(r.story.authorId)
    && (r.story.privacyVisibility !== "close_friends" || audienceAllows("close_friends", r.story.authorId, myId, rel)));
  if (visible.length === 0) { res.json({ items: [], unseenCount: 0 }); return; }

  const storyIds = visible.map((r) => r.story.id);
  const [viewed, liked, profiles] = await Promise.all([
    db.select({ storyId: storyViews.storyId }).from(storyViews)
      .where(and(eq(storyViews.userId, myId), inArray(storyViews.storyId, storyIds))),
    db.select({ storyId: storyLikes.storyId }).from(storyLikes)
      .where(and(eq(storyLikes.userId, myId), inArray(storyLikes.storyId, storyIds))),
    profilesById(visible.map((r) => r.story.authorId)),
  ]);
  const viewedSet = new Set(viewed.map((v) => v.storyId));
  const likedSet = new Set(liked.map((v) => v.storyId));

  const shown = visible.filter((r) => {
    const p = profiles.get(r.story.authorId);
    return !p?.deleted && !p?.suspended;
  });
  const views = await withStickerState(await withOriginalInfo(shown.map((r) => storyView(r.story, likedSet.has(r.story.id)))), myId);

  const items = shown.map((r, i) => {
    const p = profiles.get(r.story.authorId)!;
    const slide = Number((r.mention.sticker as any)?.slide ?? 0) || 0;
    return {
      storyId: r.story.id,
      tagger: {
        userId: p.userId,
        name: p.name,
        handle: p.handle,
        initials: p.initials,
        color: MONOGRAM_COLOR,
        avatarUrl: p.avatarUrl,
        accountType: p.accountType,
      },
      thumbnailUrl: thumbnailFor(r.story.media, slide),
      slide,
      seen: viewedSet.has(r.story.id),
      handled: !!r.mention.handledAt,
      handledAction: r.mention.handledAction,
      mentionedAt: new Date(r.mention.createdAt).getTime(),
      story: views[i],
    };
  });

  res.json({ items, unseenCount: items.filter((i) => !i.seen).length });
});

// ─── One story ────────────────────────────────────────────────────────────────
router.get("/stories/:id", async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const [row] = await db.select().from(stories).where(eq(stories.id, String(req.params.id))).limit(1);
  const gone = () => res.status(404).json({ error: "Story unavailable", code: "STORY_UNAVAILABLE" });
  if (!row || !isLive(row, myId)) { gone(); return; }

  if (row.authorId !== myId) {
    if ((await blockRelation(myId, row.authorId)) !== "none") { gone(); return; }
    if (row.privacyVisibility === "close_friends") {
      const rel = await viewerRelations(myId, [row.authorId]);
      if (!audienceAllows("close_friends", row.authorId, myId, rel)) { gone(); return; }
    }
    const [tagged] = await db.select({ storyId: storyMentions.storyId }).from(storyMentions)
      .where(and(eq(storyMentions.storyId, row.id), eq(storyMentions.mentionedUserId, myId))).limit(1);
    if (!tagged) {
      const [follow] = await db.select({ f: follows.followerId }).from(follows)
        .where(and(eq(follows.followerId, myId), eq(follows.followingId, row.authorId))).limit(1);
      if (!follow) { gone(); return; }
      // "Hide story from" (lib/interactionSettings.ts); a mention still shares it.
      if (await storyHiddenFrom(row.authorId, myId)) { gone(); return; }
      if (row.privacyVisibility === "friends") {
        const [mutual] = await db.select({ f: follows.followerId }).from(follows)
          .where(and(eq(follows.followerId, row.authorId), eq(follows.followingId, myId))).limit(1);
        if (!mutual) { gone(); return; }
      }
    }
  }
  const [liked] = await db.select({ s: storyLikes.storyId }).from(storyLikes)
    .where(and(eq(storyLikes.storyId, row.id), eq(storyLikes.userId, myId))).limit(1);
  const [view] = await withStickerState(await withOriginalInfo([storyView(row, !!liked)]), myId);
  res.json(view);
});

// ─── "Not now" ────────────────────────────────────────────────────────────────
router.post("/stories/:id/mention-dismiss", async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const updated = await db.update(storyMentions)
    .set({ handledAt: new Date(), handledAction: "dismissed" })
    .where(and(
      eq(storyMentions.storyId, String(req.params.id)),
      eq(storyMentions.mentionedUserId, myId),
      isNull(storyMentions.handledAt),
    ))
    .returning({ storyId: storyMentions.storyId });
  if (updated.length === 0) {
    const [existing] = await db.select({ storyId: storyMentions.storyId }).from(storyMentions)
      .where(and(eq(storyMentions.storyId, String(req.params.id)), eq(storyMentions.mentionedUserId, myId))).limit(1);
    if (!existing) { res.status(404).json({ error: "Story unavailable", code: "STORY_UNAVAILABLE" }); return; }
  }
  res.json({ ok: true });
});

// ─── Reply routing ────────────────────────────────────────────────────────────
// Replies to a mention story go to the tagger. The server picks the bucket:
// Inbox when the tagger follows me, or I'm a seller they have a paid order
// with; otherwise Requests. The client then sends the message into the
// returned conversation through the normal messages endpoint.
router.post("/stories/:id/mention-reply", rateLimit("messaging"), async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const restriction = await publishingRestriction(myId);
  if (restriction) { res.status(restriction.status).json(restriction.body); return; }

  const [story] = await db.select().from(stories).where(eq(stories.id, String(req.params.id))).limit(1);
  if (!story || !isLive(story, myId)) { res.status(404).json({ error: "Story unavailable", code: "STORY_UNAVAILABLE" }); return; }
  const [tagged] = await db.select({ storyId: storyMentions.storyId }).from(storyMentions)
    .where(and(eq(storyMentions.storyId, story.id), eq(storyMentions.mentionedUserId, myId))).limit(1);
  if (!tagged) { res.status(403).json({ error: "Only people tagged in a story can reply this way", code: "NOT_TAGGED" }); return; }
  if (story.privacyVisibility === "close_friends"
      && !audienceAllows("close_friends", story.authorId, myId, await viewerRelations(myId, [story.authorId]))) {
    res.status(404).json({ error: "Story unavailable", code: "STORY_UNAVAILABLE" }); return;
  }

  const relation = await blockRelation(myId, story.authorId);
  if (relation === "blocked_by_me") { res.status(403).json({ error: "You blocked this account. Unblock them to send a message.", code: "BLOCKED_BY_ME" }); return; }
  if (relation !== "none") { res.status(403).json({ error: "Unable to send message.", code: "BLOCKED" }); return; }
  if (!(await ownerAllows("whoCanReplyToStories", story.authorId, myId))) {
    res.status(403).json({ error: "This person has turned off story replies from you.", code: "STORY_REPLIES_RESTRICTED" }); return;
  }

  // The tagger sees who is replying to the story they tagged, so the
  // routing decision is always from the replier (me) to the tagger.
  const result = await ensureStoryReplyConversation(myId, story.authorId);
  if (!result) { res.status(404).json({ error: "Account not found" }); return; }
  res.json({
    conversationId: result.conversation.id,
    route: result.conversation.isRequest ? "requests" : "inbox",
    isRequest: result.conversation.isRequest,
    requestedBy: result.conversation.requestedBy ?? null,
  });
});

// ─── POST /api/social/stories/:id/reply ──────────────────────────────────────
// Reply to anyone's story (Instagram's "Send message" bar / quick reactions):
// one call that enforces the author's reply settings, routes the thread to
// their Inbox or Requests (same rule as every DM — lib/conversationRouting),
// sends the message with the replied-to slide attached, and notifies the
// author as "replied to your story" (not a generic "New message").
// Previously the client created a buyer_to_buyer conversation (even with a
// seller) and sent a plain message — "Replies off" was only a UI label.
router.post("/stories/:id/reply", rateLimit("messaging"), async (req, res) => {
  const myId = (req as any).clerkUserId as string;
  const text = typeof req.body?.text === "string" ? req.body.text.trim().slice(0, 2000) : "";
  const slideUri = typeof req.body?.slideUri === "string" ? req.body.slideUri.slice(0, 2048) : undefined;
  if (!text) { res.status(400).json({ error: "text required" }); return; }
  const moderation = moderateMessage(text);
  if (moderation.blocked) {
    res.status(422).json({ error: moderation.reason ?? "Message was flagged by safety filters.", code: "MODERATED" }); return;
  }
  const restriction = await publishingRestriction(myId);
  if (restriction) { res.status(restriction.status).json(restriction.body); return; }

  const [story] = await db.select().from(stories).where(eq(stories.id, String(req.params.id))).limit(1);
  if (!story || !isLive(story, myId)) { res.status(404).json({ error: "Story unavailable", code: "STORY_UNAVAILABLE" }); return; }
  if (story.authorId === myId) { res.status(400).json({ error: "You can't reply to your own story" }); return; }

  const relation = await blockRelation(myId, story.authorId);
  if (relation === "blocked_by_me") { res.status(403).json({ error: "You blocked this account. Unblock them to send a message.", code: "BLOCKED_BY_ME" }); return; }
  if (relation !== "none") { res.status(404).json({ error: "Story unavailable", code: "STORY_UNAVAILABLE" }); return; }
  // Same audience rule as like / view: a story I can't open, I can't reply to.
  if (await storyHiddenFrom(story.authorId, myId) || !(await viewerMayOpenAudience(story.privacyVisibility, story.authorId, myId))) {
    res.status(404).json({ error: "Story unavailable", code: "STORY_UNAVAILABLE" }); return;
  }

  // The author's reply settings, enforced here (not just a UI label).
  const perm = (story.privacyReplyPerm ?? "everyone").toLowerCase();
  if (story.repliesDisabled || perm === "off" || perm === "none" || perm === "no_one") {
    res.status(403).json({ error: "Replies are turned off for this story.", code: "REPLIES_DISABLED" }); return;
  }
  if (perm === "following" || perm === "people_you_follow" || perm === "followers") {
    const [authorFollowsMe] = await db.select({ f: follows.followerId }).from(follows)
      .where(and(eq(follows.followerId, story.authorId), eq(follows.followingId, myId))).limit(1);
    if (!authorFollowsMe) {
      res.status(403).json({ error: "Only people this account follows can reply.", code: "REPLIES_LIMITED" }); return;
    }
  }
  // The stored permissions are "everyone" | "friends" | "off" (POST /stories);
  // "friends" and a missing value (account "Who can reply to stories") are
  // resolved by the same check the messages endpoint runs on story replies.
  const replyDenial = await storyReplyDenial(myId, [{ type: "story_reply", meta: { storyId: story.id } }]);
  if (replyDenial) {
    res.status(403).json({ error: replyDenial, code: "STORY_REPLIES_RESTRICTED" }); return;
  }

  const result = await ensureStoryReplyConversation(myId, story.authorId);
  if (!result) { res.status(404).json({ error: "Account not found" }); return; }
  const conv = result.conversation;
  // Same request gate as POST /conversations/:id/messages: the recipient of a
  // pending request from this author must accept it before replying.
  if (conv.isRequest && conv.requestedBy && conv.requestedBy !== myId) {
    res.status(403).json({ error: "Accept this request before replying.", code: "REQUEST_NOT_ACCEPTED" }); return;
  }

  const [sender] = await db.select().from(conversationParticipants)
    .where(and(eq(conversationParticipants.conversationId, conv.id), eq(conversationParticipants.userId, myId))).limit(1);
  const attachment = { type: "story_reply", uri: slideUri, title: "Replied to your story", meta: { storyId: story.id } };
  const now = new Date();
  const [msg] = await db.insert(messages).values({
    conversationId: conv.id,
    senderId: myId,
    senderName: sender?.name ?? "",
    senderInitials: sender?.initials ?? "",
    senderColor: sender?.color ?? MONOGRAM_COLOR,
    body: text,
    attachment,
    attachments: [attachment],
    status: "sent",
    deliveredAt: now,
  }).returning();
  await Promise.all([
    db.update(conversations).set({ lastMessage: text.slice(0, 100), lastMessageAt: now, updatedAt: now })
      .where(eq(conversations.id, conv.id)),
    db.update(conversationParticipants).set({ unreadCount: sql`unread_count + 1` })
      .where(and(eq(conversationParticipants.conversationId, conv.id), ne(conversationParticipants.userId, myId))),
  ]);

  // One notification, the specific one. A muted conversation stays silent.
  void (async () => {
    try {
      const [authorPart] = await db.select({ mutedUntil: conversationParticipants.mutedUntil }).from(conversationParticipants)
        .where(and(eq(conversationParticipants.conversationId, conv.id), eq(conversationParticipants.userId, story.authorId))).limit(1);
      if (authorPart?.mutedUntil && authorPart.mutedUntil.getTime() > Date.now()) return;
      const actor = (await profilesById([myId])).get(myId);
      if (!actor || actor.deleted || actor.suspended) return;
      await publishNotification({
        userId: story.authorId,
        category: "messages",
        type: "story_reply",
        title: `${actorFieldsFromProfile(actor).actorName} replied to your story`,
        body: text.slice(0, 100),
        ...actorFieldsFromProfile(actor),
        targetId: conv.id,
        targetType: "conversation",
        targetImageUrl: slideUri ?? null,
      });
    } catch { /* non-critical */ }
  })();

  res.status(201).json({
    conversationId: conv.id,
    messageId: msg.id,
    isRequest: conv.isRequest,
  });
});

export default router;

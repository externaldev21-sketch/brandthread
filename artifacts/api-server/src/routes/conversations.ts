/**
 * Brandthread DM conversations — with safety features:
 *   • Block enforcement: blocked users cannot create conversations or send messages
 *   • Content moderation: harmful content (harassment, spam/scam, explicit, hate) is rejected
 *   • Follow-based message requests: buyer↔buyer DMs from non-followers land in Requests
 *   • Accept / decline: recipients can accept (moves to inbox) or decline (deletes conversation)
 *
 * POST   /api/conversations                — create or reopen existing
 * GET    /api/conversations                — list my conversations
 * GET    /api/conversations/:id           — get single conversation
 * GET    /api/conversations/:id/messages  — paginated messages
 * POST   /api/conversations/:id/messages  — send message (moderated + block-gated)
 * PUT    /api/conversations/:id/messages/:messageId/reactions   — set my reaction (upsert)
 * DELETE /api/conversations/:id/messages/:messageId/reactions   — remove my reaction
 * PATCH  /api/conversations/:id/read      — mark read
 * PATCH  /api/conversations/:id/mute      — mute or unmute this conversation ({ durationMinutes } or legacy { muted })
 * PATCH  /api/conversations/:id/archive   — archive / unarchive for me ({ archived })
 * DELETE /api/conversations/:id/for-me    — delete the chat for me only (other side keeps it)
 * DELETE /api/conversations/:id/messages/:messageId/for-me — hide one message for me only
 * PATCH  /api/conversations/:id/typing    — set/clear my "typing…" signal (polled by the other side)
 * PATCH  /api/conversations/:id/accept    — accept a message request
 * DELETE /api/conversations/:id           — decline / delete conversation
 */
import { Router } from "express";
import {
  db, conversations, conversationParticipants, messages, messageReactions, messageHidden, blocks, users,
  products, orders, posts, notificationsFeed, accountMutes,
} from "@workspace/db";
import { eq, and, desc, inArray, sql, or, ilike } from "drizzle-orm";
import { requireAuth } from "../middlewares/requireAuth";
import { cappedUnknown, jsonList, jsonValue, looseBody, optBoolish, optNumberish, optText, validateBody } from "../middlewares/bodySchemas";
import { rateLimit } from "../middlewares/rateLimit";
import { moderateMessage } from "../lib/contentModerator";
import { blockRelation, oneToOneNotBlockedWith, publishingRestriction } from "../lib/safety";
import { sharesActivityStatus, sharesReadReceipts, storyReplyDenial } from "../lib/privacySettings";
import { publishNotification } from "./notifications-feed";
import { emitToUsers } from "../ws/messagesHub";
import { getSellerVacationStatus } from "../lib/sellerAvailability";
import { maybeSendAwayAutoReply } from "../lib/awayAutoReply";
import { isFollowedBy, shouldRouteToRequests } from "../lib/conversationRouting";
import { parsePagination, setPaginationHeaders } from "../lib/pagination";
import { isAgentUserId, isAgentConversation, AGENT_CONVERSATION_TYPE } from "../lib/brandthreadAgent";
import { ensureAgentWelcomeOnce } from "../lib/brandthreadAssistant";
import { enrichProductAttachments } from "../lib/productAttachmentInfo";
import { enrichOrderAttachments } from "../lib/orderAttachmentInfo";
import { parseClientMessageId } from "../lib/clientMessageId";
import { getUserAppSettingsMany } from "../lib/userAppSettingsStore";
import { maskReadReceipt } from "../lib/userAppSettings";
import {
  checkUpload, validateMediaAttachment, decideOrderShare, decidePostShare, decideProductShare,
} from "../lib/dmAttachmentPolicy";
import { IMMUTABLE_PUBLIC_CACHE_CONTROL, normalizeUploadedImage } from "../lib/productImageResize";
import { emitToUsers as emitUserEvents } from "../ws/userHub";
import { publicPostCondition } from "../lib/postVisibility";
import {
  DM_MEDIA_OBJECT_PREFIX, DM_MEDIA_SIGNED_URL_TTL_SEC, dmMediaContextFromEnv, signDmMediaPath, signDmMessageMedia,
} from "../lib/dmMedia";
import { readUploadSession, UPLOAD_SESSION_TYPES } from "../lib/uploadSessions";

import { loadPresence, presenceFor, type PresenceRow } from "../lib/presence";

const router = Router();

// ── Request body schemas (text / settings bodies) ────────────────────────────
// Shape + size guards only. Attachment payloads are intentionally left to the
// handlers' own attachment policy (passed through untouched), as is
// /upload-media, which has its own size limit.
const DM_TEXT_MAX = 20_000;
const createConversationBody = looseBody({
  type:               cappedUnknown(40),
  participant:        jsonValue(10_000),
  participants:       jsonList(100, 10_000),
  myInfo:             jsonValue(10_000),
  contextOrderId:     cappedUnknown(500),
  contextOrderNumber: cappedUnknown(500),
  contextOrderStatus: cappedUnknown(500),
  contextProductId:   cappedUnknown(500),
  contextProductName: cappedUnknown(2_000),
  contextSellerName:  cappedUnknown(2_000),
});
const sendMessageBody = looseBody({
  text:      optText(DM_TEXT_MAX),
  replyToId: cappedUnknown(200),
});
const muteConversationBody = looseBody({ muted: optBoolish, durationMinutes: optNumberish });
const reactionBody = looseBody({ reactionType: cappedUnknown(40) });
const typingBody = looseBody({ typing: optBoolish });
const pinBody = looseBody({ pinned: optBoolish });
const nicknameBody = looseBody({ targetUserId: cappedUnknown(200), nickname: optText(1_000) });
const themeBody = looseBody({ themeId: cappedUnknown(100) });
const disappearingBody = looseBody({ enabled: optBoolish });
/**
 * Everyone in the conversation (for realtime fan-out after a committed write).
 * Best-effort: a failure here returns [] — realtime must never fail the write.
 */
async function conversationMemberIds(conversationId: string): Promise<string[]> {
  try {
    const rows = await db.select({ userId: conversationParticipants.userId })
      .from(conversationParticipants)
      .where(eq(conversationParticipants.conversationId, conversationId));
    return Array.isArray(rows) ? rows.map((r) => r.userId) : [];
  } catch {
    return [];
  }
}
router.use(requireAuth);

// Attachment types a message may carry. "product"/"order" get extra
// cross-reference checks below; the rest (plain media + structured cards) are
// stored as-is once their shape passes the lighter checks further down.
const MESSAGE_ATTACHMENT_TYPES = [
  "product", "order", "post", "profile", "image", "video", "voice",
  // Card shown above a reply to someone's story / a story that mentioned you.
  "story_reply",
];

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Message / product / order / post ids are uuids (anything else fails the uuid cast with a 500). */
const MESSAGE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getAttachmentPreview(attachment: unknown): string | undefined {
  if (!attachment || typeof attachment !== "object") return undefined;
  const title = (attachment as { title?: unknown }).title;
  return typeof title === "string" && title.trim() ? title.trim() : "Attachment";
}

// Brandthread assistant extras (chip rows, deep-link cards) ride along on a
// text message — the inbox previews that text, not "Attachment".
const TEXT_FIRST_ATTACHMENT_TYPES = new Set(["quick_replies", "agent_card"]);

function getMessagePreview(body: string | null | undefined, attachment: unknown, attachments?: unknown): string | undefined {
  const attachmentType = attachment && typeof attachment === "object" ? (attachment as { type?: unknown }).type : undefined;
  if (typeof attachmentType === "string" && TEXT_FIRST_ATTACHMENT_TYPES.has(attachmentType) && body?.trim()) {
    return body.trim();
  }
  const attachmentPreview = getAttachmentPreview(attachment)
    ?? (Array.isArray(attachments) ? getAttachmentPreview(attachments[0]) : undefined);
  if (attachmentPreview) return attachmentPreview;
  return body?.trim() || undefined;
}

// Messages the viewer deleted for themselves — one by one (message_hidden) or
// the whole history up to a "Delete chat" (conversation_participants.hidden_at)
// — are invisible to that viewer only; everyone else still sees them.
function visibleToViewer(userId: string) {
  return sql`NOT EXISTS (
    SELECT 1 FROM ${messageHidden}
     WHERE ${messageHidden.messageId} = ${messages.id} AND ${messageHidden.userId} = ${userId}
  ) AND NOT EXISTS (
    SELECT 1 FROM ${conversationParticipants}
     WHERE ${conversationParticipants.conversationId} = ${messages.conversationId}
       AND ${conversationParticipants.userId} = ${userId}
       AND ${conversationParticipants.hiddenAt} IS NOT NULL
       AND ${messages.createdAt} <= ${conversationParticipants.hiddenAt}
  )`;
}

function buildConversationView(
  conv: typeof conversations.$inferSelect,
  parts: (typeof conversationParticipants.$inferSelect)[],
  myUserId: string,
  lastMessagePreview?: string,
  presence?: ReadonlyMap<string, PresenceRow>,
) {
  const me = parts.find((p) => p.userId === myUserId);
  // The Brandthread Agent's conversation is pinned above every other thread
  // and gets the official-badge + "AI" tag treatment on the client — see the
  // isPinned/isOfficial comment on Conversation in mobile's socialTypes.ts.
  const isAgentThread = parts.some((p) => isAgentUserId(p.userId));
  const agentTypingUntil = (conv as { agentTypingUntil?: Date | null }).agentTypingUntil;
  // Real-time "X is typing…" for ordinary (non-agent) conversations —
  // migration 102's conversation_participants.typing_until. True when ANY
  // other participant (not me) is currently within their typing window.
  // Polled, same as agentTyping below — no websocket layer exists for DMs.
  const otherTyping = !isAgentThread && parts.some((p) => {
    if (p.userId === myUserId) return false;
    const until = (p as { typingUntil?: Date | null }).typingUntil;
    return !!until && new Date(until).getTime() > Date.now();
  });
  const nicknameMap = (conv as { nicknames?: Record<string, string> | null }).nicknames ?? {};
  const myMutedUntil = me?.mutedUntil ?? null;
  const myPinnedAt = me?.pinnedAt ?? null;
  const myMuteActive = !!myMutedUntil && myMutedUntil.getTime() > Date.now();
  return {
    id:   conv.id,
    type: conv.type,
    participants: parts.map((p) => ({
      userId:      p.userId,
      name:        p.name,
      handle:      p.handle,
      initials:    p.initials,
      color:       p.color,
      accountType: p.accountType,
      // Chat details > Nicknames: the CURRENT viewer's nickname for this
      // participant, if they've set one — never another viewer's.
      nickname:    nicknameMap[`${myUserId}:${p.userId}`] || undefined,
      // Real profile photo for the inbox row / chat header avatar.
      avatarUri:   presence?.get(p.userId)?.avatarUrl ?? undefined,
      // Activity status (green dot / "Active now") — only when both people
      // share it; never for the viewer themself.
      ...(presence && p.userId !== myUserId
        ? presenceFor(presence.get(myUserId), presence.get(p.userId))
        : {}),
    })),
    // Chat details > Mute. Present only when actively muted (a past
    // mutedUntil behaves as unmuted on the client).
    mutedUntil: myMuteActive ? myMutedUntil!.toISOString() : undefined,
    // Chat details > Theme / Disappearing messages (both conversation-level,
    // identical for every participant — never per-viewer).
    themeId: (conv as { themeId?: string | null }).themeId ?? undefined,
    disappearingEnabled: !!(conv as { disappearingEnabled?: boolean }).disappearingEnabled,
    lastMessage:        lastMessagePreview ?? conv.lastMessage ?? undefined,
    lastMessageTs:      conv.lastMessageAt
      ? new Date(conv.lastMessageAt).getTime()
      : undefined,
    unreadCount:        me?.unreadCount        ?? 0,
    isMuted:            myMuteActive,
    isFriendshipActive: true,
    // Per-viewer Archive (migration 131) — was hardcoded false, so a client
    // archive reverted on the next refresh.
    isArchived:         !!(me as { archivedAt?: Date | null } | undefined)?.archivedAt,
    // The Brandthread Agent's welcome thread is always pinned regardless of
    // this viewer's own real pin state (see the isPinned comment on
    // Conversation in mobile's socialTypes.ts); everything else reflects the
    // per-viewer pinnedAt column swipe-row Pin sets below.
    isPinned:           isAgentThread || !!myPinnedAt ? true : undefined,
    isOfficial:         isAgentThread ? true : undefined,
    // Polled (no websocket layer) "typing…" signal, agent conversations only.
    agentTyping:        isAgentThread && !!agentTypingUntil && new Date(agentTypingUntil).getTime() > Date.now(),
    // Same signal for ordinary human-to-human conversations — see otherTyping above.
    otherTyping,
    // Use the DB column — true only for follow-based pending requests
    isRequest:          conv.isRequest,
    requestedBy:        conv.requestedBy       ?? undefined,
    contextOrderId:     conv.contextOrderId    ?? undefined,
    contextOrderNumber: conv.contextOrderNumber ?? undefined,
    contextOrderStatus: conv.contextOrderStatus ?? undefined,
    contextProductId:   conv.contextProductId  ?? undefined,
    contextProductName: conv.contextProductName ?? undefined,
    contextSellerName:  conv.contextSellerName  ?? undefined,
    updatedAt: conv.updatedAt?.toISOString() ?? conv.createdAt?.toISOString() ?? new Date().toISOString(),
  };
}

// Small fixed reaction bar — no free-form emoji picker.
const REACTION_TYPES = ["like", "love", "haha", "wow", "sad", "fire"] as const;
type ReactionType = (typeof REACTION_TYPES)[number];

type ReactionView = {
  userId: string;
  userName: string;
  reactionType: string;
  createdAt: string;
};

type ReplyPreviewView = { text: string; authorName: string };

function adaptMessage(
  m: typeof messages.$inferSelect,
  reactions: ReactionView[] = [],
  replyPreview?: ReplyPreviewView,
) {
  return {
    id:             m.id,
    conversationId: m.conversationId,
    fromId:         m.senderId,
    fromName:       m.senderName,
    fromInitials:   m.senderInitials,
    fromColor:      m.senderColor,
    // Moderator-removed messages keep their place in the thread without content.
    text:           m.moderationStatus === "removed" ? "" : m.body,
    removedByModeration: m.moderationStatus === "removed",
    attachment:     m.moderationStatus === "removed" ? undefined : (m.attachment as any) ?? undefined,
    attachments:    m.moderationStatus === "removed" ? [] : (m.attachments as any[]) ?? [],
    replyToId:      m.replyToId ?? undefined,
    // Swipe-to-reply: the quoted message's own text/sender, so the client can
    // render the "Replying to …" quote strip without a second fetch — even
    // once the original message scrolls out of the currently-loaded page.
    replyPreview:      replyPreview?.text,
    replyToAuthorName: replyPreview?.authorName,
    reactions,
    status:         m.status,
    deliveredAt:    m.deliveredAt?.toISOString() ?? undefined,
    readAt:         m.readAt?.toISOString() ?? undefined,
    // Away auto-reply (migration 142): clients label these "Automated reply".
    automated:      m.isAutomated === true ? true : undefined,
    deletedAt:      m.deletedAt?.toISOString() ?? undefined,
    ts:             new Date(m.createdAt!).getTime(),
    deletedForMe:   false,
    // Echoed back so the sender's offline outbox can match a queued send to
    // its stored row (see lib/clientMessageId.ts).
    clientMessageId: m.clientMessageId ?? undefined,
  };
}

// Batch-resolves the quoted text/sender for a set of replyToId values, for
// the swipe-to-reply quote strip — one query for a whole page of messages
// rather than N+1. Moderator-removed originals resolve to a neutral
// placeholder rather than leaking removed content into the quote.
async function loadReplyPreviews(replyToIds: string[]): Promise<Map<string, ReplyPreviewView>> {
  const byId = new Map<string, ReplyPreviewView>();
  const ids = [...new Set(replyToIds)].filter(Boolean);
  if (ids.length === 0) return byId;
  const rows = await db.select({
    id: messages.id,
    body: messages.body,
    senderName: messages.senderName,
    attachment: messages.attachment,
    moderationStatus: messages.moderationStatus,
  }).from(messages).where(inArray(messages.id, ids));
  for (const row of rows) {
    const text = row.moderationStatus === "removed"
      ? "Message removed"
      : (getMessagePreview(row.body, row.attachment) ?? "Message").slice(0, 120);
    byId.set(row.id, { text, authorName: row.senderName ?? "" });
  }
  return byId;
}

// Fetches reactions for a set of messages and groups them, resolving display
// names from the conversation's participant roster (reactions never leave the
// conversation, so this avoids an extra join against `users`).
async function loadReactionsByMessage(
  messageIds: string[],
  parts: (typeof conversationParticipants.$inferSelect)[],
): Promise<Map<string, ReactionView[]>> {
  const byMessage = new Map<string, ReactionView[]>();
  if (messageIds.length === 0) return byMessage;
  const nameByUserId = new Map(parts.map((p) => [p.userId, p.name]));
  const rows = await db.select().from(messageReactions)
    .where(inArray(messageReactions.messageId, messageIds));
  for (const row of rows) {
    const view: ReactionView = {
      userId:       row.userId,
      userName:     nameByUserId.get(row.userId) ?? "",
      reactionType: row.reactionType,
      createdAt:    row.createdAt?.toISOString() ?? new Date().toISOString(),
    };
    if (!byMessage.has(row.messageId)) byMessage.set(row.messageId, []);
    byMessage.get(row.messageId)!.push(view);
  }
  return byMessage;
}

// ─── GET /api/conversations ───────────────────────────────────────────────────
// Query params: ?limit=&offset= (default 100, capped at MAX_PAGE_LIMIT). An
// inbox is unbounded over time, so the id lookup itself is ordered + paged
// before any per-conversation detail is fetched — avoids loading every
// conversation a long-lived account has ever had on every inbox open.
router.get("/", async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  const page = parsePagination(req.query, { limit: 100 });
  if (!page.success) return res.status(400).json({ error: "Invalid pagination", code: "VALIDATION_ERROR" });
  const { limit, offset } = page.data;

  // Every inbox has the pinned Brandthread chat — created here on first open
  // for accounts that never hit the onboarding hook (idempotent).
  await ensureAgentWelcomeOnce(userId);

  const myParts = await db
    .select({ conversationId: conversationParticipants.conversationId })
    .from(conversationParticipants)
    .innerJoin(conversations, eq(conversations.id, conversationParticipants.conversationId))
    .where(and(
      eq(conversationParticipants.userId, userId),
      // Blocked either way: the 1:1 thread leaves both inboxes (Instagram).
      oneToOneNotBlockedWith(userId, conversations.id, conversations.type),
      // "Delete for me" (DELETE /:id/for-me): gone from my inbox until a
      // message newer than the delete arrives.
      sql`(${conversationParticipants.hiddenAt} IS NULL OR ${conversations.lastMessageAt} > ${conversationParticipants.hiddenAt})`,
    ))
    .orderBy(desc(sql`(${conversations.type} = ${AGENT_CONVERSATION_TYPE})`), desc(conversations.updatedAt))
    .limit(limit)
    .offset(offset);

  if (myParts.length === 0) { setPaginationHeaders(res, page.data, 0); return res.json([]); }

  const convIds = myParts.map((p) => p.conversationId);
  setPaginationHeaders(res, page.data, convIds.length);

  const [convs, allParts, allMessages] = await Promise.all([
    db.select().from(conversations)
      .where(inArray(conversations.id, convIds))
      .orderBy(desc(conversations.updatedAt)),
    db.select().from(conversationParticipants)
      .where(inArray(conversationParticipants.conversationId, convIds)),
    db.selectDistinctOn([messages.conversationId], {
      conversationId: messages.conversationId,
      body: messages.body,
      attachment: messages.attachment,
       attachments: messages.attachments,
    })
      .from(messages)
      .innerJoin(conversationParticipants, and(
        eq(conversationParticipants.conversationId, messages.conversationId),
        eq(conversationParticipants.userId, userId),
      ))
      .where(and(
        inArray(messages.conversationId, convIds),
        visibleToViewer(userId),
        // The inbox row previews only what the thread itself would show:
        // never a moderator-removed, deleted or expired (disappearing)
        // message, nor one from before this viewer cleared the chat.
        sql`${messages.moderationStatus} <> 'removed'`,
        sql`${messages.deletedAt} IS NULL`,
        sql`(${messages.disappearAt} IS NULL OR ${messages.disappearAt} >= now())`,
        sql`(${conversationParticipants.historyClearedAt} IS NULL OR ${messages.createdAt} > ${conversationParticipants.historyClearedAt})`,
      ))
      .orderBy(messages.conversationId, desc(messages.createdAt)),
  ]);

  const partsByConv = new Map<string, typeof allParts>();
  for (const p of allParts) {
    if (!partsByConv.has(p.conversationId)) partsByConv.set(p.conversationId, []);
    partsByConv.get(p.conversationId)!.push(p);
  }

  const previewByConversation = new Map<string, string>();
  for (const message of allMessages) {
    if (previewByConversation.has(message.conversationId)) continue;
    const preview = getMessagePreview(message.body, message.attachment, message.attachments);
    if (preview) previewByConversation.set(message.conversationId, preview);
  }

  const presence = await loadPresence([userId, ...allParts.map((p) => p.userId)]).catch(() => undefined);
  // conversations.lastMessage is shared by both sides, so it must not be the
  // fallback preview where the newest messages are ones I deleted for me.
  const hiddenForMe = new Set<string>(
    allParts.filter((p) => p.userId === userId && p.hiddenAt).map((p) => p.conversationId),
  );
  const hiddenRows = await db.selectDistinct({ conversationId: messages.conversationId })
    .from(messageHidden)
    .innerJoin(messages, eq(messages.id, messageHidden.messageId))
    .where(and(eq(messageHidden.userId, userId), inArray(messages.conversationId, convIds)));
  for (const row of hiddenRows) hiddenForMe.add(row.conversationId);

  return res.json(sortAgentFirst(convs).map((c) => buildConversationView(
    c,
    partsByConv.get(c.id) ?? [],
    userId,
    previewByConversation.get(c.id) ?? (hiddenForMe.has(c.id) ? "" : undefined),
    presence,
  )));
});

/** Brandthread chat first, then the existing most-recent-first order. */
export function sortAgentFirst<T extends { type: string }>(rows: T[]): T[] {
  return [...rows].sort((a, b) =>
    Number(b.type === AGENT_CONVERSATION_TYPE) - Number(a.type === AGENT_CONVERSATION_TYPE));
}

type ParticipantInput = { userId: string; name: string; handle: string; initials: string; color: string; accountType: string };

// ─── POST /api/conversations ──────────────────────────────────────────────────
router.post("/", rateLimit("messaging"), validateBody(createConversationBody), async (req, res) => {
  const myUserId = (req as any).clerkUserId as string;
  const {
    type,
    participant,
    participants,
    myInfo,
    contextOrderId, contextOrderNumber, contextOrderStatus,
    contextProductId, contextProductName, contextSellerName,
  } = req.body as {
    type: string;
    participant?: ParticipantInput;
    // Chat details > Create a group chat: 2+ participants instead of one.
    // A deliberately minimal path (see docs/dm-flows.md) — no dedupe against
    // an existing group with the exact same members, no per-member DM-privacy
    // or seller-vacation checks (those are 1:1-specific concepts), just a
    // straightforward create. Block enforcement between the creator and each
    // invitee still applies below.
    participants?: ParticipantInput[];
    myInfo?: { name: string; handle: string; initials: string; color: string; accountType: string };
    contextOrderId?: string;
    contextOrderNumber?: string;
    contextOrderStatus?: string;
    contextProductId?: string;
    contextProductName?: string;
    contextSellerName?: string;
  };

  if (Array.isArray(participants) && participants.length >= 2) {
    if (participants.length > 20) return res.status(400).json({ error: "A group chat can have at most 20 other members." });
    for (const p of participants) {
      if (!p?.userId || typeof p.userId !== "string") return res.status(400).json({ error: "Every participant needs a userId." });
    }
    // One row per member (the participant primary key): a repeated invitee or
    // the creator listed among the invitees used to fail the insert with a
    // 500 after the empty group row was already created.
    const invitees = [...new Map(participants.filter((p) => p.userId !== myUserId).map((p) => [p.userId, p])).values()];
    if (invitees.length < 2) return res.status(400).json({ error: "A group chat needs at least 2 other members." });
    for (const p of invitees) {
      const relation = await blockRelation(myUserId, p.userId);
      if (relation !== "none") {
        return res.status(403).json({ error: `Unable to add ${p.name || "that person"} to the group.`, code: "BLOCKED" });
      }
    }
    // "Who can add you to groups" (Settings → Who can message and see me):
    // 'friends' only lets people the invitee follows add them.
    const inviteeSettings = await getUserAppSettingsMany(invitees.map((p) => p.userId));
    for (const p of invitees) {
      if (inviteeSettings.get(p.userId)?.groupAdds !== "friends") continue;
      if (!(await isFollowedBy(p.userId, myUserId))) {
        return res.status(403).json({
          error: `${p.name || "That person"} only lets people they follow add them to groups.`,
          code: "GROUP_ADD_RESTRICTED",
        });
      }
    }
    const conv = await db.transaction(async (tx) => {
      const [created] = await tx.insert(conversations).values({ type: "group" }).returning();
      await tx.insert(conversationParticipants).values([
        {
          conversationId: created.id, userId: myUserId,
          name: myInfo?.name ?? "", handle: myInfo?.handle ?? "",
          initials: myInfo?.initials ?? "", color: myInfo?.color ?? "#8B5CF6",
          accountType: myInfo?.accountType ?? "buyer",
        },
        ...invitees.map((p) => ({
          conversationId: created.id, userId: p.userId, name: p.name, handle: p.handle,
          initials: p.initials, color: p.color, accountType: p.accountType,
        })),
      ]);
      return created;
    });
    const parts = await db.select().from(conversationParticipants).where(eq(conversationParticipants.conversationId, conv.id));
    return res.status(201).json(buildConversationView(conv, parts, myUserId));
  }

  if (!participant?.userId || typeof participant.userId !== "string") return res.status(400).json({ error: "participant.userId required" });
  // A 1:1 with yourself can't exist (one participant row per person); it used
  // to insert the conversation and then 500 on the duplicate participant.
  if (participant.userId === myUserId) return res.status(400).json({ error: "You can't start a conversation with yourself." });

  // ── Block check (both directions) ─────────────────────────────────────────
  const relation = await blockRelation(myUserId, participant.userId);
  if (relation === "blocked_by_me") {
    return res.status(403).json({ error: "You blocked this account. Unblock them to send a message.", code: "BLOCKED_BY_ME" });
  }
  if (relation !== "none") {
    return res.status(403).json({ error: "Unable to start this conversation.", code: "BLOCKED" });
  }

  const [recipient] = await db
    .select({ accountType: users.accountType })
    .from(users)
    .where(eq(users.clerkId, participant.userId))
    .limit(1);
  if (recipient?.accountType === "seller" || recipient?.accountType === "both") {
    const vacation = await getSellerVacationStatus(participant.userId);
    if (vacation.active) {
      return res.status(409).json({
        error: vacation.message,
        code: "SELLER_ON_VACATION",
        vacationUntil: vacation.until?.toISOString() ?? null,
      });
    }
  }

  // ── DM privacy: honour recipient's "who can message me" preference ────────
  const [recipientAge] = await db.select({ ageBand: users.ageBand }).from(users)
    .where(eq(users.clerkId, participant.userId)).limit(1);
  if (recipientAge?.ageBand === "13_17") {
    const [senderAge] = await db.select({ ageBand: users.ageBand }).from(users)
      .where(eq(users.clerkId, myUserId)).limit(1);
    if (senderAge?.ageBand !== "13_17" && !(await isFollowedBy(participant.userId, myUserId))) {
      return res.status(403).json({ code: "DM_RESTRICTED", error: "This user only accepts messages from adults they follow." });
    }
  }
  if (type === "buyer_to_buyer") {
    const [recipientUser] = await db
      .select({ dmPrivacy: users.dmPrivacy })
      .from(users)
      .where(eq(users.clerkId, participant.userId))
      .limit(1);

    if (recipientUser?.dmPrivacy === "followers_only") {
      // Sender must be someone the recipient follows — otherwise refuse outright.
      const recipientFollowsSender = await isFollowedBy(participant.userId, myUserId);
      if (!recipientFollowsSender) {
        return res.status(403).json({
          error:  "This user only accepts messages from people they follow.",
          code:   "DM_RESTRICTED",
        });
      }
    }
  }

  // ── Dedupe: find existing conversation between these two users ────────────
  const [myParts, theirParts] = await Promise.all([
    db.select({ conversationId: conversationParticipants.conversationId })
      .from(conversationParticipants)
      .where(eq(conversationParticipants.userId, myUserId)),
    db.select({ conversationId: conversationParticipants.conversationId })
      .from(conversationParticipants)
      .where(eq(conversationParticipants.userId, participant.userId)),
  ]);

  const mySet = new Set(myParts.map((p) => p.conversationId));
  const shared = theirParts.filter((p) => mySet.has(p.conversationId)).map((p) => p.conversationId);

  if (shared.length > 0) {
    const whereClause = contextOrderId
      ? and(inArray(conversations.id, shared), eq(conversations.type, type), eq(conversations.contextOrderId, contextOrderId))
      : and(inArray(conversations.id, shared), eq(conversations.type, type), sql`${conversations.contextOrderId} IS NULL`);

    const existing = await db.select().from(conversations).where(whereClause).limit(1);

    if (existing.length > 0) {
      // Re-opening a chat I deleted brings it back (history stays cleared).
      await db.update(conversationParticipants).set({ hiddenAt: null })
        .where(and(eq(conversationParticipants.conversationId, existing[0].id), eq(conversationParticipants.userId, myUserId)));
      const parts = await db.select().from(conversationParticipants)
        .where(eq(conversationParticipants.conversationId, existing[0].id));
      return res.json(buildConversationView(existing[0], parts, myUserId));
    }
  }

  // ── Determine if this is a message request ─────────────────────────────────
  // Same rule for every role pair (buyer<->buyer, buyer<->seller,
  // seller<->buyer, seller<->seller): lands in the recipient's main inbox if
  // the recipient already follows the sender, or the recipient is a seller
  // the sender has a real paid order with — otherwise it's a request. See
  // lib/conversationRouting.ts for the full rule and its reasoning.
  const isRequest = await shouldRouteToRequests(participant.userId, myUserId, recipient?.accountType);

  // ── Create new conversation ───────────────────────────────────────────────
  const [conv] = await db.insert(conversations).values({
    type,
    isRequest,
    requestedBy:        isRequest ? myUserId : null,
    contextOrderId:     contextOrderId    ?? null,
    contextOrderNumber: contextOrderNumber ?? null,
    contextOrderStatus: contextOrderStatus ?? null,
    contextProductId:   contextProductId   ?? null,
    contextProductName: contextProductName ?? null,
    contextSellerName:  contextSellerName  ?? null,
  }).returning();

  await db.insert(conversationParticipants).values([
    {
      conversationId: conv.id,
      userId:      myUserId,
      name:        myInfo?.name        ?? "",
      handle:      myInfo?.handle      ?? "",
      initials:    myInfo?.initials    ?? "",
      color:       myInfo?.color       ?? "#8B5CF6",
      accountType: myInfo?.accountType ?? "buyer",
    },
    {
      conversationId: conv.id,
      userId:      participant.userId,
      name:        participant.name,
      handle:      participant.handle,
      initials:    participant.initials,
      color:       participant.color,
      accountType: participant.accountType,
    },
  ]);

  const parts = await db.select().from(conversationParticipants)
    .where(eq(conversationParticipants.conversationId, conv.id));

  return res.status(201).json(buildConversationView(conv, parts, myUserId));
});

// ─── GET /api/conversations/:id ───────────────────────────────────────────────
router.get("/:id", async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  const { id } = req.params;

  const [isMember] = await db.select({ userId: conversationParticipants.userId })
    .from(conversationParticipants)
    .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, userId)))
    .limit(1);

  if (!isMember) return res.status(404).json({ error: "Conversation not found" });

  const [[conv], parts] = await Promise.all([
    db.select().from(conversations).where(eq(conversations.id, id)),
    db.select().from(conversationParticipants).where(eq(conversationParticipants.conversationId, id)),
  ]);

  if (!conv) return res.status(404).json({ error: "Conversation not found" });
  const counterpart = parts.find((p) => p.userId !== userId);
  const [relation, presence] = await Promise.all([
    counterpart ? blockRelation(userId, counterpart.userId) : Promise.resolve("none" as const),
    loadPresence([userId, ...parts.map((p) => p.userId)]).catch(() => undefined),
  ]);
  // Blocked either way: no activity status.
  const visiblePresence = relation === "none" ? presence : undefined;
  return res.json({
    ...buildConversationView(conv, parts, userId, undefined, visiblePresence),
    messaging: {
      // The composer is replaced with an unblock prompt / unavailable notice.
      blockedByMe: relation === "blocked_by_me" || relation === "mutual",
      unavailable: relation === "blocked_me" || relation === "mutual",
    },
  });
});

// ─── GET /api/conversations/:id/messages ─────────────────────────────────────
const lastSweepAt = new Map<string, number>();
const SWEEP_EVERY_MS = 60_000;

function sweepExpiredMessages(conversationId: string): void {
  const now = Date.now();
  if (now - (lastSweepAt.get(conversationId) ?? 0) < SWEEP_EVERY_MS) return;
  lastSweepAt.set(conversationId, now);
  if (lastSweepAt.size > 5_000) {
    for (const [key, at] of lastSweepAt) if (now - at > SWEEP_EVERY_MS) lastSweepAt.delete(key);
  }
  void db.delete(messages)
    .where(and(eq(messages.conversationId, conversationId), sql`${messages.disappearAt} IS NOT NULL AND ${messages.disappearAt} < now()`))
    .catch(() => { lastSweepAt.delete(conversationId); });
}

router.get("/:id/messages", async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  const { id } = req.params;
  // A missing, non-numeric or out-of-range limit used to reach SQL as
  // LIMIT NaN / a negative LIMIT (500); it is clamped to 1..100 instead.
  const parsedLimit = parseInt(String(req.query.limit ?? 50), 10);
  const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 100) : 50;
  const before = typeof req.query.before === "string" && req.query.before ? req.query.before : undefined;
  if (before !== undefined && Number.isNaN(new Date(before).getTime())) {
    return res.status(400).json({ error: "before must be a date", code: "VALIDATION_ERROR" });
  }
  // Search-in-chat (chat details > Search): when `q` is present this becomes
  // a search over this conversation's own message history only, not global
  // search — newest-first like the normal timeline, `before`/pagination
  // don't apply to a search result set.
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";

  const [isMember] = await db.select({ userId: conversationParticipants.userId, historyClearedAt: conversationParticipants.historyClearedAt })
    .from(conversationParticipants)
    .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, userId)))
    .limit(1);

  if (!isMember) return res.status(403).json({ error: "Not a participant" });

  // Delete-for-me cleared everything before this point for THIS viewer only.
  const afterCleared = isMember.historyClearedAt
    ? sql`${messages.createdAt} > ${isMember.historyClearedAt}`
    : undefined;

  // Disappearing messages: expired rows are hidden by the query itself, and the
  // hard delete (an opportunistic sweep in place of a cron job, see
  // docs/dm-flows.md) runs off the request path, at most once a minute per
  // conversation per instance. Reads used to wait on a DELETE every time.
  sweepExpiredMessages(id);
  // Unsent messages (DELETE …/messages/:id) are gone for everyone.
  const notExpired = and(
    sql`(${messages.disappearAt} IS NULL OR ${messages.disappearAt} >= now()) AND ${messages.deletedAt} IS NULL`,
    visibleToViewer(userId),
  );

  const whereClause = q
    // Search is literal: % and _ typed by the user are not wildcards.
    ? and(eq(messages.conversationId, id), notExpired, afterCleared, ilike(messages.body, `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`))
    : before
      ? and(eq(messages.conversationId, id), notExpired, afterCleared, sql`${messages.createdAt} < ${new Date(before)}`)
      : and(eq(messages.conversationId, id), notExpired, afterCleared);

  const msgs = await db.select().from(messages)
    .where(whereClause)
    .orderBy(desc(messages.createdAt))
    .limit(q ? Math.min(limit, 50) : limit);

  const parts = await db.select().from(conversationParticipants)
    .where(eq(conversationParticipants.conversationId, id));
  const reactionsByMessage = await loadReactionsByMessage(msgs.map((m) => m.id), parts);
  const replyPreviewById = await loadReplyPreviews(
    msgs.map((m) => m.replyToId).filter((v): v is string => !!v),
  );

  // Read receipts off (Settings > Privacy): whoever turned them off never
  // shows "Seen" on messages sent to them. Their own view is unaffected.
  const otherIds = parts.map((p) => p.userId).filter((pid) => pid !== userId);
  const receiptsHidden = otherIds.length > 0 && (await db
    .select({ id: users.clerkId })
    .from(users)
    .where(and(inArray(users.clerkId, otherIds), eq(users.readReceiptsEnabled, false)))
    .limit(1)).length > 0;
  const otherSettings = await getUserAppSettingsMany(otherIds);
  const othersShareReadReceipts = !receiptsHidden && [...otherSettings.values()].every(s => s.readReceipts);
  const adapted = msgs.reverse().map((m) => {
    const view = adaptMessage(
      m,
      reactionsByMessage.get(m.id) ?? [],
      m.replyToId ? replyPreviewById.get(m.replyToId) : undefined,
    );
    if (receiptsHidden && m.senderId === userId && view.status === "read") {
      view.status = "delivered";
      view.readAt = undefined;
    }
    return maskReadReceipt(view, userId, othersShareReadReceipts);
  });
  // Product cards (item 70): always show the CURRENT price/name/image, or an
  // honest "No longer available" state — never the stale value cached on the
  // message at send time. See lib/productAttachmentInfo.ts.
  await enrichProductAttachments(adapted);
  // Order cards (item 71): always show the CURRENT status/tracking, not the
  // value cached at send time — see lib/orderAttachmentInfo.ts.
  await enrichOrderAttachments(adapted);
  // Private DM media → short-lived signed URLs (participants only: checked above).
  await signDmMessageMedia(adapted);
  return res.json(adapted);
});

// ─── POST /api/conversations/:id/messages ────────────────────────────────────
router.post("/:id/messages", rateLimit("messaging"), validateBody(sendMessageBody), async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  const { id } = req.params as { id: string };
  const { text, attachment, attachments, replyToId } = req.body as {
    text: string;
    attachment?: any;
    attachments?: any[];
    replyToId?: string;
  };
  const clientMessageId = parseClientMessageId((req.body as { clientMessageId?: unknown }).clientMessageId);
  if (attachments !== undefined && !Array.isArray(attachments)) {
    return res.status(400).json({ error: "attachments must be an array." });
  }
  const attachmentItems = attachments ?? (attachment != null ? [attachment] : []);
  if (attachmentItems.length > 5) {
    return res.status(400).json({ error: "A message can include up to 5 attachments." });
  }
  const primaryAttachment = attachment ?? attachmentItems[0];

  // Require either text or an attachment
  if (!text?.trim() && attachmentItems.length === 0) return res.status(400).json({ error: "text or attachment required" });

  // ── Content moderation ───────────────────────────────────────────────────
  // Casual profanity passes freely; only genuinely harmful content is blocked.
  const modResult = text?.trim() ? moderateMessage(text) : { blocked: false };
  if (modResult.blocked) {
    return res.status(422).json({
      error:    modResult.reason ?? "Message was flagged by safety filters.",
      category: modResult.category,
      code:     "MODERATED",
    });
  }

  const restriction = await publishingRestriction(userId);
  if (restriction) return res.status(restriction.status).json(restriction.body);

  // ── Sender membership ────────────────────────────────────────────────────
  const [sender] = await db.select().from(conversationParticipants)
    .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, userId)))
    .limit(1);

  if (!sender) return res.status(403).json({ error: "Not a participant" });

  // ── Idempotent retry: this exact send was already stored (the response to
  // an earlier attempt was lost), so return that row instead of a duplicate.
  if (clientMessageId) {
    const existing = await findMessageByClientId(id, userId, clientMessageId);
    if (existing) return res.status(200).json(await adaptStoredMessage(existing));
  }

  // ── Request gate: the recipient of a pending request can't reply until
  // they accept it (server-side — a hidden composer alone isn't enough).
  // The original requester can still send follow-up messages while it's
  // pending; only the other side is gated.
  const [conv] = await db
    .select({ isRequest: conversations.isRequest, requestedBy: conversations.requestedBy })
    .from(conversations)
    .where(eq(conversations.id, id))
    .limit(1);
  if (conv?.isRequest && conv.requestedBy !== userId) {
    return res.status(403).json({ error: "Accept this request before replying.", code: "REQUEST_NOT_ACCEPTED" });
  }

  // ── Block check: any other participant has blocked this sender ────────────
  const otherParts = await db
    .select({ userId: conversationParticipants.userId })
    .from(conversationParticipants)
    .where(and(eq(conversationParticipants.conversationId, id), sql`user_id != ${userId}`));

  const otherIds = otherParts.map((p) => p.userId);
  if (otherIds.length > 0) {
    // Check if sender is blocked by any recipient
    const blockRows = await db
      .select({ blockerId: blocks.blockerId })
      .from(blocks)
      .where(and(inArray(blocks.blockerId, otherIds), eq(blocks.blockedId, userId)))
      .limit(1);

    if (blockRows.length > 0) {
      return res.status(403).json({ error: "Unable to send message.", code: "BLOCKED" });
    }

    // The sender blocked a recipient: they must unblock before messaging.
    const myBlockRows = await db
      .select({ blockedId: blocks.blockedId })
      .from(blocks)
      .where(and(eq(blocks.blockerId, userId), inArray(blocks.blockedId, otherIds)))
      .limit(1);
    if (myBlockRows.length > 0) {
      return res.status(403).json({ error: "You blocked this account. Unblock them to send a message.", code: "BLOCKED_BY_ME" });
    }

    // Privacy screen: "Who can reply to stories" (and the story's own reply setting).
    const storyReplyError = await storyReplyDenial(userId, attachmentItems);
    if (storyReplyError) return res.status(403).json({ error: storyReplyError, code: "STORY_REPLIES_RESTRICTED" });

    if (sender.accountType !== "seller") {
      const sellerRecipients = await db
        .select({ clerkId: users.clerkId })
        .from(users)
        .where(and(inArray(users.clerkId, otherIds), inArray(users.accountType, ["seller", "both"])));
      for (const recipient of sellerRecipients) {
        const vacation = await getSellerVacationStatus(recipient.clerkId);
        if (vacation.active) {
          return res.status(409).json({
            error: vacation.message,
            code: "SELLER_ON_VACATION",
            vacationUntil: vacation.until?.toISOString() ?? null,
          });
        }
      }
    }
  }

  // ── Attachment validation ────────────────────────────────────────────────
  // "image"/"video"/"voice" are plain media attachments (uri + meta only —
  // no cross-referenced record to check, unlike product/order below). They
  // were missing from this allowlist entirely, which meant every photo,
  // video and voice message sent through this route 400'd against a real
  // (non-preview) backend; fixed here as part of adding audio messages,
  // since the same gap blocked those too. See docs/dm-flows.md.
  for (const item of attachmentItems) {
    const type = (item as { type?: unknown } | null)?.type;
    if (typeof type !== "string" || !MESSAGE_ATTACHMENT_TYPES.includes(type)) {
      return res.status(400).json({ error: "Invalid attachment type." });
    }
  }

  const attachmentsToValidate = [...new Set([primaryAttachment, ...attachmentItems].filter((a) => a != null))];
  const dmMediaContext = dmMediaContextFromEnv();
  for (const item of attachmentsToValidate) {
    const att = item as {
      type?: string;
      title?: string;
      subtitle?: string;
      uri?: string;
      meta?: { productId?: string; orderId?: string; postId?: string };
    };
    const mediaCheck = validateMediaAttachment(att as any, dmMediaContext);
    if (!mediaCheck.ok) return res.status(400).json({ error: mediaCheck.error });
    // Store the canonical private object path, never a (expiring) signed URL.
    if (mediaCheck.uri !== undefined) att.uri = mediaCheck.uri;
    if (mediaCheck.photoUris !== undefined) (att as any).meta = { ...(att.meta ?? {}), photoUris: mediaCheck.photoUris };
    const allowedTypes = MESSAGE_ATTACHMENT_TYPES;
    if (!att.type || !allowedTypes.includes(att.type)) {
      return res.status(400).json({ error: "Invalid attachment type." });
    }

    if (att.type === "product") {
      // productId is required; the product must be active and owned either by the sender
      // (seller attaching their own product) or by another participant in the conversation
      // (buyer attaching the seller's product they are asking about).
      const pid = att.meta?.productId;
      if (!pid) return res.status(400).json({ error: "Attachment product requires meta.productId." });
      if (typeof pid !== "string" || !MESSAGE_ID_RE.test(pid)) return res.status(400).json({ error: "Attached product not found." });
      const [product] = await db
        .select({ id: products.id, ownerId: products.ownerId, status: products.status })
        .from(products)
        .where(eq(products.id, pid))
        .limit(1);
      if (!product) return res.status(400).json({ error: "Attached product not found." });
      // Any active product can be shared as a card (it is already public).
      const productDecision = decideProductShare({ product });
      if (!productDecision.ok) return res.status(productDecision.status).json({ error: productDecision.error });
    }

    if (att.type === "order") {
      // For order attachments, orderId must match the conversation's contextOrderId
      // and the conversation must belong to the sender
      const [conv] = await db
        .select({ contextOrderId: conversations.contextOrderId })
        .from(conversations)
        .where(eq(conversations.id, id))
        .limit(1);
      const orderId = att.meta?.orderId ?? conv?.contextOrderId ?? null;
      if (!orderId) return res.status(400).json({ error: "No order linked to this conversation." });
      if (typeof orderId !== "string" || !MESSAGE_ID_RE.test(orderId)) return res.status(400).json({ error: "Attached order not found." });
      const [order] = await db
        .select({ id: orders.id, ownerId: orders.ownerId, buyerId: orders.buyerId })
        .from(orders)
        .where(eq(orders.id, orderId))
        .limit(1);
      if (!order) return res.status(400).json({ error: "Attached order not found." });
      const orderDecision = decideOrderShare({ order, senderId: userId, otherParticipantIds: otherIds });
      if (!orderDecision.ok) return res.status(orderDecision.status).json({ error: orderDecision.error });
      // Normalize meta to include the validated orderId
      (att as any).meta = { ...((att as any).meta ?? {}), orderId };
    }

    if (att.type === "post") {
      const postId = att.meta?.postId;
      if (!postId) return res.status(400).json({ error: "Attachment post requires meta.postId." });
      if (typeof postId !== "string" || !MESSAGE_ID_RE.test(postId)) return res.status(400).json({ error: "Attached post not found." });
      const [post] = await db
        .select({
          id: posts.id, userId: posts.userId, postStatus: posts.postStatus,
          moderationStatus: posts.moderationStatus, visibility: posts.visibility,
        })
        .from(posts)
        .where(eq(posts.id, postId))
        .limit(1);
      if (!post) return res.status(400).json({ error: "Attached post not found." });
      // Sharing a public post to anyone you can message (Instagram's "Send
      // to" — the share sheet's friends row) is allowed; it used to 403 in
      // every friend DM ("Could not share this post").
      const [publicPost] = post.userId === userId ? [post] : await db
        .select({ id: posts.id })
        .from(posts)
        .where(and(eq(posts.id, postId), publicPostCondition()))
        .limit(1);
      if (post.userId !== userId && !publicPost) {
        const [conversation] = await db
          .select({ type: conversations.type })
          .from(conversations)
          .where(eq(conversations.id, id))
          .limit(1);
        const isSellerConversation = conversation?.type === "buyer_to_seller"
          || conversation?.type === "buyer_to_seller_product"
          || conversation?.type === "buyer_to_seller_order";
        if (!isSellerConversation || !otherIds.includes(post.userId)) {
          return res.status(403).json({ error: "You can only attach posts from this conversation's seller." });
        }
      }
      (att as any).meta = { ...((att as any).meta ?? {}), postId };
    }
  }

  const bodyText = text?.trim() ?? "";
  const previewText = getMessagePreview(bodyText, primaryAttachment, attachmentItems) ?? "Attachment";

  // Swipe-to-reply: only accept a replyToId that actually names a message in
  // THIS conversation — silently drop anything else (wrong thread, deleted,
  // spoofed) rather than surfacing a confusing quote or a 400 for a client
  // race (e.g. the quoted message got deleted between swipe and send).
  let validReplyToId: string | null = null;
  // Not a uuid → it can't name a message (and would fail the uuid cast).
  if (typeof replyToId === "string" && MESSAGE_ID_RE.test(replyToId)) {
    const [original] = await db.select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.id, replyToId), eq(messages.conversationId, id)))
      .limit(1);
    validReplyToId = original ? replyToId : null;
  }

  const [msg] = await db.insert(messages).values({
    conversationId: id,
    senderId:       userId,
    senderName:     sender.name,
    senderInitials: sender.initials,
    senderColor:    sender.color,
    body:           bodyText,
    attachment:     primaryAttachment ?? null,
    attachments:    attachmentItems,
    replyToId:      validReplyToId,
    status:         "sent",
    deliveredAt:    new Date(),
    clientMessageId,
  }).onConflictDoNothing().returning();

  // Two attempts of the same send raced past the lookup above; the other one
  // won the unique index, so answer with its row and skip the side effects.
  if (!msg) {
    const existing = clientMessageId ? await findMessageByClientId(id, userId, clientMessageId) : undefined;
    if (existing) return res.status(200).json(await adaptStoredMessage(existing));
    return res.status(500).json({ error: "Message not sent." });
  }

  // Update conversation preview + increment other participants' unread
  await Promise.all([
    db.update(conversations)
      .set({ lastMessage: previewText.slice(0, 100), lastMessageAt: new Date(), updatedAt: new Date() })
      .where(eq(conversations.id, id)),
    // A new message also brings an archived chat back to the recipient's
    // main inbox (Instagram-style), so archiving never buries a reply.
    db.update(conversationParticipants)
      .set({ unreadCount: sql`unread_count + 1`, archivedAt: null })
      .where(and(eq(conversationParticipants.conversationId, id), sql`user_id != ${userId}`)),
    // A new message brings a deleted-for-me chat back (with only new history).
    db.update(conversationParticipants)
      .set({ hiddenAt: null })
      .where(and(eq(conversationParticipants.conversationId, id), sql`${conversationParticipants.hiddenAt} IS NOT NULL`)),
  ]);
  emitToUsers([userId, ...otherIds], { type: "conversation.updated", conversationId: id, reason: "message" });

  // Seller away auto-reply (non-critical). Awaited so the reply is already
  // persisted when the sender's client next polls; errors never fail the send.
  // This route only handles human sends, and the auto-reply is inserted
  // directly (never through here), so it cannot loop.
  await maybeSendAwayAutoReply({ conversationId: id, senderId: userId, otherIds }).catch(() => undefined);

  // Notify each recipient of the new message (non-critical, fire-and-forget).
  // Chat details > Mute: a recipient who muted this conversation gets no
  // notification for it — this is the actual notification-suppression half
  // of "Mute", not just a cosmetic toggle.
  if (otherIds.length > 0) {
    (async () => {
      try {
        const [conv] = await db.select({ type: conversations.type })
          .from(conversations).where(eq(conversations.id, id)).limit(1);
        const recipientRows = await db.select({ userId: conversationParticipants.userId, mutedUntil: conversationParticipants.mutedUntil })
          .from(conversationParticipants)
          .where(and(eq(conversationParticipants.conversationId, id), inArray(conversationParticipants.userId, otherIds)));
        const now = Date.now();
        const mutedIds = new Set(
          recipientRows
            .filter((r: { userId: string; mutedUntil: Date | null }) => r.mutedUntil && r.mutedUntil.getTime() > now)
            .map((r: { userId: string; mutedUntil: Date | null }) => r.userId),
        );
        // Account-level Mute (Social > Mute account) also silences their DMs.
        const accountMuters = await db.select({ userId: accountMutes.userId }).from(accountMutes)
          .where(and(inArray(accountMutes.userId, otherIds), eq(accountMutes.mutedUserId, userId), eq(accountMutes.muteMessages, true)));
        for (const row of accountMuters) mutedIds.add(row.userId);
        // Map conversation type to the notification type the mobile client expects
        const notifType = conv?.type === "buyer_to_buyer" ? "new_friend_message" : "new_order_message";
        for (const recipientId of otherIds) {
          if (mutedIds.has(recipientId)) continue;
          await publishNotification({
            userId:        recipientId,
            category:      "messages",
            type:          notifType,
            title:         `${sender.name || "Someone"} sent a message`,
            body:          previewText.slice(0, 100),
            // The sender, so Activity's block filter and "see less" actor
            // mutes apply to message notifications like every other row.
            actorId:       userId,
            actorName:     sender.name,
            actorHandle:   sender.handle,
            actorInitials: sender.initials,
            actorColor:    sender.color,
            targetId:      id,
            targetType:    "conversation",
          });
        }
      } catch { /* non-critical */ }
    })();
  }

  const adapted = await adaptStoredMessage(msg);
  emitToUsers([userId, ...otherIds], { type: "message.created", conversationId: id, message: adapted as unknown as Record<string, unknown> });
  emitToUsers(otherIds, { type: "badges.changed" });
  return res.status(201).json(adapted);
});

async function findMessageByClientId(conversationId: string, senderId: string, clientMessageId: string) {
  const [row] = await db.select().from(messages)
    .where(and(
      eq(messages.conversationId, conversationId),
      eq(messages.senderId, senderId),
      eq(messages.clientMessageId, clientMessageId),
    ))
    .limit(1);
  return row;
}

/** A just-sent (or idempotently replayed) message in the same response shape as GET /:id/messages. */
async function adaptStoredMessage(msg: typeof messages.$inferSelect) {
  const replyPreview = msg.replyToId
    ? (await loadReplyPreviews([msg.replyToId])).get(msg.replyToId)
    : undefined;
  const adapted = adaptMessage(msg, [], replyPreview);
  await enrichProductAttachments([adapted]);
  await enrichOrderAttachments([adapted]);
  await signDmMessageMedia([adapted]);
  return adapted;
}

// ─── PUT /api/conversations/:id/messages/:messageId/reactions ────────────────
// Upserts the caller's reaction on a message — a user has at most one active
// reaction per message; re-reacting replaces it.
router.put("/:id/messages/:messageId/reactions", validateBody(reactionBody), async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  const { id, messageId } = req.params;
  const { reactionType } = req.body as { reactionType?: string };

  if (!reactionType || !REACTION_TYPES.includes(reactionType as ReactionType)) {
    return res.status(400).json({ error: `reactionType must be one of: ${REACTION_TYPES.join(", ")}` });
  }
  if (!MESSAGE_ID_RE.test(messageId)) return res.status(404).json({ error: "Message not found" });

  const [membership] = await db.select().from(conversationParticipants)
    .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, userId)))
    .limit(1);
  if (!membership) return res.status(403).json({ error: "Not a participant" });

  const [message] = await db.select().from(messages)
    .where(and(eq(messages.id, messageId), eq(messages.conversationId, id)))
    .limit(1);
  if (!message) return res.status(404).json({ error: "Message not found" });

  const [reaction] = await db.insert(messageReactions)
    .values({ messageId, userId, reactionType })
    .onConflictDoUpdate({
      target: [messageReactions.messageId, messageReactions.userId],
      set: { reactionType, createdAt: new Date() },
    })
    .returning();

  // Notify the message's sender (never yourself) — fire-and-forget.
  if (message.senderId !== userId) {
    (async () => {
      try {
        await publishNotification({
          userId:        message.senderId,
          category:      "messages",
          type:          "message_reaction",
          title:         `${membership.name || "Someone"} reacted to your message`,
          body:          message.moderationStatus === "removed" ? undefined : message.body?.slice(0, 100),
          actorName:     membership.name,
          actorHandle:   membership.handle,
          actorInitials: membership.initials,
          actorColor:    membership.color,
          targetId:      id,
          targetType:    "conversation",
        });
      } catch { /* non-critical */ }
    })();
  }

  emitToUsers(await conversationMemberIds(id), { type: "conversation.updated", conversationId: id, reason: "reaction" });
  return res.status(200).json({
    userId:       reaction.userId,
    userName:     membership.name,
    reactionType: reaction.reactionType,
    createdAt:    reaction.createdAt?.toISOString() ?? new Date().toISOString(),
  });
});

// ─── DELETE /api/conversations/:id/messages/:messageId/reactions ─────────────
router.delete("/:id/messages/:messageId/reactions", async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  const { id, messageId } = req.params;

  const [isMember] = await db.select({ userId: conversationParticipants.userId })
    .from(conversationParticipants)
    .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, userId)))
    .limit(1);
  if (!isMember) return res.status(403).json({ error: "Not a participant" });

  if (!MESSAGE_ID_RE.test(messageId)) return res.status(404).json({ error: "Message not found" });
  const [message] = await db.select({ id: messages.id }).from(messages)
    .where(and(eq(messages.id, messageId), eq(messages.conversationId, id)))
    .limit(1);
  if (!message) return res.status(404).json({ error: "Message not found" });

  await db.delete(messageReactions)
    .where(and(eq(messageReactions.messageId, messageId), eq(messageReactions.userId, userId)));

  emitToUsers(await conversationMemberIds(id), { type: "conversation.updated", conversationId: id, reason: "reaction" });
  return res.json({ ok: true });
});

// ─── DELETE /api/conversations/:id/messages/:messageId ───────────────────────
// Unsend (polish #166), Instagram's long-press "Unsend": the sender can take
// a message back for everyone within UNSEND_WINDOW_MS of sending it. The row
// is kept (deletedAt/deletedBy) for moderation and reports, but no reader
// ever gets it again; if it was the latest message the inbox preview falls
// back to the one before it.
export const UNSEND_WINDOW_MS = 10 * 60_000;

router.delete("/:id/messages/:messageId", rateLimit("messaging"), async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  const { id, messageId } = req.params as { id: string; messageId: string };
  if (!/^[0-9a-f-]{36}$/i.test(messageId)) return res.status(404).json({ error: "Message not found" });

  const [msg] = await db.select({
    id: messages.id, senderId: messages.senderId, createdAt: messages.createdAt, deletedAt: messages.deletedAt,
  })
    .from(messages)
    .where(and(eq(messages.id, messageId), eq(messages.conversationId, id)))
    .limit(1);
  if (!msg) return res.status(404).json({ error: "Message not found" });
  if (msg.senderId !== userId) return res.status(403).json({ error: "You can only unsend your own messages." });
  if (msg.deletedAt) return res.json({ ok: true, unsent: true });
  if (Date.now() - new Date(msg.createdAt!).getTime() > UNSEND_WINDOW_MS) {
    return res.status(409).json({ error: "Messages can only be unsent within 10 minutes.", code: "UNSEND_WINDOW_PASSED" });
  }

  await db.update(messages)
    .set({ deletedAt: new Date(), deletedBy: userId })
    .where(eq(messages.id, messageId));

  // Keep the inbox preview honest: point it at the newest message still there.
  const [latest] = await db.select({ body: messages.body, attachment: messages.attachment, createdAt: messages.createdAt })
    .from(messages)
    .where(and(eq(messages.conversationId, id), sql`${messages.deletedAt} IS NULL`))
    .orderBy(desc(messages.createdAt))
    .limit(1);
  const [conv] = await db.select({ lastMessageAt: conversations.lastMessageAt })
    .from(conversations).where(eq(conversations.id, id)).limit(1);
  if (conv?.lastMessageAt && new Date(conv.lastMessageAt).getTime() <= new Date(msg.createdAt!).getTime() + 1000) {
    const attachmentType = (latest?.attachment as { type?: string } | null)?.type;
    await db.update(conversations)
      .set({
        lastMessage: latest ? (latest.body?.trim() || (attachmentType ? `Sent a ${attachmentType}` : "")).slice(0, 100) : "",
        lastMessageAt: latest?.createdAt ?? conv.lastMessageAt,
      })
      .where(eq(conversations.id, id));
  }
  return res.json({ ok: true, unsent: true });
});

// ─── PATCH /api/conversations/:id/read ───────────────────────────────────────
router.patch("/:id/read", async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  const { id } = req.params;

  const [isMember] = await db.select({ userId: conversationParticipants.userId })
    .from(conversationParticipants)
    .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, userId)))
    .limit(1);
  if (!isMember) return res.status(404).json({ error: "Conversation not found" });

  const [conv] = await db.select({ disappearingEnabled: conversations.disappearingEnabled })
    .from(conversations).where(eq(conversations.id, id)).limit(1);

  const readAt = new Date();
  // Disappearing messages: once a message has been seen (read), it disappears
  // 24h later — matching Instagram's own copy — set here rather than waited
  // on a cron job; see the sweep in GET /:id/messages.
  const disappearAt = conv?.disappearingEnabled ? new Date(Date.now() + 24 * 60 * 60 * 1000) : null;
  // Read receipts off (Privacy screen): my own unread state still clears, but
  // senders never see "Seen" (messages keep their sent/delivered status).
  const receipts = await sharesReadReceipts(userId);
  await Promise.all([
    db.update(conversationParticipants)
      .set({ unreadCount: 0, lastReadAt: readAt })
      .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, userId))),
    receipts ? db.update(messages)
      .set({ status: "read", readAt, ...(disappearAt ? { disappearAt } : {}) })
      .where(and(eq(messages.conversationId, id), sql`${messages.senderId} != ${userId}`, sql`${messages.readAt} IS NULL`))
      : disappearAt
        ? db.update(messages).set({ disappearAt })
          .where(and(eq(messages.conversationId, id), sql`${messages.senderId} != ${userId}`, sql`${messages.readAt} IS NULL`, sql`${messages.disappearAt} IS NULL`))
        : Promise.resolve(),
    // This thread's "New message" Activity rows are read too — the badge
    // adds feed rows to conversation unread counts, so leaving them unread
    // double-counted every message and kept the badge up after reading.
    db.update(notificationsFeed)
      .set({ isRead: true })
      .where(and(
        eq(notificationsFeed.userId, userId),
        eq(notificationsFeed.targetType, "conversation"),
        eq(notificationsFeed.targetId, id),
        eq(notificationsFeed.isRead, false),
      )),
  ]);

  // The sender's ticks flip to "Seen" now, not on their next poll.
  const readers = await db.select({ userId: conversationParticipants.userId }).from(conversationParticipants)
    .where(eq(conversationParticipants.conversationId, id));
  emitToUsers(readers.map((r) => r.userId), { type: "conversation.updated", conversationId: id, reason: "read" });
  emitUserEvents([userId], { type: "activity.updated" });

  // Realtime read receipt for the other side; my own badge moved everywhere I'm signed in.
  const memberIds = await conversationMemberIds(id);
  emitToUsers(memberIds.filter((m) => m !== userId), { type: "message.read", conversationId: id, readerId: userId, readAt: readAt.toISOString() });
  emitToUsers([userId], { type: "badges.changed" });
  return res.json({ ok: true });
});

// ─── PATCH /api/conversations/:id/typing ─────────────────────────────────────
// Real-time "X is typing…" (migration 102). Body: { typing: boolean }. The
// client calls this with `typing: true` while the composer has text (re-sent
// every few seconds so the window keeps sliding forward) and `typing: false`
// immediately on send/clear/blur. No websocket layer exists, so the other
// side picks this up on its own light poll of the conversation — see
// otherTyping in buildConversationView above.
router.patch("/:id/typing", rateLimit("mutation"), validateBody(typingBody), async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  const { id } = req.params as { id: string };
  const typing = req.body?.typing === true;

  const [isMember] = await db.select({ userId: conversationParticipants.userId })
    .from(conversationParticipants)
    .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, userId)))
    .limit(1);
  if (!isMember) return res.status(404).json({ error: "Conversation not found" });

  // A short window (a couple of poll cycles) — long enough that a normal
  // typing cadence looks continuous, short enough that a client that never
  // clears it (crash, background) doesn't leave a stale "typing…" showing.
  // Activity status off (Privacy screen): never broadcast "typing…".
  const typingUntil = typing && (await sharesActivityStatus(userId)) ? new Date(Date.now() + 8000) : null;
  await db.update(conversationParticipants)
    .set({ typingUntil })
    .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, userId)));

  const others = await db.select({ userId: conversationParticipants.userId }).from(conversationParticipants)
    .where(and(eq(conversationParticipants.conversationId, id), sql`user_id != ${userId}`));
  emitToUsers(others.map((o) => o.userId), { type: "conversation.updated", conversationId: id, reason: "typing" });

  const memberIds = await conversationMemberIds(id);
  emitToUsers(memberIds.filter((m) => m !== userId), { type: "typing", conversationId: id, userId, typing });
  return res.json({ ok: true });
});

// A far-future sentinel for "Until I turn it back on" (never auto-expires in
// practice) — avoids a second boolean column for one extra mute option.
const MUTE_FOREVER = new Date("9999-12-31T00:00:00.000Z");

// ─── PATCH /api/conversations/:id/mute ───────────────────────────────────────
// Chat details > Mute and the inbox swipe "Mute". One handler (there used to
// be two on this path; Express only ever ran the first, which 400'd the
// app's { durationMinutes } body). Body, either shape:
//   { durationMinutes: n > 0 }  → muted for n minutes
//   { durationMinutes: -1 }     → muted "Until I turn it back on"
//   { durationMinutes: null|0 } → unmuted
//   { muted: true|false }       → muted until turned back on / unmuted
export function resolveMuteUntil(body: unknown, now = Date.now()): { ok: true; until: Date | null } | { ok: false } {
  const b = (body ?? {}) as { durationMinutes?: unknown; muted?: unknown };
  if (typeof b.muted === "boolean") return { ok: true, until: b.muted ? MUTE_FOREVER : null };
  const d = b.durationMinutes;
  if (d === undefined || d === null || d === 0) return { ok: true, until: null };
  if (d === -1) return { ok: true, until: MUTE_FOREVER };
  if (typeof d === "number" && Number.isInteger(d) && d > 0 && d <= 60 * 24 * 366) {
    return { ok: true, until: new Date(now + d * 60_000) };
  }
  return { ok: false };
}

router.patch("/:id/mute", async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  const { id } = req.params;
  const parsed = resolveMuteUntil(req.body);
  if (!parsed.ok) {
    return res.status(400).json({ error: "durationMinutes must be a positive whole number, -1, or null" });
  }

  const [isMember] = await db.select({ userId: conversationParticipants.userId })
    .from(conversationParticipants)
    .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, userId)))
    .limit(1);
  if (!isMember) return res.status(404).json({ error: "Conversation not found" });

  const mutedUntil = parsed.until;
  await db.update(conversationParticipants)
    .set({ mutedUntil, isMuted: mutedUntil === MUTE_FOREVER })
    .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, userId)));

  return res.json({ ok: true, muted: mutedUntil !== null, mutedUntil: mutedUntil?.toISOString() ?? null });
});

// ─── PATCH /api/conversations/:id/pin ────────────────────────────────────────
// Inbox swipe-row > Pin (item 62). Body: { pinned: boolean }. Sets/clears
// pinnedAt on the current user's own conversation_participants row — the
// same per-membership pattern as mute above, so pinning one side of a
// conversation never affects the other participant's inbox.
router.patch("/:id/pin", validateBody(pinBody), async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  const { id } = req.params;
  const { pinned } = req.body as { pinned?: boolean };

  const [isMember] = await db.select({ userId: conversationParticipants.userId })
    .from(conversationParticipants)
    .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, userId)))
    .limit(1);
  if (!isMember) return res.status(404).json({ error: "Conversation not found" });

  const pinnedAt = pinned ? new Date() : null;

  await db.update(conversationParticipants)
    .set({ pinnedAt })
    .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, userId)));

  return res.json({ ok: true, pinnedAt: pinnedAt?.toISOString() ?? null });
});

// ─── PATCH /api/conversations/:id/archive ────────────────────────────────────
// Inbox long-press > Archive / the Archived filter's Unarchive. Body:
// { archived: boolean }. Per-membership like pin above — the other
// participant's inbox is untouched. A new incoming message clears it.
router.patch("/:id/archive", async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  const { id } = req.params;
  const archived = (req.body as { archived?: unknown } | undefined)?.archived;
  if (typeof archived !== "boolean") {
    return res.status(400).json({ error: "archived must be a boolean" });
  }

  const [isMember] = await db.select({ userId: conversationParticipants.userId })
    .from(conversationParticipants)
    .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, userId)))
    .limit(1);
  if (!isMember) return res.status(404).json({ error: "Conversation not found" });

  const archivedAt = archived ? new Date() : null;
  await db.update(conversationParticipants)
    .set({ archivedAt })
    .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, userId)));

  return res.json({ ok: true, isArchived: archived, archivedAt: archivedAt?.toISOString() ?? null });
});

// ─── DELETE /api/conversations/:id/for-me ────────────────────────────────────
// Inbox swipe > Delete: delete the chat for ME only. It leaves my inbox and
// every message up to now is hidden for me; the other participant keeps the
// whole thread. If they message again, the chat comes back with only the
// newer messages. (DELETE /:id below is the request-decline hard delete.)
router.delete("/:id/for-me", async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  const { id } = req.params;

  const [isMember] = await db.select({ userId: conversationParticipants.userId })
    .from(conversationParticipants)
    .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, userId)))
    .limit(1);
  if (!isMember) return res.status(404).json({ error: "Conversation not found" });

  const hiddenAt = new Date();
  await db.update(conversationParticipants)
    .set({ hiddenAt, historyClearedAt: hiddenAt, unreadCount: 0, archivedAt: null, pinnedAt: null })
    .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, userId)));

  return res.json({ ok: true, hiddenAt: hiddenAt.toISOString() });
});

// ─── DELETE /api/conversations/:id/messages/:messageId/for-me ────────────────
// Message long-press > "Delete for me". Hides one message from my copy of
// the thread only; it stays for everyone else. Idempotent.
router.delete("/:id/messages/:messageId/for-me", async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  const { id, messageId } = req.params;

  const [isMember] = await db.select({ userId: conversationParticipants.userId })
    .from(conversationParticipants)
    .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, userId)))
    .limit(1);
  if (!isMember) return res.status(403).json({ error: "Not a participant" });

  if (!MESSAGE_ID_RE.test(messageId)) return res.status(404).json({ error: "Message not found" });
  const [msg] = await db.select({ id: messages.id }).from(messages)
    .where(and(eq(messages.id, messageId), eq(messages.conversationId, id)))
    .limit(1);
  if (!msg) return res.status(404).json({ error: "Message not found" });

  await db.insert(messageHidden).values({ messageId, userId }).onConflictDoNothing();
  return res.json({ ok: true });
});

// ─── PATCH /api/conversations/:id/nickname ───────────────────────────────────
// Chat details > Nicknames. Body: { targetUserId: string, nickname: string }.
// An empty/whitespace-only nickname clears it back to the real name.
router.patch("/:id/nickname", validateBody(nicknameBody), async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  const { id } = req.params;
  const { targetUserId, nickname } = req.body as { targetUserId?: string; nickname?: string };
  if (!targetUserId || typeof targetUserId !== "string") {
    return res.status(400).json({ error: "targetUserId is required" });
  }

  const [isMember] = await db.select({ userId: conversationParticipants.userId })
    .from(conversationParticipants)
    .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, userId)))
    .limit(1);
  if (!isMember) return res.status(404).json({ error: "Conversation not found" });

  const targetIsMember = await db.select({ userId: conversationParticipants.userId })
    .from(conversationParticipants)
    .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, targetUserId)))
    .limit(1);
  if (!targetIsMember.length) return res.status(400).json({ error: "Not a participant in this conversation" });

  const [conv] = await db.select({ nicknames: conversations.nicknames })
    .from(conversations)
    .where(eq(conversations.id, id))
    .limit(1);
  if (!conv) return res.status(404).json({ error: "Conversation not found" });

  const key = `${userId}:${targetUserId}`;
  const nicknames: Record<string, string> = { ...(conv.nicknames as Record<string, string> | null ?? {}) };
  const trimmed = (nickname ?? "").trim();
  if (trimmed) nicknames[key] = trimmed.slice(0, 60);
  else delete nicknames[key];

  await db.update(conversations).set({ nicknames }).where(eq(conversations.id, id));

  return res.json({ ok: true, nickname: nicknames[key] ?? null });
});

// Kept in sync with mobile's lib/conversationThemes.ts CONVERSATION_THEMES ids.
const THEME_IDS = ["runway", "denim", "satin", "noir", "chrome", "linen", "street", "archive"] as const;

async function insertSystemMessage(conversationId: string, actorId: string, title: string, meta: Record<string, string>) {
  const [msg] = await db.insert(messages).values({
    conversationId,
    senderId: actorId,
    senderName: "",
    senderInitials: "",
    senderColor: "#000000",
    body: "",
    attachment: { type: "system", title, meta: { actorId, ...meta } },
    status: "sent",
    deliveredAt: new Date(),
  }).returning();
  await db.update(conversations)
    .set({ lastMessage: "Chat settings changed", lastMessageAt: new Date(), updatedAt: new Date() })
    .where(eq(conversations.id, conversationId));
  // Theme / disappearing changes are conversation-level: the other side sees
  // the system line and the new setting right away.
  emitToUsers(await conversationMemberIds(conversationId), { type: "conversation.updated", conversationId, reason: "settings" });
  return msg;
}

// ─── PATCH /api/conversations/:id/theme ──────────────────────────────────────
// Chat details > Theme. Body: { themeId: string | null }. null resets to the
// app's default monochrome look. Posts a system line into the thread —
// "You changed the theme to [Name]. Change" — visible to both participants,
// since the theme itself is a conversation-level property, not per-user.
router.patch("/:id/theme", validateBody(themeBody), async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  const { id } = req.params;
  const { themeId } = req.body as { themeId?: string | null };
  if (themeId != null && !THEME_IDS.includes(themeId as any)) {
    return res.status(400).json({ error: `themeId must be one of: ${THEME_IDS.join(", ")}, or null.` });
  }

  const [isMember] = await db.select({ userId: conversationParticipants.userId })
    .from(conversationParticipants)
    .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, userId)))
    .limit(1);
  if (!isMember) return res.status(404).json({ error: "Conversation not found" });

  await db.update(conversations).set({ themeId: themeId ?? null }).where(eq(conversations.id, id));
  const msg = await insertSystemMessage(id, userId, "theme_changed", { themeId: themeId ?? "" });

  return res.json({ ok: true, themeId: themeId ?? null, message: adaptMessage(msg) });
});

// ─── PATCH /api/conversations/:id/disappearing ───────────────────────────────
// Chat details > Disappearing messages. Body: { enabled: boolean }. Posts the
// matching system line ("You turned on/off disappearing messages. Change").
router.patch("/:id/disappearing", validateBody(disappearingBody), async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  const { id } = req.params;
  const { enabled } = req.body as { enabled?: boolean };

  const [isMember] = await db.select({ userId: conversationParticipants.userId })
    .from(conversationParticipants)
    .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, userId)))
    .limit(1);
  if (!isMember) return res.status(404).json({ error: "Conversation not found" });

  await db.update(conversations).set({ disappearingEnabled: !!enabled }).where(eq(conversations.id, id));
  const msg = await insertSystemMessage(id, userId, enabled ? "disappearing_on" : "disappearing_off", {});

  return res.json({ ok: true, disappearingEnabled: !!enabled, message: adaptMessage(msg) });
});

// ─── PATCH /api/conversations/:id/accept — accept a message request ───────────
// Only the recipient (non-requester participant) may accept.
router.patch("/:id/accept", async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  const { id } = req.params;

  const [isMember] = await db.select({ userId: conversationParticipants.userId })
    .from(conversationParticipants)
    .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, userId)))
    .limit(1);

  if (!isMember) return res.status(404).json({ error: "Conversation not found" });

  const [conv] = await db.select().from(conversations).where(eq(conversations.id, id)).limit(1);
  if (!conv) return res.status(404).json({ error: "Conversation not found" });

  // Only the recipient (not the requester) can accept
  if (conv.requestedBy === userId) {
    return res.status(403).json({ error: "Only the recipient can accept a message request." });
  }

  await db.update(conversations)
    .set({ isRequest: false, requestedBy: null, updatedAt: new Date() })
    .where(eq(conversations.id, id));

  const parts = await db.select().from(conversationParticipants)
    .where(eq(conversationParticipants.conversationId, id));
  const [updated] = await db.select().from(conversations).where(eq(conversations.id, id)).limit(1);

  emitToUsers(parts.map((p) => p.userId), { type: "conversation.updated", conversationId: id, reason: "accepted" });
  return res.json(buildConversationView(updated, parts, userId));
});

// ─── POST /api/conversations/upload-media ────────────────────────────────────
// Accept a base64-encoded image/video/audio and store it in object storage.
// The object is stored PRIVATE at /objects/messaging/<uid>/<uuid>.<ext> (never
// made public). Returns { url, objectPath }: `url` is a short-lived signed URL
// the client can display right away and send back as the attachment uri (the
// message route normalizes it to `objectPath` before storing); every read
// path re-signs it for participants only.
//
// mimeType and extension are attacker-controlled input: the extension is
// never taken from the request (it previously allowed arbitrary characters,
// including "/", into the generated object key) and the content-type is
// restricted to a fixed allowlist of media types this feature supports.
const UPLOAD_MEDIA_BASE64_RE = /^[A-Za-z0-9+/]+=*$/;

router.post("/upload-media", async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  const { data, mimeType = "image/jpeg", uploadId } = req.body ?? {};

  if (!(process.env.PRIVATE_OBJECT_DIR ?? "").trim()) {
    return res.status(503).json({ error: "Object storage not configured" });
  }

  let buffer: Buffer;
  let normalizedMimeType: string;
  if (typeof uploadId === "string" && uploadId) {
    // Large media (videos) arrive as a completed resumable upload session
    // instead of an in-memory base64 string (lib/uploadSessions.ts).
    const read = await readUploadSession(req, res, uploadId, { allowedTypes: UPLOAD_SESSION_TYPES, maxBytes: 60 * 1024 * 1024 });
    if (!read.ok) return res.status(read.status).json({ error: read.error });
    buffer = read.buffer;
    normalizedMimeType = read.contentType;
  } else {
    if (!data || typeof data !== "string") {
      return res.status(400).json({ error: "data (base64) is required" });
    }

    // Strip data-URL prefix if present
    let base64 = data;
    const dataUrlMatch = /^data:([^;]+);base64,(.+)$/.exec(data);
    if (dataUrlMatch) base64 = dataUrlMatch[2];

    // 80 MB safety cap (base64 is ~4/3 × raw size)
    if (base64.length > 80 * 1024 * 1024) {
      return res.status(413).json({ error: "File too large (max ~60 MB)" });
    }
    if (!UPLOAD_MEDIA_BASE64_RE.test(base64)) {
      return res.status(400).json({ error: "data must be base64-encoded" });
    }

    normalizedMimeType = typeof mimeType === "string" ? mimeType.toLowerCase() : "";
    buffer = Buffer.from(base64, "base64");
  }
  const check = checkUpload(normalizedMimeType, buffer);
  if (!check.ok) return res.status(check.status).json({ error: check.error });
  const ext = check.ext;

  const { randomUUID } = await import("crypto");
  const objectPath = `${DM_MEDIA_OBJECT_PREFIX}${userId}/${randomUUID()}.${ext}`;

  let stored = false;
  try {
    const { ObjectStorageService } = await import("../lib/objectStorage");
    const objectStorage = new ObjectStorageService();
    const raw = buffer;

    // Automatic screening (off when the AI integration env is missing). A DM
    // has no held state, so flagged media is refused; an outage of the
    // screening provider never blocks messaging.
    if (normalizedMimeType.startsWith("image/") || normalizedMimeType.startsWith("video/")) {
      const { screenImageBuffer, screenVideo, MEDIA_REJECTED_MESSAGE } = await import("../lib/mediaModeration");
      const verdict = normalizedMimeType.startsWith("image/")
        ? await screenImageBuffer(buffer, normalizedMimeType)
        : await screenVideo({ buffer });
      if ((verdict.verdict === "hold" && !verdict.unverified) || verdict.verdict === "reject") {
        const { recordRejectedUpload } = await import("../lib/mediaModerationStore");
        void recordRejectedUpload({ ownerId: userId, surface: "dm", verdict: { ...verdict, verdict: "reject" } });
        return res.status(422).json({ error: MEDIA_REJECTED_MESSAGE, code: "IMAGE_REJECTED" });
      }
    }
    // Images are downscaled and stripped of EXIF/GPS (after screening, which sees the original bytes);
    // video and audio are stored as sent.
    const isImage = normalizedMimeType.startsWith("image/");
    const normalized = isImage ? await normalizeUploadedImage(raw, normalizedMimeType) : { buffer: raw, contentType: normalizedMimeType };
    // Private object: only reachable through a signed URL handed to participants.
    await objectStorage.createObjectEntityFromBuffer(normalized.buffer, normalized.contentType, objectPath, {
      cacheControl: `private, max-age=${DM_MEDIA_SIGNED_URL_TTL_SEC}`,
    });
    stored = true;
    const url = await signDmMediaPath(objectPath);
    if (!url) throw new Error("Could not sign uploaded DM media");
    return res.json({ url, objectPath });
  } catch (err: any) {
    if (stored) {
      const { ObjectStorageService } = await import("../lib/objectStorage");
      await new ObjectStorageService().deleteObjectEntity(objectPath).catch(() => {});
    }
    req.log.error({ err, userId }, "Failed to upload conversation media");
    return res.status(500).json({ error: "Upload failed" });
  }
});

// ─── PATCH /api/conversations/:id/archive ────────────────────────────────────
// Inbox swipe / chat menu > Archive. Body: { archived: boolean }. Per-viewer
// (migration 131): the other side's inbox is unaffected.
router.patch("/:id/archive", async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  const { id } = req.params;
  const archived = req.body?.archived !== false;
  const updated = await db.update(conversationParticipants)
    .set({ archivedAt: archived ? new Date() : null })
    .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, userId)))
    .returning({ userId: conversationParticipants.userId });
  if (updated.length === 0) return res.status(404).json({ error: "Conversation not found" });
  return res.json({ ok: true, isArchived: archived });
});

// ─── DELETE /api/conversations/:id — delete for me / decline a request ────────
// Instagram semantics: deleting a chat (or declining a request) removes it
// from MY inbox and clears MY history only — the other person keeps theirs.
// (It used to hard-delete the conversation for both sides, erasing a buyer's
// order thread from the seller's inbox and any reported-message evidence.)
// A new message brings it back with only the new history. Once every member
// has deleted it and nothing in it is under report, the rows are removed.
router.delete("/:id", async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  const { id } = req.params;

  const [isMember] = await db.select({ userId: conversationParticipants.userId })
    .from(conversationParticipants)
    .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, userId)))
    .limit(1);

  if (!isMember) return res.status(404).json({ error: "Conversation not found" });

  // The Brandthread chat is permanent — it can be muted, never deleted.
  if (await isAgentConversation(id)) {
    return res.status(409).json({ error: "The Brandthread chat can't be deleted. You can mute it instead.", code: "AGENT_THREAD_PERMANENT" });
  }

  const now = new Date();
  await db.update(conversationParticipants)
    .set({ hiddenAt: now, historyClearedAt: now, unreadCount: 0, archivedAt: null, pinnedAt: null })
    .where(and(eq(conversationParticipants.conversationId, id), eq(conversationParticipants.userId, userId)));
  await db.update(notificationsFeed)
    .set({ isRead: true })
    .where(and(eq(notificationsFeed.userId, userId), eq(notificationsFeed.targetType, "conversation"), eq(notificationsFeed.targetId, id)));

  const [{ visibleTo, reported }] = await db.select({
    visibleTo: sql<number>`(SELECT count(*)::int FROM conversation_participants p WHERE p.conversation_id = ${id} AND p.hidden_at IS NULL)`,
    reported: sql<number>`(SELECT count(*)::int FROM messages m WHERE m.conversation_id = ${id} AND m.reported_at IS NOT NULL)`,
  }).from(sql`(SELECT 1) AS one`);
  if (Number(visibleTo) === 0 && Number(reported) === 0) {
    await db.delete(conversations).where(eq(conversations.id, id));
  }
  emitToUsers([userId], { type: "conversation.updated", conversationId: id, reason: "deleted" });
  emitToUsers([userId], { type: "badges.changed" });
  return res.json({ ok: true });
});

export default router;

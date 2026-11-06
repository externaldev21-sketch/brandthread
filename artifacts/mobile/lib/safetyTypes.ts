/**
 * Client types for trust & safety and account-control endpoints. These mirror
 * the OpenAPI contract in lib/api-spec/openapi.yaml (tags: safety, moderation,
 * account).
 */

export type ReportTargetType =
  | 'post' | 'video' | 'live' | 'live_comment' | 'comment'
  | 'story' | 'product' | 'profile' | 'message'
  | 'community_message' | 'community' | 'review';

export type ReportReasonId =
  | 'spam' | 'harassment' | 'nudity' | 'hate' | 'violence'
  | 'ip_counterfeit' | 'scam' | 'other';

export interface ProfileSummary {
  userId: string;
  name: string;
  handle: string;
  initials: string;
  avatarUrl: string | null;
  accountType: string | null;
  suspended: boolean;
  deleted: boolean;
}

export interface ThreadComment {
  id: string;
  postId: string;
  parentId: string | null;
  body: string;
  createdAt: string;
  author: ProfileSummary;
  likesCount: number;
  likedByMe: boolean;
  /** Private to the signed-in viewer; never a public dislike count. */
  dislikedByMe?: boolean;
  isMine: boolean;
  canDelete: boolean;
  /** Held by the content filter — visible only to its author until reviewed. */
  pendingReview: boolean;
  /** Pinned to the top by the post owner (top-level comments only). */
  pinned?: boolean;
  /** The post owner liked this comment. */
  creatorLiked?: boolean;
  /** The author is one of the post owner's first 100 buyers ("Day 1"). */
  dayOne?: boolean;
  /** Server-verified @mentions in `body`. */
  mentions?: { userId: string; handle: string }[];
  /** Photo reply attached to this comment (POST /api/comment-media/upload). */
  media?: CommentMedia | null;
  replies: ThreadComment[];
  /** Root only: more than the inlined replies exist (page with repliesNextCursor). */
  hasMoreReplies?: boolean;
  /** Root only: `after` cursor for GET …/comments/:id/replies. */
  repliesNextCursor?: string | null;
}

export interface CommentMedia {
  id: string;
  url: string;
  width: number;
  height: number;
}

export interface CommentThread {
  comments: ThreadComment[];
  total: number;
  hiddenByMutedWords: number;
  commentsDisabled: boolean;
  canComment: boolean;
  /** The viewer owns the post (can pin / unpin comments). */
  isPostOwner?: boolean;
  nextCursor: string | null;
}

export interface CreatedComment {
  comment: ThreadComment;
  moderation: { status: 'visible' | 'held'; message?: string };
}

export interface ModerationQueueItem {
  id: string;
  status: 'pending' | 'reviewed' | 'actioned' | 'dismissed';
  source: 'user' | 'auto_filter';
  targetType: string;
  targetId: string;
  targetLabel: string | null;
  contentExcerpt: string | null;
  reason: string;
  note: string | null;
  createdAt: string;
  /** createdAt + 24h — the review promise made in the Community Guidelines. */
  dueBy?: string;
  resolution: { action: string | null; note: string | null; resolvedAt: string | null } | null;
  owner: ProfileSummary | null;
  reporter: ProfileSummary | null;
  openReportsOnTarget: number;
  ownerPriorActions: number;
}

export interface ModerationQueue {
  items: ModerationQueueItem[];
  hasMore: boolean;
  summary: { open: number; heldByFilter: number; resolvedToday: number; overdue?: number };
}

export type ModerationAction = 'dismiss' | 'remove_content' | 'remove_review_rating' | 'suspend_user';

export interface BlockedAccount {
  userId: string;
  name: string;
  handle: string;
  initials: string;
  avatarUrl: string | null;
  accountType: string | null;
  color: string;
  blockedAt: string;
}

export interface MutedWord {
  phrase: string;
  createdAt: string;
}

export interface DeletionBlocker {
  code: string;
  title: string;
  detail: string;
  count: number;
  amountCents: number | null;
  actionRoute: string;
  actionLabel: string;
}

export interface AccountDeletionCheck {
  canDelete: boolean;
  accountType: string | null;
  /** Days the account stays restorable before it is permanently deleted. */
  graceDays?: number;
  /** Proof required to delete: the account password, or an emailed code. */
  reauth?: 'password' | 'email_code';
  /** Password-less accounts: every way they can confirm it's them (QA-0074). */
  reauthOptions?: { apple: boolean; recentSignIn: boolean; emailCode: boolean } | null;
  /** Store-billed plan that deletion cannot cancel (QA-0073). */
  subscriptionNotice?: { provider: 'store'; title: string; detail: string } | null;
  /** Set when signing back in recently cancelled a scheduled deletion. */
  deletionCancelledAt?: string | null;
  blockers: DeletionBlocker[];
  willDelete: string[];
  willRetain: string[];
}

export interface AccountSession {
  id: string;
  current: boolean;
  status: string;
  device: string;
  browser: string | null;
  isMobile: boolean;
  location: string | null;
  ipAddress: string | null;
  lastActiveAt: string;
  createdAt: string;
}

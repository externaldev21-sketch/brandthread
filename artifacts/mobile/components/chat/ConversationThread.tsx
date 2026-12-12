import { BRANDTHREAD_ASSISTANT_NAME } from '@/lib/brandthreadAssistant';
import { radius as ControlRadius } from '@/constants/radii';
/**
 * The ONE 1:1 chat thread screen, shared by both sides of a DM.
 *
 * Dev's direction: the buyer thread is the reference, and the seller thread
 * looks and behaves IDENTICALLY — same header, bubbles, composer, sheets,
 * reactions, request flow. app/buyer-conversation.tsx renders
 * `<ConversationThread variant="buyer" />` (unchanged behaviour) and
 * app/seller-conversation.tsx renders `variant="seller"`, which only swaps
 * the seller's own data:
 *  - the other participant is "whoever isn't me" (the buyer);
 *  - seller preview threads (lib/previewInbox's seller seeds) and the seller
 *    request actions (lib/sellerRequestActions);
 *  - the store attach sheet lists the seller's OWN products/posts, plus
 *    "Attach linked order" for an order thread;
 *  - "Orders from <buyer>" (this buyer's order history with this seller) in
 *    the options sheet;
 *  - order cards open the seller order detail; profile links open the
 *    buyer's profile; chat details / calls carry role 'seller';
 *  - a request the seller SENT keeps the composer (the server only blocks
 *    the recipient) with a one-line "sent as a request" banner.
 */
import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { errorMessageOr } from '@/lib/errorMessage';
import { goBackOr } from '@/lib/navigation/goBackOr';
import { LONG_LIST_TUNING } from '@/lib/listTuning';
import {
  View, Text, FlatList, TextInput, Alert, Platform, StyleSheet, Dimensions,
  ListRenderItemInfo, Modal, ScrollView, ActivityIndicator, Animated, Keyboard, Linking, Pressable } from 'react-native';
import { KeyboardAvoidingView, KeyboardGestureArea } from '@/components/KeyboardProviderCompat';
import { TypingBubble } from '@/components/chat/TypingBubble';
import { LinkPreviewCard } from '@/components/chat/LinkPreviewCard';
import { CHAT_FOCUS_HIGHLIGHT_MS, messageRowIndex, takePendingChatFocus } from '@/lib/chatFocus';
import VideoMessageViewer from '@/components/chat/VideoMessageViewer';
import * as Clipboard from 'expo-clipboard';
import { Icon as Feather } from '@/components/ui/Icon';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useHeaderTopInset } from '@/hooks/useHeaderTopInset';
import { useScrollToEndOnContentChange } from '@/hooks/useScrollToEndOnContentChange';
import { ModalSafeArea } from '@/components/ModalSafeArea';
import { ScreenHeader } from '@/components/ScreenHeader';
import { PressableScale, StatusBadge, useUndoToast } from '@/components/BrandthreadUI';
import { dbStatusToOrderStatus, orderStatusBadgeLabel, orderStatusBadgeVariant, carrierTrackingUrl } from '@/lib/orderStatusAdapter';
import { CachedImage } from '@/components/CachedImage';
import { BrandthreadAvatar } from '@/components/branding/BrandthreadAvatar';
import { keepIfSame } from '@/lib/keepIfSame';
import { useFocusEffectAfterPaint } from '@/hooks/useFocusEffectAfterPaint';
import { isOfficialAccountId } from '@/lib/officialAccount';
import { Chip } from '@/components/ui/Chip';
import { Snackbar } from '@/components/ui/Snackbar';
import { hapticPrimaryAction, hapticSuccessAction, hapticSelection, hapticDestructiveConfirm, hapticToggle, hapticFollow } from '@/lib/haptics';
import { useFocusEffect, useRouter, useLocalSearchParams } from 'expo-router';
import { FONT, FS, SP, RADIUS, ICON, ONLINE_GREEN } from '@/lib/theme';
import {
  getConversation, createOrGetConversation, getMessages,
  sendMessage, retryMessage, addReaction, deleteMessageForMe,
  markConversationRead, subscribeSocial,
  setConversationTheme, setConversationDisappearing,
  sendQueuedMessage, getCachedConversation, getCachedMessages,
  MY_USER_ID, MY_INITIALS, MY_COLOR,
} from '@/services/socialService';
import { clientIdFromOutboxMessageId, discardOutboxMessage, enqueueOutboxMessage, isOutboxMessageId, mergeOutboxIntoThread, outboxEntryToMessage, retryOutboxMessage, subscribeOutboxEvents, type OutboxEntry } from '@/lib/messageOutbox';
import { useMessageOutbox } from '@/hooks/useMessageOutbox';
import { applyReadReceipt, mergeIncomingMessage, TYPING_TTL_MS, useRealtimeConnected, useRealtimeEvents } from '@/lib/realtime/conversationRealtime';
import { useRouteIsFocused } from '@/hooks/useRouteIsFocused';
import { peekWarmThread, rememberWarmThread } from '@/lib/conversationPrefetch';
import { pickAvatarColor } from '@/lib/avatarColors';
import { useCallSession, useCallLog } from '@/lib/calls/CallSessionContext';
import { CallLogBubble } from '@/components/calls/CallLogBubble';
import type { CallLogEntry } from '@/lib/calls/types';
import type {
  Conversation, Message, MessageAttachment, ConversationParticipant, ReactionType,
} from '@/services/socialTypes';
import { useApi } from '@/lib/api';
import { requestContextualPushPermission } from '@/lib/contextualPushPermission';
import * as ImagePicker from 'expo-image-picker';
import {
  useAudioPlayer,
  useAudioPlayerStatus,
} from 'expo-audio';
import { useVoiceRecorder } from '@/hooks/useVoiceRecorder';
import { useChatDraft } from '@/hooks/useChatDraft';
import { canUnsend } from '@/lib/unsend';
import { VoiceRecordingBar } from '@/components/chat/VoiceRecordingBar';
import Composer from '@/components/ui/Composer';
import { useHideTabBar } from '@/lib/tabBarVisibility';
import { VoiceMessageBubble, TRANSCRIPTION_STUB } from '@/components/chat/VoiceMessageBubble';
import { showActionSheet } from '@/components/ui/ActionSheet';
import { useAuth, useUser } from '@clerk/expo';
import { useMyIdentity } from '@/hooks/useMyIdentity';
import { initialsOf } from '@/lib/initials';
import { apiErrorCode, apiErrorMessage, confirmBlock, confirmUnblock, reportHref } from '@/lib/safety';
import { BlockedComposer, REMOVED_MESSAGE_TEXT, type DmMessagingState } from '@/components/safety/DmSafety';
import {
  acceptConversationRequest, scheduleDeleteConversationRequest, undoDeleteConversationRequest,
  blockConversationRequestUser,
} from '@/lib/requestActions';
import {
  acceptSellerConversationRequest, scheduleDeleteSellerConversationRequest,
  undoDeleteSellerConversationRequest, blockSellerConversationRequestUser,
} from '@/lib/sellerRequestActions';
import { notifyConversationReadFailure } from '@/lib/conversationReadEvents';
import { isSellerDevPreview } from '@/lib/devPreview';
import { DELETE_GRACE_MS } from '@/lib/pendingRequestDeletes';
import { confirmDestructiveActionSheet, showAlert } from '@/lib/actionSheet';
import { useAppTheme } from '@/contexts/AppThemeContext';
import { useCelebrateThreadCash } from '@/components/thread-cash/CelebrationHost';
import { ThreadCashBillIcon } from '@/components/thread-cash/ThreadCashBill';
import { formatCents } from '@/lib/money';
import { Sheet } from '@/components/ui/BottomSheet';
import UploadRing from '@/components/chat/UploadRing';
import MediaUploadThumb from '@/components/chat/MediaUploadThumb';
import MediaViewer from '@/components/chat/MediaViewer';
import { useFeatureFlag } from '@/contexts/FeatureFlagContext';
import { ThreadCashAttachButton, ThreadCashMessageCard, ThreadCashBillMark } from '@/components/thread-cash/ChatAttachThreadCash';
import type { ThreadCashTransferStatus } from '@/lib/threadCashTypes';
import { ReactionGlyph, reactionAuthorName } from '@/components/chat/ReactionBar';
import { ReactionOverlay, type ReactionOverlayAnchor, type ReactionOverlayMenuItem } from '@/components/chat/ReactionOverlay';
import { applyOptimisticReaction, myReactionIn, groupReactionCounts } from '@/lib/reactionMutations';
import { SystemLine } from '@/components/chat/SystemLine';
import { SwipeToReplyBubble } from '@/components/chat/SwipeToReplyBubble';
import { ReplyBanner } from '@/components/chat/ReplyBanner';
import { ChatAttachmentCard } from '@/components/chat/ChatAttachmentCard';
import { getConversationTheme } from '@/lib/conversationThemes';
import { LinearGradient } from 'expo-linear-gradient';
import {
  isPreviewConversationId, getPreviewConversation, getPreviewMessages,
  setPreviewConversationDisappearing, appendPreviewMessage, reactToPreviewMessage,
  isPreviewInboxEnabled, posterUri, previewAutoReplyText, previewAutoReplyDelayMs,
  isSellerPreviewConversationId, getSellerPreviewConversation, getSellerPreviewMessages,
  getSellerPreviewBuyerOrders,
} from '@/lib/previewInbox';
import {
  parseQuickReplies, cannedAgentReply, claimWelcomePlayback,
  type AgentQuickReply,
} from '@/lib/agentChat';
import { EMOJI_FONT_STACK } from '@/lib/appleEmoji';
import {
  formatDate as sharedFormatDate, formatTime as sharedFormatTime,
  sameSenderClose, groupCornerRadii, lastOwnMessageId, messagePreviewText,
} from '@/lib/chatGrouping';

/** Well-known clerkId of the official Brandthread Agent account — matches
 *  the preview seed (lib/previewInboxData.ts) and the api-server system
 *  account (lib/brandthreadAgent.ts). */
const BRANDTHREAD_AGENT_USER_ID = 'brandthread-agent';

// ─── Types ────────────────────────────────────────────────────────────────────

type SellerProduct = {
  id: string;
  name: string;
  images?: string[] | null;
  variants?: Array<{ priceCents?: number | null }>;
  category?: string | null;
};

type SellerPost = {
  id: string;
  userId: string;
  mediaUrl?: string | null;
  mediaType?: string | null;
  caption?: string | null;
  displayName?: string | null;
};

/** One row of this buyer's order history with the current seller (seller
 *  variant's "Orders from <buyer>" sheet) — GET /api/orders?buyerId=…, which
 *  the server scopes to the caller's own orders. */
type BuyerOrderRow = {
  id: string; orderNumber: string; status: string; totalCents: number;
  itemCount?: number; createdAt: string;
};

export type ConversationThreadVariant = 'buyer' | 'seller';

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** A human, sentence-case label for a raw order status ("in_transit" → "In transit"). */
function humanOrderStatus(status: string): string {
  const spaced = status.replace(/[_-]+/g, ' ').trim();
  if (!spaced) return status;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

function timeAgo(ts: number): string {
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}

// formatDate / formatTime / GROUP_GAP_MS / sameSenderClose now live in
// lib/chatGrouping.ts, shared with app/seller-conversation.tsx, so both
// sides of the same thread group identically — see that module's doc
// comment for why the two screens' JSX itself isn't fully consolidated.
const formatDate = sharedFormatDate;
const formatTime = sharedFormatTime;

type DateRow = { type: 'date'; date: string; ts: number; key: string };
type UnreadRow = { type: 'unread'; key: string };
type MsgRow = { type: 'message'; msg: Message; isFirstInGroup: boolean; isLastInGroup: boolean };
type CallLogRow = { type: 'call_log'; entry: CallLogEntry; key: string };
type ListRow = DateRow | UnreadRow | MsgRow | CallLogRow;

/** Interleaves the (client-only, PR1) call log into the already-built message
 *  rows by timestamp, inserting a date separator when a call falls on a day
 *  not otherwise represented — see CallSessionContext's own doc comment on
 *  why this log isn't backend-persisted yet. */
function mergeCallLogRows(rows: ListRow[], callLog: CallLogEntry[]): ListRow[] {
  if (callLog.length === 0) return rows;
  const merged = [...rows];
  const rowTs = (r: ListRow): number => (
    r.type === 'message' ? r.msg.ts : r.type === 'call_log' ? r.entry.startedAt : r.type === 'date' ? r.ts : -Infinity
  );
  for (const entry of [...callLog].sort((a, b) => a.startedAt - b.startedAt)) {
    let insertAt = merged.length;
    for (let i = 0; i < merged.length; i++) {
      if (rowTs(merged[i]) > entry.startedAt) { insertAt = i; break; }
    }
    const d = formatDate(entry.startedAt);
    const precedingDate = [...merged.slice(0, insertAt)].reverse().find((r): r is DateRow => r.type === 'date');
    const toInsert: ListRow[] = [];
    if (!precedingDate || precedingDate.date !== d) {
      toInsert.push({ type: 'date', date: d, ts: entry.startedAt, key: `date-call-${entry.id}` });
    }
    toInsert.push({ type: 'call_log', entry, key: `call-${entry.id}` });
    merged.splice(insertAt, 0, ...toInsert);
  }
  return merged;
}

/** Raw order status ("shipped", "out_for_delivery") → display label
 *  ("Shipped", "Out for delivery"). Deliberately not dbStatusToOrderStatus:
 *  that maps any status it doesn't know to "cancelled". */
function formatOrderStatus(status: string): string {
  const words = status.trim().replace(/[_-]+/g, ' ').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function buildListRows(msgs: Message[], unreadDividerId: string | null): ListRow[] {
  const rows: ListRow[] = [];
  let lastDate = '';
  msgs.forEach((msg, i) => {
    const d = formatDate(msg.ts);
    if (msg.id === unreadDividerId) {
      rows.push({ type: 'unread', key: `unread-${msg.id}` });
    }
    if (d !== lastDate) {
      rows.push({ type: 'date', date: d, ts: msg.ts, key: `date-${d}-${i}` });
      lastDate = d;
    }
    const prev = msgs[i - 1];
    const next = msgs[i + 1];
    rows.push({
      type: 'message',
      msg,
      isFirstInGroup: !prev || !sameSenderClose(msg, prev),
      isLastInGroup: !next || !sameSenderClose(msg, next),
    });
  });
  return rows;
}

// ─── Attachment icon ──────────────────────────────────────────────────────────

function attachmentIcon(type: MessageAttachment['type']): React.ComponentProps<typeof Feather>['name'] {
  switch (type) {
    case 'product': return 'shopping-bag';
    case 'order':   return 'package';
    case 'post':    return 'image';
    case 'profile': return 'user';
    default:        return 'paperclip';
  }
}

// ─── Screen width ─────────────────────────────────────────────────────────────

const SCREEN_W = Dimensions.get('window').width;
const BUBBLE_MAX = SCREEN_W * 0.75;
const DOUBLE_TAP_MS = 300;
// Links the message list's KeyboardGestureArea to the composer's TextInput
// (react-native-keyboard-controller, iOS) so a drag on the list can swipe
// the keyboard down interactively.
const CHAT_INPUT_NATIVE_ID = 'buyer-conversation-composer-input';

// ─── Bubble column (Instagram/Threads DM layout) ───────────────────────────────
// A 28pt avatar + 8pt gap sits to the left of every incoming bubble, but only
// next to the LAST bubble of a consecutive group (see msgAvatarSpacer below).
// Every incoming bubble, card and quick-reply row shares this same left edge —
// msgOuter's own SP.md horizontal padding plus this avatar+gap offset.
const AVATAR_SIZE = 28;
const AVATAR_GAP = SP.sm;
const BUBBLE_COLUMN_LEFT = SP.md + AVATAR_SIZE + AVATAR_GAP;

// ─── Composer sizing ────────────────────────────────────────────────────────────
// The composer itself is the shared slim <Composer/>; these only size the
// accessory controls that sit beside / inside its pill.
const COMPOSER_ATTACH_SIZE = 36;
const COMPOSER_CONTROL = 32;
const COMPOSER_ICON = 20;

// ─── Screen ───────────────────────────────────────────────────────────────────

export function ConversationThread({ variant = 'buyer' }: { variant?: ConversationThreadVariant }) {
  const isSeller = variant === 'seller';
  const chatInputNativeId = isSeller ? 'seller-conversation-composer-input' : CHAT_INPUT_NATIVE_ID;
  const { theme } = useAppTheme();
  const s = makeStyles(theme);
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const params = useLocalSearchParams<{
    id?: string;
    participantId?: string;
    participantName?: string;
    participantHandle?: string;
    participantInitials?: string;
    participantColor?: string;
    participantAccountType?: string;
    type?: string;
    contextOrderId?: string;
    contextOrderNumber?: string;
    contextOrderStatus?: string;
    contextProductId?: string;
    contextProductName?: string;
    contextProductPriceCents?: string;
    contextProductImage?: string;
    contextSellerName?: string;
    // Item 74 verification aid ONLY — see the effect below that reads it.
    bt_force_upload?: string;
    /** Set by conversation-search: scroll to and briefly highlight this
     *  message instead of landing at the bottom of the thread. */
    focusMessageId?: string;
  }>();

  const flatListRef = useRef<FlatList<ListRow>>(null);
  const listScroll = useScrollToEndOnContentChange(flatListRef);
  // Per-message-id scroll refs for the quick-reply chip rows.
  const quickReplyScrollRefs = useRef<Record<string, ScrollView | null>>({});
  const api = useApi();
  const { userId } = useAuth();
  const currentUserRef = useRef(userId);
  currentUserRef.current = userId;
  const { startCall, callsAvailable } = useCallSession();
  const threadCashSendEnabled = useFeatureFlag('threadCashSend');
  // A sent/claimed/cancelled Thread Cash bubble's status is set once, in the
  // message's own attachment meta, at send time — it never gets rewritten
  // server-side. Claim/cancel outcomes are reflected here for the rest of
  // this screen's session; a fresh message fetch elsewhere will show the
  // original status again until the server exposes a live lookup.
  const [threadCashOverrides, setThreadCashOverrides] = useState<Record<string, ThreadCashTransferStatus>>({});
  const celebrateThreadCash = useCelebrateThreadCash();
  // Whether the other participant and I are mutual follows, purely to drive
  // the Thread Cash entry point's enabled/disabled affordance in the
  // composer — null while unknown/loading. The server independently
  // re-validates mutual follow at send AND claim, so this client read can
  // never itself be the security boundary; it only decides whether the coin
  // shows as tappable or as a disabled affordance with an explanation.
  const [threadCashMutual, setThreadCashMutual] = useState<boolean | null>(null);
  /** The signed-in Clerk user; legacy local records used the literal 'me'. */
  const myId = userId ?? MY_USER_ID;
  // Seeded preview thread ids for this side (never real network calls).
  const isPreviewId = (id: string) => (isSeller ? isSellerPreviewConversationId(id) : isPreviewConversationId(id));
  // Your own name for calls, reactions and pending messages: the canonical
  // onboarding identity (seller: business name; buyer: their name), never the
  // old "Jordan" placeholder. Clerk's name only until it loads.
  const { user } = useUser();
  const { identity: myIdentity } = useMyIdentity();
  const myCallName = myIdentity?.displayName || user?.fullName || user?.username || 'You';
  const myCallInitials = initialsOf(myCallName, 1) || MY_INITIALS;
  const [messaging, setMessaging] = useState<DmMessagingState>({ blockedByMe: false, unavailable: false });

  // Seeded preview threads have no signed-in owner; they get their own scope.
  const warmOwner = userId ?? (params.id && isPreviewId(params.id) ? 'preview' : null);
  const [conv, setConv] = useState<Conversation | null>(() => peekWarmThread(warmOwner, params.id)?.conversation ?? null);
  const [loadFailed, setLoadFailed] = useState(false);
  const callLog = useCallLog(conv?.id ?? params.id ?? '');
  const [messages, setMessages] = useState<Message[]>(() => peekWarmThread(warmOwner, params.id)?.messages ?? []);
  const [text, setText] = useState('');
  useChatDraft(userId ? conv?.id ?? params.id : null, text, setText, userId ?? null);
  const currentThreadIdRef = useRef(params.id ?? conv?.id);
  currentThreadIdRef.current = params.id ?? conv?.id;
  const { showUndo } = useUndoToast();
  const textInputRef = useRef<TextInput>(null);
  // Request-mode UI state (see the bottom RequestActionPanel below):
  // in-flight Accept, so the Accept/Block/Delete row can't double-fire.
  const [requestActionLoading, setRequestActionLoading] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  // Reopening this thread later in the session paints what was on screen when
  // it was left, on its first frame, instead of an empty header while the
  // device cache is read back (lib/conversationPrefetch.ts).
  useEffect(() => {
    if (!warmOwner || !conv || conv.id !== params.id || welcomeAnimatingRef.current) return;
    rememberWarmThread(warmOwner, conv.id, { conversation: conv, messages });
  }, [warmOwner, conv, messages, params.id]);
  const [isSending, setIsSending] = useState(false);
  // Brandthread Agent "typing…": true ONLY during the one-time welcome
  // type-in or while a reply to a message the user just sent is in flight.
  const [agentTyping, setAgentTyping] = useState(false);
  const welcomeAnimatingRef = useRef(false);
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => { isMountedRef.current = false; };
  }, []);
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const sendQueued = useCallback((entry: OutboxEntry) => sendQueuedMessage(userId ?? '', entry), [userId]);
  const { entries: outboxEntries, flush: flushOutboxNow } = useMessageOutbox(userId, conv?.id, sendQueued, !!userId && !!conv?.id && !isPreviewId(conv.id));
  useEffect(() => {
    if (!userId || !conv?.id) return;
    const convId = conv.id;
    return subscribeOutboxEvents(event => {
      if (event.userId !== userId || event.entry.conversationId !== convId) return;
      if (event.type === 'sent') {
        const stored = event.result as Message | null;
        if (stored?.id) setMessages(prev => prev.some(m => m.id === stored.id) ? prev : [...prev, stored]);
        void requestContextualPushPermission(userId, api, 'message');
      } else {
        Alert.alert('Message not sent', apiErrorMessage(event.error, 'Please check your connection and try again.'));
        setText(current => current.trim() ? current : event.entry.text);
        setSelectedAttachment(current => current ?? ((event.entry.attachment as MessageAttachment | undefined) ?? null));
      }
    });
  }, [userId, conv?.id, api]);
  const [copiedToast, setCopiedToast] = useState(false);
  const [transcriptionToast, setTranscriptionToast] = useState(false);
  const [threadCashNotice, setThreadCashNotice] = useState<string | null>(null);
  const [errorNotice, setErrorNotice] = useState<string | null>(null);
  const [agentAboutVisible, setAgentAboutVisible] = useState(false);
  const [isUploading, setIsUploading]         = useState(false);
  const [playingVoiceUri, setPlayingVoiceUri] = useState<string | null>(null);
  const [voiceSpeed, setVoiceSpeed]           = useState(1);
  const [showMediaSheet, setShowMediaSheet]   = useState(false);
  const [activeSheetMsg, setActiveSheetMsg]   = useState<Message | null>(null);
  // The long-pressed bubble's on-screen position, measured right before the
  // Glass reaction overlay opens (components/chat/ReactionOverlay.tsx) — one
  // ref per message id so a recycled FlatList row always measures the right
  // node. Cleared alongside activeSheetMsg.
  const bubbleAnchorRefs = useRef<Record<string, View | null>>({});
  const [reactionAnchor, setReactionAnchor] = useState<ReactionOverlayAnchor | null>(null);
  const [viewerUri, setViewerUri]             = useState<string | null>(null);
  const [viewerVideoUri, setViewerVideoUri] = useState<string | null>(null);
  const [likeBurst, setLikeBurst] = useState<{ key: number; x: number; y: number } | null>(null);
  const voicePlayer = useAudioPlayer(null);
  const voicePlayerStatus = useAudioPlayerStatus(voicePlayer);
  const voiceRecorder = useVoiceRecorder(uploadMedia, handleVoiceRecorded);
  // <Composer/> hides the tab bar itself; keep it hidden while the recording
  // bar temporarily replaces the composer.
  useHideTabBar(voiceRecorder.phase !== 'idle');

  // Unread-on-open divider: computed once from the conversation's unreadCount
  // *before* markConversationRead() clears it server-side, then held fixed for
  // the lifetime of this screen visit (re-focusing doesn't re-show it).
  const [unreadDividerId, setUnreadDividerId] = useState<string | null>(null);
  const hasComputedUnreadRef = useRef(false);
  const hasScrolledToUnreadRef = useRef(false);
  // Search-result jump (params.focusMessageId): while a focus target is
  // pending or just shown, the automatic "stick to the bottom" scrolls stand
  // down so they can't yank the list away from the found message.
  const focusPendingRef = useRef<string | null>(null);
  const searchFocusHoldRef = useRef(false);
  const focusHoldLenRef = useRef(0);
  const [highlightMsgId, setHighlightMsgId] = useState<string | null>(null);

  const lastTapRef = useRef<{ id: string; at: number }>({ id: '', at: 0 });

  // Attachment state
  const [selectedAttachment, setSelectedAttachment] = useState<MessageAttachment | null>(null);
  // Item 74 (photo/video upload progress ring): invalidates an in-flight
  // pick/upload when a newer pick starts or the user removes the staged
  // attachment while it's still uploading, so a stale upload can't clobber
  // whatever the composer is showing by the time it resolves. uploadMedia()
  // has no real cancel/abort — this only makes the UI stop listening to it.
  const mediaUploadTokenRef = useRef(0);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const pendingUploadRef = useRef<{ promise: Promise<MessageAttachment | null>; messageId: string | null; fraction: number } | null>(null);

  function stageMediaUpload(placeholder: MessageAttachment, upload: (report: (fraction: number) => void) => Promise<MessageAttachment>) {
    const owner = userId;
    const thread = currentThreadIdRef.current;
    if (owner !== currentUserRef.current) return;
    const token = ++mediaUploadTokenRef.current;
    const ticket = { promise: Promise.resolve<MessageAttachment | null>(null), messageId: null as string | null, fraction: 0 };
    const current = () => currentUserRef.current === owner && currentThreadIdRef.current === thread;
    pendingUploadRef.current = ticket;
    setSelectedAttachment(placeholder);
    setIsUploading(true);
    setUploadProgress(0);
    ticket.promise = (async () => {
      try {
        const completed = await upload(fraction => {
          if (!current()) return;
          ticket.fraction = Math.max(ticket.fraction, Math.min(1, fraction));
          if (ticket.messageId) {
            setMessages(prev => prev.map(msg => msg.id === ticket.messageId ? {
              ...msg, attachment: msg.attachment ? {
                ...msg.attachment, meta: { ...msg.attachment.meta, uploadProgress: String(ticket.fraction) },
              } : undefined,
            } : msg));
          } else if (mediaUploadTokenRef.current === token) setUploadProgress(ticket.fraction);
        });
        if (!current()) return null;
        if (!ticket.messageId && mediaUploadTokenRef.current === token) setSelectedAttachment(completed);
        return completed;
      } catch {
        if (current() && !ticket.messageId && mediaUploadTokenRef.current === token) {
          setSelectedAttachment(null);
          Alert.alert('Upload failed', 'Could not upload. Please try again.');
        }
        return null;
      } finally {
        if (current() && mediaUploadTokenRef.current === token) {
          setIsUploading(false); setUploadProgress(null);
        }
      }
    })();
  }
  // Real-time "X is typing…": true once we've told the server we're
  const focused = useRouteIsFocused();
  const realtimeConnected = useRealtimeConnected();
  const otherTypingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useRealtimeEvents(event => {
    if (!conv || !('conversationId' in event) || event.conversationId !== conv.id) return;
    if (event.type === 'message.created') {
      setMessages(prev => mergeIncomingMessage(prev, event.message as unknown as Message));
      void markConversationRead(conv.id);
      listScroll.requestScrollToEnd();
    } else if (event.type === 'message.reaction') {
      setMessages(prev => prev.map(msg => msg.id === event.messageId ? { ...msg, reactions: event.reactions as Message['reactions'] } : msg));
    } else if (event.type === 'message.read') {
      setMessages(prev => applyReadReceipt(prev, event.readerId, event.readAt));
    } else if (event.type === 'typing' && !conv.isOfficial) {
      if (otherTypingTimerRef.current) clearTimeout(otherTypingTimerRef.current);
      setConv(prev => prev && prev.id === conv.id ? { ...prev, otherTyping: event.typing } : prev);
      if (event.typing) otherTypingTimerRef.current = setTimeout(() => setConv(prev => prev && prev.id === conv.id ? { ...prev, otherTyping: false } : prev), TYPING_TTL_MS);
    } else if (event.type === 'conversation.updated' && event.reason !== 'deleted') {
      void getMessages(conv.id).then(setMessages).catch(() => {});
      if (event.reason === 'accepted' || event.reason === 'settings') void getConversation(conv.id).then(fresh => { if (fresh) setConv(prev => prev && prev.id === fresh.id ? { ...prev, ...fresh } : prev); }).catch(() => {});
    }
  }, focused && !!conv?.id && !isPreviewId(conv.id) && !!userId);
  useEffect(() => () => { if (otherTypingTimerRef.current) clearTimeout(otherTypingTimerRef.current); }, []);
  // composing (PATCH /api/conversations/:id/typing), so handleChangeText
  // doesn't re-send it on every keystroke, and a timer that clears it after
  // a pause, since the server-side window (8s) is a safety net, not the UX.
  const isTypingSentRef = useRef(false);
  const typingClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Item 74 verification aid — NOT a real feature. The upload-in-progress
  // ring is inherently transient (uploadMedia() resolves/rejects as soon as
  // the request completes), and this sandbox has no reachable backend for a
  // real upload to actually hang on, so there's no reliable window to
  // screenshot it mid-flight. Visiting the conversation with both
  // ?bt_preview=buyer and &bt_force_upload=1 force-stages a real bundled
  // photo as "uploading" so the ring state can be screenshotted
  // deterministically. Inert unless isPreviewInboxEnabled() is also true
  // (same __DEV__-plus-non-prod-base-URL gate every other preview seed in
  // this file uses), so it can never fire for a real signed-in user.
  useEffect(() => {
    if (params.bt_force_upload !== '1' || !isPreviewInboxEnabled()) return;
    setSelectedAttachment({
      type: 'image', uri: posterUri(2),
      title: 'Photo',
      meta: { photoUris: JSON.stringify([posterUri(2)]), uploading: 'true' },
    });
    setIsUploading(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.bt_force_upload]);

  // "Message seller" from a product page stages that product's card in the
  // composer once, so the first message carries the product as context.
  const stagedProductRef = useRef<string | null>(null);
  useEffect(() => {
    const productId = params.contextProductId;
    if (!productId || !params.contextProductName || stagedProductRef.current === productId) return;
    stagedProductRef.current = productId;
    const price = Number(params.contextProductPriceCents);
    setSelectedAttachment({
      type: 'product',
      title: params.contextProductName,
      subtitle: Number.isFinite(price) && price > 0 ? formatCents(price) : 'Product',
      uri: params.contextProductImage || undefined,
      accentColor: theme.accent,
      meta: { productId },
    });
  }, [params.contextProductId, params.contextProductName, params.contextProductPriceCents, params.contextProductImage, theme.accent]);
  const [showAttachmentPicker, setShowAttachmentPicker] = useState(false);
  const [attachmentTab, setAttachmentTab] = useState<'product' | 'post'>('product');
  const [sellerProducts, setSellerProducts] = useState<SellerProduct[]>([]);
  const [sellerPosts, setSellerPosts] = useState<SellerPost[]>([]);
  const [productsLoading, setProductsLoading] = useState(false);
  const [postsLoading, setPostsLoading] = useState(false);

  // ── Load conversation + messages ────────────────────────────────────────────

  const loadData = useCallback(async () => {
    setLoadFailed(false);
    // The dev-web ?bt_preview=buyer bypass never signs in through Clerk (see
    // lib/devPreview.ts / the buyer inbox's own identical guard), so
    // `userId` is null here in that mode — check for a seeded preview
    // conversation id BEFORE the real-account `userId` guard below, or the
    // whole preview thread (and its Thread Cash flow) is unreachable no
    // matter what. Real accounts always have a userId and never hit this
    // branch either way.
    if (!userId && !(params.id && isPreviewId(params.id))) {
      setConv(null);
      setMessages([]);
      setIsLoading(false);
      return;
    }
    setLoadFailed(false);
    try {
      let loadedConv: Conversation | null = null;
      let unreadBeforeRead = 0;

      // Dev/preview only: a seeded thread from lib/previewInbox.ts has no
      // real backend record, so skip the real API entirely for it rather
      // than relying on its 404 error path — never taken for a real
      // conversation id.
      if (params.id && isPreviewId(params.id)) {
        loadedConv = isSeller ? getSellerPreviewConversation(params.id) : getPreviewConversation(params.id);
        setConv(loadedConv);
        setMessaging({ blockedByMe: false, unavailable: false });
        if (loadedConv) {
          const seeded = isSeller ? getSellerPreviewMessages(loadedConv.id) : getPreviewMessages(loadedConv.id);
          // This load runs on every focus. The welcome type-in plays exactly
          // once per device: claimWelcomePlayback persists the played flag
          // BEFORE any typing shows, so a re-focus, a mid-animation exit, or
          // a later open never replays it.
          if (welcomeAnimatingRef.current) return; // a running type-in owns the list
          const playWelcome = !!loadedConv.isOfficial && await claimWelcomePlayback(loadedConv.id);
          if (!playWelcome) {
            // Ordinary preview threads, or a Brandthread Agent thread whose
            // welcome has already played — show everything at once, no typing.
            setMessages(seeded);
            setIsLoading(false);
          } else {
            // First ever open of the Brandthread Agent preview thread: type
            // the seeded welcome messages in one at a time.
            welcomeAnimatingRef.current = true;
            setMessages([]);
            setIsLoading(false);
            try {
              for (let i = 0; i < seeded.length; i++) {
                if (!isMountedRef.current) return;
                setAgentTyping(true);
                await new Promise((resolve) => setTimeout(resolve, 700 + Math.random() * 500));
                setAgentTyping(false);
                setMessages((prev) => [...prev, seeded[i]]);
                listScroll.requestScrollToEnd();
                await new Promise((resolve) => setTimeout(resolve, 250));
              }
            } finally {
              welcomeAnimatingRef.current = false;
              if (isMountedRef.current) setAgentTyping(false);
              // The type-in is over: a reopen paints the full thread at once.
              rememberWarmThread(userId ?? 'preview', loadedConv.id, { conversation: loadedConv, messages: seeded });
            }
          }
        } else {
          setIsLoading(false);
        }
        return;
      }

      if (params.id) {
        const [cachedConv, cachedMsgs] = await Promise.all([getCachedConversation(params.id).catch(() => null), getCachedMessages(params.id).catch(() => [] as Message[])]);
        if (currentUserRef.current !== userId) return;
        if (cachedConv) setConv(prev => prev ?? cachedConv);
        if (cachedMsgs.length) setMessages(prev => prev.length ? prev : cachedMsgs);
        loadedConv = await getConversation(params.id);
        if (loadedConv) {
          unreadBeforeRead = loadedConv.unreadCount ?? 0;
          // Per the Instagram-style request flow: opening a pending request
          // must NOT tell the sender it's been read — that only happens once
          // the recipient actually accepts (see handleAcceptRequest below).
          if (!loadedConv.isRequest) {
            if (isSeller) {
              // A failed read-mark never blocks the seller's thread from
              // loading (same as the seller screen always did).
              const readId = loadedConv.id;
              await markConversationRead(readId).catch(() => notifyConversationReadFailure(readId));
            } else {
              await markConversationRead(loadedConv.id);
            }
          }
        }
      } else if (params.participantId) {
        loadedConv = await createOrGetConversation({
          type: (params.type as Conversation['type']) ?? 'buyer_to_buyer',
          participant: {
            userId: params.participantId,
            name:   params.participantName   ?? '',
            handle: params.participantHandle ?? '',
            initials: params.participantInitials ?? '',
            color:  params.participantColor   ?? theme.accent,
            accountType: (params.participantAccountType as 'buyer' | 'seller') ?? 'buyer',
          },
          contextOrderId:     params.contextOrderId,
          contextOrderNumber: params.contextOrderNumber,
          contextOrderStatus: params.contextOrderStatus,
          contextProductId:   params.contextProductId,
          contextProductName: params.contextProductName,
          contextSellerName:  params.contextSellerName,
        });
      }

      setConv(loadedConv);
      const safety = (loadedConv as { messaging?: DmMessagingState } | null)?.messaging;
      setMessaging({ blockedByMe: !!safety?.blockedByMe, unavailable: !!safety?.unavailable });
      if (loadedConv) {
        const msgs = await getMessages(loadedConv.id);
        setMessages(prev => keepIfSame(prev, msgs));

        if (!hasComputedUnreadRef.current) {
          hasComputedUnreadRef.current = true;
          const incoming = msgs.filter(m => m.fromId !== myId && m.fromId !== MY_USER_ID);
          if (unreadBeforeRead > 0 && incoming.length > 0) {
            const idx = Math.max(0, incoming.length - unreadBeforeRead);
            setUnreadDividerId(incoming[idx].id);
          }
        }
      }
    } catch (e) {
      const status = (e as { status?: number } | null)?.status;
      // 404/403 is "Conversation not found" (no retry); anything else is a
      // load failure with "Try again".
      setLoadFailed(status !== 404 && status !== 403);
      console.error('Failed to load conversation', e);
    } finally {
      setIsLoading(false);
    }
  }, [params.id, params.participantId, userId, isSeller]);

  useFocusEffectAfterPaint(useCallback(() => {
    loadData();
  }, [loadData]));

  useEffect(() => {
    const unsub = subscribeSocial(() => {
      if (conv?.id && !isPreviewId(conv.id)) {
        getMessages(conv.id).then(setMessages).catch(() => {});
      }
    });
    return unsub;
  }, [conv?.id]);

  // No websocket/realtime layer exists for this conversation yet, so a
  // reaction or reply added by the other participant only appears once we
  // refetch. Poll at a light cadence while the screen is focused — mirrors
  // the refetch-on-local-change pattern `subscribeSocial` already uses.
  // Skipped for a seeded preview thread (no real backend to poll).
  useFocusEffect(useCallback(() => {
    if (!conv?.id || isPreviewId(conv.id)) return;
    if (realtimeConnected) {
      void getMessages(conv.id).then(setMessages).catch(() => {});
      return;
    }
    const interval = setInterval(() => {
      getMessages(conv.id).then(setMessages).catch(() => {});
    }, 12000);
    return () => clearInterval(interval);
  }, [conv?.id, realtimeConnected]));

  // The "X is typing…" signal (conv.otherTyping) needs a noticeably tighter
  // cadence than the 12s message poll above to read as live — same 3s
  // cadence lib/live/apiLiveProvider.ts already uses for live-chat polling.
  // Merges just otherTyping into the existing conv object rather than
  // replacing it wholesale, so it never clobbers an in-flight local update
  // (e.g. the optimistic theme/disappearing toggles elsewhere in this file).
  // Skipped for the agent thread (its own agentTyping is client-driven, see
  // sendToAgent) and for a seeded preview thread (no real backend to poll).
  useFocusEffect(useCallback(() => {
    if (!conv?.id || isPreviewId(conv.id) || conv.isOfficial || realtimeConnected) return;
    const interval = setInterval(() => {
      getConversation(conv.id).then((fresh) => {
        if (!fresh) return;
        setConv((prev) => (prev && prev.id === fresh.id ? { ...prev, otherTyping: fresh.otherTyping } : prev));
      }).catch(() => {});
    }, 3000);
    return () => clearInterval(interval);
  }, [conv?.id, conv?.isOfficial, realtimeConnected]));

  // Scroll to end after messages load — unless there's an unread divider we
  // still need to scroll to first (handled by the effect below).
  useEffect(() => {
    // A new message after a search jump (sent or received) releases the hold.
    if (searchFocusHoldRef.current && messages.length > focusHoldLenRef.current) searchFocusHoldRef.current = false;
    if (searchFocusHoldRef.current || focusPendingRef.current) return;
    if (messages.length > 0 && (!unreadDividerId || hasScrolledToUnreadRef.current)) {
      listScroll.requestScrollToEnd(false);
    }
  }, [messages.length, unreadDividerId]);

  useEffect(() => {
    if (voicePlayerStatus.didJustFinish) setPlayingVoiceUri(null);
  }, [voicePlayerStatus.didJustFinish]);

  // Clears the pending "typing…" timeout on unmount/navigation-away — leaving
  // the chat mid-type shouldn't leave a dangling timer.
  useEffect(() => () => {
    if (typingClearTimerRef.current) clearTimeout(typingClearTimerRef.current);
  }, []);

  // Keep the last message pinned above the composer as the keyboard opens —
  // the KeyboardAvoidingView above resizes this screen frame-by-frame with
  // the keyboard, but doesn't itself know to keep the list scrolled to the
  // bottom through that resize. No-ops on web (Keyboard events don't fire
  // there, which is fine — react-native-keyboard-controller no-ops too).
  useEffect(() => {
    const sub = Keyboard.addListener('keyboardWillShow', () => {
      flatListRef.current?.scrollToEnd({ animated: true });
    });
    return () => sub.remove();
  }, []);

  // ── Derived ─────────────────────────────────────────────────────────────────

  // Seen receipt: id of MY most recent message in the thread (accounting for
  // both the real Clerk userId and the legacy 'me' literal — see myId
  // above). Computed once per messages change, not per row, since
  // lastOwnMessageId scans the whole list. "Seen" only ever renders under
  // this one message — see isSeenReceipt's own doc comment in
  // lib/chatGrouping.ts for why the granularity stops there.
  const lastOwnMsgId = useMemo(
    () => lastOwnMessageId(messages.map(m => ({ ...m, fromId: (m.fromId === MY_USER_ID ? myId : m.fromId) })), myId),
    [messages, myId],
  );

  // API conversations include both participants, and SQL does not guarantee their
  // order. Resolve the seller explicitly so attachment pickers never load the
  // buyer's own catalog.
  // The seller side: the other participant is simply whoever isn't me.
  const participant = isSeller
    ? (conv?.participants.find((p) => p.userId !== myId && p.userId !== MY_USER_ID) ?? conv?.participants[0] ?? null)
    : (conv?.participants.find(
      (p) => p.accountType === 'seller' && p.userId !== myId && p.userId !== MY_USER_ID,
    ) ?? conv?.participants.find((p) => p.accountType === 'seller')
      ?? conv?.participants.find((p) => p.userId !== myId && p.userId !== MY_USER_ID)
      ?? conv?.participants[0]
      ?? null);
  // Chat details > Nicknames: once set, the nickname replaces the real name
  // everywhere this screen shows the counterpart — header, request-mode
  // profile header, media-sheet copy, etc.
  const displayName = (conv?.isOfficial || participant?.userId === BRANDTHREAD_AGENT_USER_ID) ? BRANDTHREAD_ASSISTANT_NAME : participant?.nickname || participant?.name || params.participantName || '';
  // Chat details > Theme: a conversation-level property — same background
  // and bubble colors for both participants. Null = Brandthread's existing
  // default monochrome look, completely unchanged.
  const convTheme = getConversationTheme(conv?.themeId);
  const sentBubbleColor = convTheme?.sentBubble ?? theme.accent;
  const sentTextColor = convTheme?.sentText ?? theme.onAccent;
  // The default Monochrome palette's card is the same pure black as the
  // screen, which left received bubbles with no visible fill at all.
  const receivedBubbleColor = convTheme?.receivedBubble
    ?? (theme.cardElevated === theme.background ? `${theme.text}1F` : theme.cardElevated);
  const receivedTextColor = convTheme?.receivedText ?? theme.text;
  const isDisabled = conv?.isFriendshipActive === false;
  // Request mode (Instagram-style): the composer is hidden and replaced with
  // the accept/block/delete bottom panel below until the recipient accepts.
  const isRequestMode = conv?.isRequest === true;
  // Seller side: a request the seller SENT keeps the ordinary composer (the
  // server only blocks the recipient from replying); only the recipient
  // gets the accept/delete/block panel. The buyer side is unchanged.
  // (Seeded preview threads mark "me" with the legacy 'me' id, same as their
  // own messages — see isOwn below.)
  const isRequestSender = isSeller && isRequestMode && !!conv?.requestedBy
    && (conv.requestedBy === myId || conv.requestedBy === MY_USER_ID);
  const requestLocked = isRequestMode && !isRequestSender;
  const canSend = (text.trim().length > 0 || selectedAttachment != null) && !isDisabled && !isSending && !requestLocked;

  // Presence line under the header name. `isOnline`/`lastSeenAt` are the only
  // presence signals ConversationParticipant carries; the backend does not
  // currently populate them (see socialTypes.ts), so that part is simply
  // omitted. "typing…" IS real for an ordinary conversation now — see
  // conv.otherTyping (PATCH/GET /api/conversations/:id/typing) — populated
  // the same way agentTyping is for the agent thread, just from the OTHER
  // human participant's own typing signal instead of a client-local flag.
  const isAgentConv = !!conv?.isOfficial || participant?.userId === BRANDTHREAD_AGENT_USER_ID;
  // Avatar only: the official @brandthread account always wears the bundled B mark.
  const showOfficialMark = isAgentConv || isOfficialAccountId(participant?.userId);
  const statusLine = isAgentConv
    ? (agentTyping ? 'typing…' : 'AI assistant')
    : (conv?.otherTyping ? 'typing…' : (participant?.isOnline ? 'Active now' : statusLineFor(participant)));
  const headerTopPad = useHeaderTopInset();
  // Same reasoning at the bottom: react-native-web never fills in a real
  // bottom safe-area inset (no home-indicator polyfill), so insets.bottom
  // reads 0 on web and the composer sat flush against the viewport edge —
  // a flat floor, same pattern as headerTopPad above.
  const composerBottomPad = Platform.OS === 'web' ? 16 : insets.bottom + SP.sm;

  // Show "View store" button for any seller conversation (resolved or pre-created)
  const convType = conv?.type ?? params.type ?? '';
  const isSellerConv = convType === 'buyer_to_seller'
    || convType === 'buyer_to_seller_product'
    || convType === 'buyer_to_seller_order';
  const sellerUserId = participant?.userId ?? params.participantId ?? '';
  // Whose store the attach picker lists: the seller in the thread (buyer
  // side), or the signed-in seller's OWN store (seller side).
  const storeOwnerId = isSeller ? (userId ?? '') : sellerUserId;
  const canAttachFromStore = isSeller || isSellerConv;

  // The Thread Cash entry point always renders (once the feature flag is
  // on) — it never fully disappears for a non-mutual-follow counterpart —
  // but stays disabled with an explanation until we can confirm mutual
  // follow. This is an affordance check only; see the state's own comment.
  useEffect(() => {
    let cancelled = false;
    if (!threadCashSendEnabled || !sellerUserId) {
      setThreadCashMutual(null);
      return;
    }
    // Preview conversations have no real backend to check against — the
    // whole Thread Cash flow must be clickable end-to-end there, so treat
    // them as an already-confirmed mutual follow.
    if (isPreviewId(conv?.id ?? '')) {
      setThreadCashMutual(true);
      return;
    }
    api.social.status(sellerUserId)
      .then((status) => { if (!cancelled) setThreadCashMutual(status.isMutual); })
      .catch(() => { if (!cancelled) setThreadCashMutual(false); });
    return () => { cancelled = true; };
  }, [threadCashSendEnabled, sellerUserId, conv?.id, api]);
  // UI-only: this must never surface a "checking…" string. While the check
  // is still pending (threadCashMutual === null) a tap is a silent no-op —
  // only a confirmed non-mutual-follow result shows an explainer.
  const threadCashDisabledReason = `You can send Thread Cash to people who follow you back`;

  // ── Load seller products for attachment picker ───────────────────────────────

  async function loadSellerProducts() {
    if (!storeOwnerId) return;
    // A seeded preview thread never calls the real API.
    if (isSeller && conv && isPreviewId(conv.id)) return;
    setProductsLoading(true);
    try {
      const data = await api.products.publicList(storeOwnerId);
      setSellerProducts(data ?? []);
    } catch {
      setSellerProducts([]);
    } finally {
      setProductsLoading(false);
    }
  }

  async function loadSellerPosts() {
    if (!storeOwnerId) return;
    if (isSeller && conv && isPreviewId(conv.id)) return;
    setPostsLoading(true);
    try {
      const data = await api.posts.publicList(storeOwnerId);
      setSellerPosts(data ?? []);
    } catch {
      setSellerPosts([]);
    } finally {
      setPostsLoading(false);
    }
  }

  function openAttachmentPicker() {
    setShowMediaSheet(false);
    if (!isSeller && (!isSellerConv || !sellerUserId)) {
      Alert.alert('Attachments', 'You can attach products or posts when messaging a seller.');
      return;
    }
    setShowAttachmentPicker(true);
    if (sellerProducts.length === 0) {
      loadSellerProducts();
    }
    if (sellerPosts.length === 0) {
      loadSellerPosts();
    }
  }

  // ── Seller side: linked order + this buyer's orders ────────────────────────

  function attachLinkedOrder() {
    if (!conv?.contextOrderId) return;
    setSelectedAttachment({
      type: 'order',
      title: conv.contextOrderNumber ?? 'Order',
      subtitle: conv.contextProductName ?? conv.contextOrderStatus ?? undefined,
      meta: { orderId: conv.contextOrderId },
    });
    setShowMediaSheet(false);
  }

  // `null` = not loaded yet, `[]` = loaded and genuinely empty.
  const [showBuyerOrders, setShowBuyerOrders] = useState(false);
  const [buyerOrders, setBuyerOrders] = useState<BuyerOrderRow[] | null>(null);
  const [buyerOrdersLoading, setBuyerOrdersLoading] = useState(false);
  const [buyerOrdersError, setBuyerOrdersError] = useState(false);

  async function loadBuyerOrders() {
    if (!participant?.userId) { setBuyerOrders([]); return; }
    // Preview threads use their own seeded order history — no network.
    if (conv && isPreviewId(conv.id)) { setBuyerOrders(getSellerPreviewBuyerOrders(conv.id)); return; }
    setBuyerOrdersLoading(true);
    setBuyerOrdersError(false);
    try {
      const rows = await api.orders.listForBuyer(participant.userId);
      setBuyerOrders(rows as BuyerOrderRow[]);
    } catch {
      setBuyerOrdersError(true);
    } finally {
      setBuyerOrdersLoading(false);
    }
  }

  function openBuyerOrders() {
    if (!participant) return;
    setShowBuyerOrders(true);
    if (buyerOrders === null && !buyerOrdersLoading) void loadBuyerOrders();
  }

  // ── Media upload helper ───────────────────────────────────────────────────────

  async function uploadMedia(base64: string, mimeType: string, extension: string): Promise<string> {
    const result = await api.conversations.uploadMedia({ data: base64, mimeType, extension });
    return result.url;
  }

  async function uploadMediaFile(uri: string, mimeType: string, extension: string, onProgress?: (fraction: number) => void): Promise<string> {
    const result = await api.conversations.uploadMediaFile({ uri, mimeType, extension }, onProgress);
    return result.url;
  }

  // ── 1:1 voice / video call ────────────────────────────────────────────────────

  // Seller preview/QA only: ?bt_call=incoming|incoming_video rings a
  // simulated incoming call ~500ms after load so the incoming-call screen
  // can be screenshotted without a second device. A no-op outside the
  // seller dev preview.
  const { simulateIncomingCall } = useCallSession();
  const bootCallPreviewRef = useRef<string | null>(
    isSeller && isSellerDevPreview() && typeof window !== 'undefined' && typeof window.location !== 'undefined'
      ? new URLSearchParams(window.location.search).get('bt_call')
      : null,
  );
  useEffect(() => {
    const bootCallPreview = bootCallPreviewRef.current;
    if (!bootCallPreview || !conv || !participant) return;
    bootCallPreviewRef.current = null;
    const mode: 'voice' | 'video' = bootCallPreview === 'incoming_video' ? 'video' : 'voice';
    const timer = setTimeout(() => {
      simulateIncomingCall({
        conversationId: conv.id,
        surface: 'seller',
        mode,
        peer: { id: participant.userId, name: participant.name, initials: participant.initials, color: participant.color, avatarUri: null },
        me: { id: myId, name: myCallName, initials: myCallInitials, color: theme.accent },
      });
    }, 500);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conv?.id, participant?.userId]);

  function handleStartCall(mode: 'voice' | 'video') {
    if (!conv) { Alert.alert('Not ready', 'Wait for the conversation to load.'); return; }
    const p = participant;
    void startCall({
      conversationId: conv.id,
      surface: isSeller ? 'seller' : 'buyer',
      mode,
      peer: {
        id: p?.userId ?? '',
        name: displayName,
        initials: p?.initials ?? '?',
        color: p?.color ?? theme.accent,
        avatarUri: p?.avatarUri ?? null,
      },
      me: { id: myId, name: myCallName, initials: myCallInitials, color: theme.accent },
    });
  }

  // ── Other-participant profile ─────────────────────────────────────────────────

  // Still referenced elsewhere (e.g. avatar taps) as a direct link straight
  // to their profile, distinct from openChatDetails() below (chat details,
  // reached via the header tap once a conversation is no longer a pending
  // request). #220 moved the request-mode "View profile" pill itself to a
  // direct router.push to /seller-profile — see the pill's onPress below.
  function openParticipantProfile() {
    if (!participant) return;
    const qs = new URLSearchParams({
      userId: participant.userId,
      name: participant.name,
      handle: participant.handle,
      initials: participant.initials,
      color: participant.color,
    });
    router.push(('/buyer-other-profile?' + qs.toString()) as never);
  }

  // ── Chat details ───────────────────────────────────────────────────────────────

  function openChatDetails() {
    if (!conv || !participant) return;
    const qs = new URLSearchParams({
      id: conv.id, role: isSeller ? 'seller' : 'buyer',
      isBlocked: messaging.blockedByMe ? '1' : '0',
      participantUserId: participant.userId,
      participantName: participant.name,
      participantHandle: participant.handle ?? '',
      participantInitials: participant.initials ?? '',
      participantColor: participant.color ?? pickAvatarColor(participant.userId ?? participant.name),
      participantAvatarUri: participant.avatarUri ?? '',
      participantNickname: participant.nickname ?? '',
    });
    router.push(('/conversation-details?' + qs.toString()) as never);
  }

  // Theme system line's "Change" — reopens the picker directly (Instagram's
  // own behavior), rather than just returning to chat details.
  function openThemePicker() {
    if (!conv || !participant) return;
    const qs = new URLSearchParams({
      id: conv.id, role: isSeller ? 'seller' : 'buyer', openTheme: '1',
      participantUserId: participant.userId,
      participantName: participant.name,
      participantInitials: participant.initials ?? '',
      participantColor: participant.color ?? pickAvatarColor(participant.userId ?? participant.name),
      participantAvatarUri: participant.avatarUri ?? '',
    });
    router.push(('/conversation-details?' + qs.toString()) as never);
  }

  // Disappearing-messages system line's "Change"/"Turn on" — a direct
  // quick-toggle (per the task's own brief), not a navigation.
  async function handleQuickToggleDisappearing() {
    if (!conv) return;
    const next = !conv.disappearingEnabled;
    hapticToggle();
    try {
      if (isPreviewId(conv.id)) {
        const localMsg: Message = {
          id: `local-disappearing-${Date.now()}`, conversationId: conv.id,
          fromId: myId, fromName: 'You', fromInitials: 'Y', fromColor: theme.accent,
          text: '', attachment: { type: 'system', title: next ? 'disappearing_on' : 'disappearing_off', meta: { actorId: myId } },
          reactions: [], status: 'sent', ts: Date.now(), deletedForMe: false,
        };
        setPreviewConversationDisappearing(conv.id, next);
        appendPreviewMessage(conv.id, localMsg);
        setConv({ ...conv, disappearingEnabled: next });
        setMessages((prev) => [...prev, localMsg]);
      } else {
        const { message } = await setConversationDisappearing(conv.id, next);
        setConv({ ...conv, disappearingEnabled: next });
        setMessages((prev) => [...prev, message]);
      }
      listScroll.requestScrollToEnd();
    } catch (e) {
      Alert.alert('Couldn’t update disappearing messages', apiErrorMessage(e, 'Please try again.'));
    }
  }

  // ── Request mode: accept / delete / block ───────────────────────────────────
  // Real work happens through lib/requestActions.ts, which is preview-aware —
  // this is the single fix for the app owner's "Accept does nothing" report:
  // the old inbox.tsx `acceptRequest` called the real API unconditionally, so
  // every one of the 3 seeded preview requests (fake `preview-conversation-*`
  // ids) 404'd against the real backend and silently failed.

  async function handleAcceptRequest() {
    if (!conv || requestActionLoading) return;
    hapticPrimaryAction();
    setRequestActionLoading(true);
    const previousConv = conv;
    try {
      if (isSeller) await acceptSellerConversationRequest(conv.id, api);
      else await acceptConversationRequest(conv.id, api);
      hapticSuccessAction();
      setConv({ ...previousConv, isRequest: false });
      // Composer takes the bottom panel's place the instant isRequestMode
      // flips false (see the render below) — hand it the keyboard right
      // away, matching "keyboard ready" in the spec.
      setTimeout(() => textInputRef.current?.focus(), 50);
    } catch (e) {
      // Roll back: the panel stays up and Accept is tappable again.
      setConv(previousConv);
      Alert.alert('Couldn’t accept request', apiErrorMessage(e, 'Please check your connection and try again.'));
    } finally {
      setRequestActionLoading(false);
    }
  }

  function handleDeleteRequest() {
    if (!conv) return;
    hapticDestructiveConfirm();
    const conversationId = conv.id;
    const name = displayName;
    if (isSeller) scheduleDeleteSellerConversationRequest(conversationId, api);
    else scheduleDeleteConversationRequest(conversationId, api);
    showUndo({
      message: `Deleted request from ${name}`,
      undo: () => (isSeller ? undoDeleteSellerConversationRequest(conversationId) : undoDeleteConversationRequest(conversationId)),
      // Match the toast's own visible window to the real undo grace period —
      // see the same fix (and its doc comment) in inbox.tsx's
      // deleteRequestConversation.
      durationMs: DELETE_GRACE_MS,
    });
    goBackOr(router);
  }

  async function handleBlockRequest() {
    if (!conv || !participant) return;
    const confirmed = await confirmDestructiveActionSheet({
      title: `Block ${participant.name}?`,
      message: 'They won’t be able to find your profile, see your posts, comments or stories, or message you. You won’t see theirs either. They aren’t notified.',
      confirmLabel: 'Block',
    });
    if (!confirmed) return;
    hapticDestructiveConfirm();
    try {
      if (isSeller) await blockSellerConversationRequestUser(conv.id, participant);
      else await blockConversationRequestUser(conv.id, participant);
      goBackOr(router);
    } catch (e) {
      Alert.alert('Couldn’t block', apiErrorMessage(e, 'Please check your connection and try again.'));
    }
  }

  // ── Photo / video picker ──────────────────────────────────────────────────────

  async function handlePickPhoto() {
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) { Alert.alert('Permission needed', 'Allow photo library access in Settings.'); return; }
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ImagePicker.MediaTypeOptions.Images,
      allowsMultipleSelection: true,
      selectionLimit: 15,
      quality: 0.9,
    });
    if (result.canceled || !result.assets.length) return;
    setShowMediaSheet(false);
    const localUris = result.assets.map(a => a.uri);
    stageMediaUpload({ type: 'image', uri: localUris[0], title: localUris.length > 1 ? String(localUris.length) + ' photos' : 'Photo', meta: { photoUris: JSON.stringify(localUris), uploading: 'true' } }, async report => {
      const urls: string[] = [];
      for (const [index, asset] of result.assets.entries()) {
        const mime = asset.mimeType === 'image/png' || asset.mimeType === 'image/webp' ? asset.mimeType : 'image/jpeg';
        urls.push(await uploadMediaFile(asset.uri, mime, 'jpg', fraction => report((index + fraction) / result.assets.length)));
      }
      return { type: 'image', uri: urls[0], title: urls.length > 1 ? String(urls.length) + ' photos' : 'Photo', meta: { photoUris: JSON.stringify(urls) } };
    });
  }

  async function handlePickVideo() {
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) { Alert.alert('Permission needed', 'Allow photo library access in Settings.'); return; }
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ImagePicker.MediaTypeOptions.Videos,
      videoMaxDuration: 59,
      quality: 0.9,
    });
    if (result.canceled || !result.assets.length) return;
    const asset = result.assets[0];
    if ((asset.duration ?? 0) > 60000) { Alert.alert('Video too long', 'Choose a video under 1 minute.'); return; }
    if (!asset.uri) { Alert.alert('Couldn’t read that video', 'Please try a different file.'); return; }
    setShowMediaSheet(false);
    const durationLabel = String(Math.round((asset.duration ?? 0) / 1000));
    stageMediaUpload({ type: 'video', uri: asset.uri, title: 'Video clip', meta: { duration: durationLabel, uploading: 'true' } }, async report => {
      const ext = asset.uri.split('.').pop()?.toLowerCase() === 'mov' ? 'mov' : 'mp4';
      const url = await uploadMediaFile(asset.uri, asset.mimeType || 'video/mp4', ext, report);
      return { type: 'video', uri: url, title: 'Video clip', meta: { duration: durationLabel } };
    });
  }

  // ── Voice recording ────────────────────────────────────────────────────────────
  // Instagram DM "Sending an audio message" (mobbin.com/flows/125d5a4c-31d5-
  // 4b05-8f08-2de2c6860c23): recording sends the voice note directly the
  // instant it's released/tapped-send — it doesn't stage into the composer
  // like a photo/video attachment does. See docs/dm-flows.md.
  async function handleVoiceRecorded(result: { uri: string; durationSec: number; waveform: number[] }) {
    if (!conv) return;
    hapticSuccessAction();
    const attachment: MessageAttachment = {
      type: 'voice',
      uri: result.uri,
      title: 'Voice message',
      meta: { duration: String(result.durationSec), waveform: JSON.stringify(result.waveform) },
    };
    // Preview conversations have no real backend to post to — append a
    // local mock message directly, the same way Thread Cash / the agent
    // reply flow above does.
    if (isPreviewId(conv.id)) {
      setMessages((prev) => [...prev, {
        id: `local-voice-${Date.now()}`,
        conversationId: conv.id,
        fromId: myId,
        fromName: 'You',
        fromInitials: 'Y',
        fromColor: theme.accent,
        text: '',
        attachment,
        reactions: [],
        status: 'sent',
        ts: Date.now(),
        deletedForMe: false,
      }]);
      listScroll.requestScrollToEnd();
      return;
    }
    setIsSending(true);
    try {
      await sendMessage(conv.id, '', attachment);
    } catch (e) {
      Alert.alert('Voice message not sent', apiErrorMessage(e, 'Please check your connection and try again.'));
      setIsSending(false);
      return;
    }
    // Sent. A failed refresh must not read as "not sent" (the buyer would
    // record and send it again); the next poll / realtime event catches up.
    try {
      const msgs = await getMessages(conv.id);
      setMessages(msgs);
      listScroll.requestScrollToEnd();
    } catch { /* refreshed later */ } finally {
      setIsSending(false);
    }
  }

  // ── Voice playback ────────────────────────────────────────────────────────────

  async function handlePlayVoice(uri: string, rate: number) {
    if (playingVoiceUri === uri) {
      voicePlayer.pause();
      await voicePlayer.seekTo(0).catch(() => {});
      setPlayingVoiceUri(null);
      return;
    }
    voicePlayer.pause();
    try {
      setPlayingVoiceUri(uri);
      voicePlayer.replace({ uri });
      voicePlayer.playbackRate = rate;
      voicePlayer.play();
    } catch { setPlayingVoiceUri(null); }
  }

  function handleSeekVoice(uri: string, fraction: number, durationSec: number) {
    if (playingVoiceUri !== uri || !durationSec) return;
    void voicePlayer.seekTo(fraction * durationSec).catch(() => {});
  }

  function handleVoiceSpeedChange(uri: string, rate: number) {
    setVoiceSpeed(rate);
    if (playingVoiceUri === uri) {
      try { voicePlayer.playbackRate = rate; } catch { /* best-effort */ }
    }
  }

  // ── Reactions ──────────────────────────────────────────────────────────────────

  function myReaction(msg: Message): ReactionType | null {
    return myReactionIn(msg.reactions, myId) ?? myReactionIn(msg.reactions, MY_USER_ID);
  }

  // Optimistic add/remove: the tapped emoji shows immediately (and the row's
  // own selection state updates), then the real network call runs in the
  // background — rolled back to the pre-tap message list if it fails, so a
  // reaction never silently "sticks" client-side when the server rejected it.
  async function handleReact(msg: Message, type: ReactionType) {
    if (isOutboxMessageId(msg.id)) return;
    // Defense in depth alongside the request-mode guards on the long-press
    // overlay and double-tap-to-like above: reacting is engagement gated
    // behind Accept, so this single choke-point for every reaction mutation
    // (long-press menu, double-tap-like, and the existing-chip re-tap below)
    // refuses to fire while the request is still pending.
    if (!conv || requestLocked) return;
    hapticSelection();
    const prevMessages = messages;
    const { next } = applyOptimisticReaction(msg.reactions, myId, myCallName, type);
    setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, reactions: next } : m)));
    try {
      if (isPreviewId(conv.id)) {
        reactToPreviewMessage(conv.id, msg.id, type, myId, myCallName);
        return;
      }
      await addReaction(conv.id, msg.id, type);
    } catch {
      setMessages(prevMessages);
    }
  }

  function triggerDoubleTapLike(msg: Message, pageX: number, pageY: number) {
    hapticSuccessAction();
    setLikeBurst({ key: Date.now(), x: pageX, y: pageY });
    void handleReact(msg, 'like');
  }

  function handleBubblePress(msg: Message, event: { nativeEvent: { pageX: number; pageY: number } }) {
    // Same request-mode gate as the long-press reaction overlay just below —
    // double-tap-to-like also routes into handleReact(), which fires a real
    // reaction API call for a non-preview conversation id.
    if (requestLocked) return;
    const now = Date.now();
    if (lastTapRef.current.id === msg.id && now - lastTapRef.current.at < DOUBLE_TAP_MS) {
      lastTapRef.current = { id: '', at: 0 };
      triggerDoubleTapLike(msg, event.nativeEvent.pageX, event.nativeEvent.pageY);
    } else {
      lastTapRef.current = { id: msg.id, at: now };
    }
  }

  // ── Attachment renderer (handles image / video / voice inline) ────────────────

  function renderAttachment(att: MessageAttachment, isOwn: boolean) {
    if (att.type === 'image') {
      let uris: string[] = [];
      try { uris = JSON.parse(att.meta?.photoUris ?? '[]'); } catch {}
      if (!uris.length && att.uri) uris = [att.uri];
      if (!uris.length) return null;
      return (
        <View style={s.photoGrid}>
          {uris.slice(0, 4).map((uri, idx) => (
            <PressableScale rippleEnabled={false}
              key={idx}
              style={[s.photoCell, uris.length === 1 && s.photoCellSingle]}
              activeOpacity={0.9}
              onPress={() => setViewerUri(uri)}
              accessibilityLabel={uris.length > 1 ? `View photo ${idx + 1} of ${uris.length}` : 'View photo'}
            >
              <CachedImage source={{ uri }} style={s.photoImg} recyclingKey={uri} />
              {idx === 3 && uris.length > 4 && (
                <View style={s.photoMore}><Text style={s.photoMoreText}>+{uris.length - 4}</Text></View>
              )}
            </PressableScale>
          ))}
        </View>
      );
    }
    if (att.type === 'video') {
      return (
        <PressableScale
          style={s.videoThumb}
          onPress={() => att.uri && setViewerVideoUri(att.uri)}
          accessibilityRole="button"
          accessibilityLabel="Play video message"
        >
          {att.uri ? <CachedImage source={{ uri: att.uri }} style={s.videoThumbImg} recyclingKey={att.uri} /> : null}
          <View style={s.videoPlayOverlay}><Feather name="play-circle" size={36} color="#fff" /></View>
          {att.meta?.duration ? <View style={s.videoDurBadge}><Text style={s.videoDurText}>{att.meta.duration}s</Text></View> : null}
        </PressableScale>
      );
    }
    if (att.type === 'voice') {
      const durationSec = Number(att.meta?.duration ?? 0);
      let waveform: number[] = [];
      try { waveform = JSON.parse(att.meta?.waveform ?? '[]'); } catch {}
      const isPlaying = !!att.uri && playingVoiceUri === att.uri;
      const progress = isPlaying && voicePlayerStatus.duration
        ? Math.max(0, Math.min(1, voicePlayerStatus.currentTime / voicePlayerStatus.duration))
        : 0;
      return (
        <VoiceMessageBubble
          theme={theme}
          waveform={waveform}
          durationSec={durationSec}
          isPlaying={isPlaying}
          progress={progress}
          isOwn={isOwn}
          onTogglePlay={() => att.uri && handlePlayVoice(att.uri, voiceSpeed)}
          onSeek={(fraction) => att.uri && handleSeekVoice(att.uri, fraction, durationSec)}
          onSpeedChange={(rate) => att.uri && handleVoiceSpeedChange(att.uri, rate)}
          onViewTranscription={() => {
            setTranscriptionToast(true);
            setTimeout(() => setTranscriptionToast(false), 2600);
          }}
        />
      );
    }
    // Story reply (Mobbin: Instagram "Replying to a story") — a small
    // square thumbnail of the replied-to slide + "Replied to your story",
    // then the actual reply text renders below as the bubble's own text
    // (unchanged rendering, same as every other message).
    if (att.type === 'story_reply') {
      return (
        <View style={s.storyReplyCard}>
          {att.uri ? (
            <CachedImage source={{ uri: att.uri }} style={s.storyReplyThumb} recyclingKey={att.uri} />
          ) : (
            <View style={[s.storyReplyThumb, { alignItems: 'center', justifyContent: 'center' }]}>
              <Feather name="camera" size={ICON.sm} color={theme.muted} />
            </View>
          )}
          <Text style={s.storyReplyLabel} numberOfLines={1}>{att.title || 'Replied to your story'}</Text>
        </View>
      );
    }

    // 'thread_cash', 'quick_replies', 'agent_card', 'product' and 'order'
    // are all handled in renderItem() before this function is ever called
    // for them — they're standalone rows, not content that belongs inside a
    // chat bubble (see the "Standalone product/order card" comment on
    // renderItem's own product/order branch for why).
    // Default: post / profile card. Only a post with a postId has somewhere
    // to go — everything else renders as a plain, non-interactive card (no
    // press feedback, no chevron, no button role) instead of a dead tap.
    const postId = att.type === 'post' ? att.meta?.postId : undefined;
    const cardBody = (
      <>
        <Feather name={attachmentIcon(att.type)} size={ICON.sm} color={theme.accent} />
        <View style={{ flex: 1, marginLeft: SP.sm }}>
          {att.title ? <Text style={s.attachTitle} numberOfLines={1}>{att.title}</Text> : null}
          {att.subtitle ? <Text style={s.attachSubtitle} numberOfLines={1}>{att.subtitle}</Text> : null}
        </View>
      </>
    );
    if (!postId) {
      return (
        <View
          style={s.attachCard}
          accessible
          accessibilityLabel={[att.title, att.subtitle].filter(Boolean).join(', ') || (att.type === 'profile' ? 'Profile' : 'Post')}
          testID="conversation-attachment-static"
        >
          {cardBody}
        </View>
      );
    }
    return (
      <PressableScale rippleEnabled={false}
        style={s.attachCard}
        activeOpacity={0.7}
        accessibilityRole="button"
        accessibilityLabel={`Open post${att.title ? `: ${att.title}` : ''}`}
        onPress={() => {
          const postAuthorName = att.meta?.authorName ?? participant?.name ?? 'Seller';
          const qs = [
            'postId=' + encodeURIComponent(postId),
            'postAuthorName=' + encodeURIComponent(postAuthorName),
            'postAuthorInitials=' + encodeURIComponent(participant?.initials ?? '?'),
            'postAuthorColor=' + encodeURIComponent(participant?.color ?? theme.accent),
            'postCaption=' + encodeURIComponent(att.title ?? ''),
            'postMediaColor1=' + encodeURIComponent(theme.accentDim),
            'postMediaColor2=' + encodeURIComponent(theme.background),
            'postType=' + encodeURIComponent(att.meta?.mediaType ?? 'photo'),
          ].join('&');
          router.push(('/buyer-post-viewer?' + qs) as never);
        }}
      >
        {cardBody}
        <Feather name="chevron-right" size={ICON.xs} color={theme.muted} />
      </PressableScale>
    );
  }

  function pickProduct(product: SellerProduct) {
    const prices = (product.variants ?? [])
      .map((variant) => variant.priceCents ?? 0)
      .filter((price) => price > 0);
    const lowestPriceCents = prices.length > 0 ? Math.min(...prices) : null;
    const attachment: MessageAttachment = {
      type: 'product',
      title: product.name,
      subtitle: `${lowestPriceCents == null ? 'Product' : formatCents(lowestPriceCents)}${product.category ? ` · ${product.category}` : ''}`,
      accentColor: theme.accent,
      uri: product.images?.[0] ?? undefined,
      meta: { productId: product.id },
    };
    setSelectedAttachment(attachment);
    setShowAttachmentPicker(false);
  }

  function pickPost(post: SellerPost) {
    const attachment: MessageAttachment = {
      type: 'post',
      title: post.caption?.trim() || 'Seller post',
      subtitle: `${displayName} · ${post.mediaType ?? 'post'}`,
      accentColor: theme.accent,
      uri: post.mediaUrl ?? undefined,
      meta: {
        postId: post.id,
        authorName: post.displayName ?? displayName,
        mediaType: post.mediaType ?? 'photo',
      },
    };
    setSelectedAttachment(attachment);
    setShowAttachmentPicker(false);
  }

  // ── Send message ────────────────────────────────────────────────────────────

  /** Sends one freeform (or quick-reply) message to the Brandthread Agent.
   *  Real conversations hit the real AI endpoint; a seeded preview
   *  conversation (no backend to call) uses a canned reply matching the same
   *  tone/content instead — see lib/agentChat.ts. */
  async function sendToAgent(messageText: string) {
    if (!conv) return;
    const optimistic: Message = {
      id: `local-${Date.now()}`,
      conversationId: conv.id,
      fromId: MY_USER_ID,
      fromName: 'You',
      fromInitials: 'Y',
      fromColor: MY_COLOR,
      text: messageText,
      reactions: [],
      status: 'sent',
      ts: Date.now(),
      deletedForMe: false,
    };
    setMessages((prev) => [...prev, optimistic]);
    setAgentTyping(true);
    listScroll.requestScrollToEnd();

    if (isPreviewId(conv.id)) {
      // No backend reachable in preview — canned reply, paced like a real
      // reply so the typing indicator reads naturally.
      const { text: replyText, cardKind } = cannedAgentReply(messageText);
      await new Promise((resolve) => setTimeout(resolve, 900 + Math.random() * 700));
      setAgentTyping(false);
      setMessages((prev) => [...prev, {
        id: `local-agent-${Date.now()}`,
        conversationId: conv.id,
        fromId: participant?.userId ?? BRANDTHREAD_AGENT_USER_ID,
        fromName: displayName,
        fromInitials: participant?.initials ?? 'BT',
        fromColor: participant?.color ?? theme.cardElevated,
        text: replyText,
        attachment: cardKind
          ? { type: 'agent_card', title: cardKind === 'thread_cash' ? 'How Thread Cash works' : 'Go to Discover', meta: { cardKind, deepLink: cardKind === 'thread_cash' ? '/thread-cash' : '/(buyer)/discover' } }
          : undefined,
        reactions: [],
        status: 'read',
        ts: Date.now(),
        deletedForMe: false,
      }]);
      listScroll.requestScrollToEnd();
      return;
    }

    try {
      // Best-effort short timeout so a genuinely unreachable API (e.g. dev
      // web preview with no backend) still falls back gracefully instead of
      // hanging the typing indicator.
      const result = await Promise.race([
        api.brandthreadAgent.sendMessage({ conversationId: conv.id, text: messageText }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 15000)),
      ]);
      const msgs = await getMessages(conv.id);
      setMessages(msgs);
      void result;
    } catch {
      const replyText = 'Couldn’t reach Brandthread just now. Check your connection and try again.';
      setMessages((prev) => [...prev.filter((m) => m.id !== optimistic.id), optimistic, {
        id: `local-agent-fallback-${Date.now()}`,
        conversationId: conv.id,
        fromId: participant?.userId ?? BRANDTHREAD_AGENT_USER_ID,
        fromName: displayName,
        fromInitials: participant?.initials ?? 'BT',
        fromColor: participant?.color ?? theme.cardElevated,
        text: replyText,
        reactions: [],
        status: 'read',
        ts: Date.now(),
        deletedForMe: false,
      }]);
    } finally {
      setAgentTyping(false);
      listScroll.requestScrollToEnd();
    }
  }

  function sendQuickReply(reply: AgentQuickReply) {
    hapticSelection();
    void sendToAgent(reply.value);
  }

  /** Real-time "X is typing…": tells the server I'm composing (once per burst
   *  of keystrokes, not per keystroke) and schedules clearing it after a
   *  short pause — same idea as any chat app's typing indicator, just
   *  polled instead of pushed (see PATCH /api/conversations/:id/typing).
   *  No-ops for a seeded preview thread (no real backend/counterpart) and
   *  the agent thread (its "typing…" is the AI's own, client-driven —
   *  see sendToAgent/setAgentTyping). */
  function sendTypingSignal(hasText: boolean) {
    if (!conv?.id || isPreviewId(conv.id) || conv.isOfficial) return;
    if (typingClearTimerRef.current) { clearTimeout(typingClearTimerRef.current); typingClearTimerRef.current = null; }
    if (hasText) {
      if (!isTypingSentRef.current) {
        isTypingSentRef.current = true;
        api.conversations.setTyping(conv.id, true).catch(() => {});
      }
      typingClearTimerRef.current = setTimeout(() => {
        isTypingSentRef.current = false;
        if (conv?.id) api.conversations.setTyping(conv.id, false).catch(() => {});
      }, 3000);
    } else if (isTypingSentRef.current) {
      isTypingSentRef.current = false;
      api.conversations.setTyping(conv.id, false).catch(() => {});
    }
  }

  function handleChangeText(next: string) {
    setText(next);
    sendTypingSignal(next.trim().length > 0);
  }

  async function handleSend() {
    if (!conv || !canSend) return;
    const t = text.trim();
    const att = selectedAttachment;
    const replyingTo = replyTo;
    setText('');
    setSelectedAttachment(null);
    setReplyTo(null);
    sendTypingSignal(false);

    if (isAgentConv && !att && !replyingTo) {
      await sendToAgent(t);
      return;
    }

    // Preview conversations have no real backend to post to (see the other
    // isPreviewId(conv.id) branches throughout this file, e.g.
    // handleVoiceRecorded/handleQuickToggleDisappearing) — this covers the
    // remaining case those didn't: a plain text/attachment send that also
    // carries a reply (or an attachment, so it skipped the agent branch
    // above). Appends locally, with the same replyToId/replyPreview shape
    // the real API returns, so swipe-to-reply is fully demoable in preview.
    if (isPreviewId(conv.id)) {
      const localMsg: Message = {
        id: `local-${Date.now()}`,
        conversationId: conv.id,
        fromId: myId,
        fromName: 'You',
        fromInitials: myCallInitials,
        fromColor: theme.accent,
        text: t,
        attachment: att ?? undefined,
        replyToId: replyingTo?.id,
        replyPreview: replyingTo?.text,
        replyToAuthorName: replyingTo?.fromName,
        reactions: [],
        status: 'sent',
        ts: Date.now(),
        deletedForMe: false,
      };
      appendPreviewMessage(conv.id, localMsg);
      setMessages((prev) => [...prev, localMsg]);
      listScroll.requestScrollToEnd();
      // Preview-only: the other (simulated) side sends back exactly one
      // short reply so the thread reads as live during a demo — see
      // previewAutoReplyText's own doc comment in lib/previewInbox.ts.
      const convIdAtSend = conv.id;
      setTimeout(() => {
        const reply: Message = {
          id: `local-reply-${Date.now()}`,
          conversationId: convIdAtSend,
          fromId: participant?.userId ?? conv.participants[0]?.userId ?? 'preview-participant',
          fromName: displayName,
          fromInitials: participant?.initials ?? 'B',
          fromColor: participant?.color ?? theme.cardElevated,
          text: previewAutoReplyText(),
          reactions: [],
          status: 'sent',
          ts: Date.now(),
          deletedForMe: false,
        };
        appendPreviewMessage(convIdAtSend, reply);
        setMessages((prev) => [...prev, reply]);
        listScroll.requestScrollToEnd();
      }, previewAutoReplyDelayMs());
      return;
    }

    if (userId && att?.meta?.uploading === 'true') {
      const ticket = pendingUploadRef.current;
      if (!ticket) {
        setText(t); setReplyTo(replyingTo);
        Alert.alert('Upload not ready', 'Choose the media again before sending.');
        return;
      }
      const owner = userId;
      const threadId = conv.id;
      pendingUploadRef.current = null;
      const localId = 'upload-' + Date.now();
      ticket.messageId = localId;
      setMessages(prev => [...prev, {
        id: localId, conversationId: threadId, fromId: myId, fromName: 'You',
        fromInitials: myCallInitials, fromColor: theme.accent, text: t,
        attachment: { ...att, meta: { ...att.meta, uploadProgress: String(ticket.fraction) } },
        reactions: [], status: 'sending', ts: Date.now(), deletedForMe: false,
      }]);
      listScroll.requestScrollToEnd();
      const completed = await ticket.promise;
      if (currentUserRef.current !== owner || currentThreadIdRef.current !== threadId) return;
      if (!completed) {
        setMessages(prev => prev.filter(msg => msg.id !== localId));
        setText(t); setReplyTo(replyingTo);
        Alert.alert('Upload failed', 'Your message was not sent. Choose the media again to retry.');
        return;
      }
      try {
        await enqueueOutboxMessage(owner, threadId, {
          text: t, attachment: completed,
          replyToId: replyingTo && !isOutboxMessageId(replyingTo.id) ? replyingTo.id : undefined,
          replyPreview: replyingTo?.text, replyToAuthorName: replyingTo?.fromName,
        });
      } catch {
        if (currentUserRef.current !== owner || currentThreadIdRef.current !== threadId) return;
        setMessages(prev => prev.filter(msg => msg.id !== localId));
        setText(t); setSelectedAttachment(completed); setReplyTo(replyingTo);
        Alert.alert('Message not saved', 'Your message was not sent. Try again.');
        return;
      }
      if (currentUserRef.current !== owner || currentThreadIdRef.current !== threadId) return;
      setMessages(prev => prev.filter(msg => msg.id !== localId));
      void flushOutboxNow();
      return;
    }
    if (userId) {
      const threadId = conv.id;
      try {
        await enqueueOutboxMessage(userId, threadId, { text: t, attachment: att ?? undefined, replyToId: replyingTo && !isOutboxMessageId(replyingTo.id) ? replyingTo.id : undefined, replyPreview: replyingTo?.text, replyToAuthorName: replyingTo?.fromName });
      } catch {
        // The composer was already cleared: hand the draft back instead of
        // silently losing it (same as the media-upload branch above).
        if (currentUserRef.current !== userId || currentThreadIdRef.current !== threadId) return;
        setText(t); setSelectedAttachment(att); setReplyTo(replyingTo);
        Alert.alert('Message not saved', 'Your message was not sent. Try again.');
        return;
      }
      listScroll.requestScrollToEnd();
      void flushOutboxNow();
      return;
    }
    setIsSending(true);
    try {
      await sendMessage(conv.id, t, att ?? undefined, replyingTo?.id);
    } catch (e) {
      // Seller side: the request was still pending server-side (e.g. a stale
      // load) — swap the composer for the request panel instead of letting
      // a retry 403 again.
      if (isSeller && apiErrorCode(e) === 'REQUEST_NOT_ACCEPTED') {
        setConv((prev) => (prev ? { ...prev, isRequest: true } : prev));
      }
      Alert.alert('Message not sent', apiErrorMessage(e, 'Please check your connection and try again.'));
      setText(t);
      setSelectedAttachment(att);
      setReplyTo(replyingTo);
      setIsSending(false);
      return;
    }
    // Sent. A failed refresh is not a failed send: handing the text back
    // would invite a duplicate; the next poll / realtime event catches up.
    if (userId) void requestContextualPushPermission(userId, api, 'message');
    try {
      const msgs = await getMessages(conv.id);
      setMessages(msgs);
      listScroll.requestScrollToEnd();
    } catch { /* refreshed later */ } finally {
      setIsSending(false);
    }
  }

  // ── Header options ──────────────────────────────────────────────────────────

  function openAgentOptions() {
    if (!participant) return;
    showActionSheet(
      BRANDTHREAD_ASSISTANT_NAME,
      'Brandthread is the app\'s AI assistant. It can make mistakes, so double-check anything important.',
      [
        {
          text: 'Mute',
          onPress: async () => {
            try {
              const { muteUser } = await import('@/services/socialService');
              await muteUser({
                userId: participant.userId, name: BRANDTHREAD_ASSISTANT_NAME,
                handle: participant.handle, initials: participant.initials, color: participant.color,
              });
            } catch {
              Alert.alert('Couldn’t mute', 'Please try again.');
            }
          },
        },
        { text: 'Cancel', style: 'cancel' },
      ],
    );
  }

  function reportParticipant() {
    if (isAgentConv) { openAgentOptions(); return; }
    if (!participant) return;
    router.push(reportHref({
      targetType: 'profile',
      targetId: participant.userId,
      label: participant.name,
      ownerId: participant.userId,
      ownerName: participant.name,
    }) as never);
  }

  function openOptions() {
    // The official, always-pinned Brandthread Agent thread has no Archive or
    // Block — its header ⓘ opens the About sheet instead (agentAboutVisible).
    if (!participant || isAgentConv) return;
    // Alert.alert() with a button array is a silent no-op on web (see
    // components/ui/ActionSheet.tsx's header comment) — this left the
    // header "..." menu completely dead in the web preview. showActionSheet
    // takes the identical { text, onPress, style }[] shape and renders a
    // real themed bottom sheet on every platform.
    showActionSheet('Options', undefined, [
      ...(isSeller ? [{ text: `Orders from ${participant.name}`, onPress: openBuyerOrders }] : []),
      {
        text: 'Archive conversation',
        onPress: async () => {
          // A seeded preview conversation has no real backend record to
          // archive against (archiveConversation() re-fetches the real
          // conversation list first, which would 401 with no signed-in
          // user) — just navigate back.
          if (conv && !isPreviewId(conv.id)) {
            try {
              const { archiveConversation } = await import('@/services/socialService');
              await archiveConversation(conv.id);
            } catch (e) {
              // Used to swallow the failure and navigate back anyway, as if
              // it had archived — stay on the thread and say so instead.
              Alert.alert('Couldn’t archive', apiErrorMessage(e, 'Please try again.'));
              return;
            }
          }
          goBackOr(router);
        },
      },
      messaging.blockedByMe
        ? {
            text: `Unblock ${participant.name}`,
            onPress: async () => {
              // A seeded preview thread applies it locally — no real API call.
              const unblock = conv && isPreviewId(conv.id) ? async () => {} : api.social.unblock;
              if (await confirmUnblock({ userId: participant.userId, name: participant.name }, unblock, showAlert)) {
                setMessaging((current) => ({ ...current, blockedByMe: false }));
              }
            },
          }
        : {
            text: `Block ${participant.name}`,
            style: 'destructive' as const,
            onPress: async () => {
              const block = conv && isPreviewId(conv.id) ? async () => {} : api.social.block;
              if (await confirmBlock({ userId: participant.userId, name: participant.name }, block, showAlert)) {
                setMessaging((current) => ({ ...current, blockedByMe: true }));
              }
            },
          },
      { text: `Report ${participant.name}`, onPress: reportParticipant },
      { text: 'Cancel', style: 'cancel' },
    ]);
  }

  // ── Message long press → reaction bar + actions sheet ───────────────────────

  /** A short label for the elevated bubble clone when a long-pressed message
   *  has no plain text (an image/voice/product card etc.) — the overlay only
   *  needs to read recognizably as "the same bubble", not fully re-render
   *  every attachment type. */
  function sheetAttachmentLabel(msg: Message): string {
    switch (msg.attachment?.type) {
      case 'image': return 'Photo';
      case 'video': return 'Video';
      case 'voice': return 'Voice message';
      case 'product': return msg.attachment.title ?? 'Product';
      case 'order': return msg.attachment.title ?? 'Order';
      case 'post': return msg.attachment.title ?? 'Post';
      default: return '';
    }
  }

  function closeMessageSheet() {
    setActiveSheetMsg(null);
    setReactionAnchor(null);
  }

  /** Measures the long-pressed bubble's window position, then opens the
   *  Glass reaction overlay anchored to it. */
  function openReactionOverlay(msg: Message) {
    hapticSelection();
    const node = bubbleAnchorRefs.current[msg.id];
    if (!node) { setActiveSheetMsg(msg); return; }
    node.measureInWindow((x, y, width, height) => {
      setReactionAnchor({ x, y, width, height });
      setActiveSheetMsg(msg);
    });
  }

  function sheetReply() {
    if (activeSheetMsg) setReplyTo(activeSheetMsg);
    closeMessageSheet();
  }

  function sheetCopy() {
    if (activeSheetMsg) {
      Clipboard.setStringAsync(activeSheetMsg.text);
      hapticPrimaryAction();
      setCopiedToast(true);
      setTimeout(() => setCopiedToast(false), 2000);
    }
    closeMessageSheet();
  }

  function sheetUnsend() {
    const msg = activeSheetMsg;
    closeMessageSheet();
    if (!conv || !msg || isPreviewId(conv.id)) return;
    const threadId = conv.id;
    const ownerId = userId;
    const stillCurrent = () => currentUserRef.current === ownerId && currentThreadIdRef.current === threadId;
    setMessages(previous => previous.filter(item => item.id !== msg.id));
    void api.conversations.unsend(threadId, msg.id).catch(() => {
      if (!stillCurrent()) return;
      setMessages(previous => previous.some(item => item.id === msg.id)
        ? previous : [...previous, msg].sort((a, b) => a.ts - b.ts));
      Alert.alert("Couldn't unsend", 'Messages can be unsent for 10 minutes after sending.');
    }).finally(() => {
      void getMessages(threadId).then(next => { if (stillCurrent()) setMessages(next); }).catch(() => {});
    });
  }

  function sheetDelete() {
    const msg = activeSheetMsg;
    closeMessageSheet();
    hapticDestructiveConfirm();
    if (!conv || !msg) return;
    const queuedClientId = clientIdFromOutboxMessageId(msg.id);
    if (queuedClientId && userId) {
      void discardOutboxMessage(userId, conv.id, queuedClientId).catch(error => {
        Alert.alert('Couldn’t discard message', apiErrorMessage(error, 'Please try again.'));
      });
      return;
    }
    // A seeded preview conversation has no real backend record to delete
    // against — just drop it from local state instead of 401-ing.
    if (isPreviewId(conv.id)) {
      setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, deletedForMe: true } : m)));
      return;
    }
    const threadId = conv.id;
    deleteMessageForMe(threadId, msg.id)
      .then(() => {
        // Deleted: hide it now; a failed refresh must not report the delete as failed.
        setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, deletedForMe: true } : m)));
        return getMessages(threadId).then(setMessages).catch(() => {});
      }, (e) => Alert.alert('Couldn’t delete message', apiErrorMessage(e, 'Please try again.')));
  }

  function sheetReport() {
    const msg = activeSheetMsg;
    closeMessageSheet();
    if (!msg) return;
    router.push(reportHref({
      targetType: 'message',
      targetId: msg.id,
      label: participant ? `Message from ${participant.name}` : 'Message',
      ownerId: participant?.userId,
      ownerName: participant?.name,
    }) as never);
  }

  // ── Render list item ────────────────────────────────────────────────────────

  function renderItem(info: ListRenderItemInfo<ListRow>) {
    const row = renderRow(info);
    if (info.item.type !== 'message') return row;
    const msg = info.item.msg;
    const uploading = msg.attachment?.meta?.uploading === 'true';
    return (
      <View style={msg.id === focusedMessageId ? { backgroundColor: theme.border } : undefined} testID={msg.id === focusedMessageId ? 'conversation-focused-message' : undefined}>
        {row}
        {uploading ? (
          <View style={{ alignItems: 'flex-end', paddingHorizontal: SP.md }}>
            <UploadRing size={24} progress={Number(msg.attachment?.meta?.uploadProgress ?? 0)} color={theme.accent} trackColor={theme.border} />
          </View>
        ) : null}
        {msg.text ? <LinkPreviewCard text={msg.text} enabled={!isPreviewId(conv?.id ?? '')} /> : null}
      </View>
    );
  }

  function renderRow(info: ListRenderItemInfo<ListRow>) {
    const content = renderRowContent(info);
    if (info.item.type === 'message' && info.item.msg.id === highlightMsgId) {
      return (
        <View style={[s.focusedMsg, { backgroundColor: `${theme.text}1F` }]} testID="conversation-focused-message">
          {content}
        </View>
      );
    }
    return content;
  }

  function renderRowContent({ item }: ListRenderItemInfo<ListRow>) {
    if (item.type === 'date') {
      // Plain small gray centered text, like Instagram/Threads — no pill.
      return (
        <View style={s.dateSeparatorWrap}>
          <Text style={s.dateSeparatorText}>{item.date} {formatTime(item.ts)}</Text>
        </View>
      );
    }

    if (item.type === 'unread') {
      return (
        <View style={s.unreadDividerWrap}>
          <View style={s.unreadDividerLine} />
          <Text style={s.unreadDividerText}>Unread messages</Text>
          <View style={s.unreadDividerLine} />
        </View>
      );
    }

    if (item.type === 'call_log') {
      return (
        <View style={[s.msgOuter, { justifyContent: 'flex-start', marginTop: 12 }]}>
          <CallLogBubble entry={item.entry} onCallBack={() => handleStartCall(item.entry.mode)} />
        </View>
      );
    }

    const { msg, isFirstInGroup, isLastInGroup } = item;
    const isOwn = msg.fromId === myId || msg.fromId === MY_USER_ID;

    // Chat details > Theme / Disappearing messages: a centered system line,
    // not a bubble — "You changed the theme to [Name]. Change" / "You turned
    // on/off disappearing messages. Change"/"Turn on".
    if (msg.attachment?.type === 'system') {
      return (
        <SystemLine
          msg={msg}
          isOwn={isOwn}
          theme={theme}
          onOpenThemePicker={openThemePicker}
          onQuickToggleDisappearing={handleQuickToggleDisappearing}
        />
      );
    }

    // Group reactions by kind for the chip summary under the bubble.
    const reactionEntries = groupReactionCounts(msg.reactions);
    const mine = myReaction(msg);
    const topReactor = msg.reactions[msg.reactions.length - 1];

    const isRead = msg.status === 'read' || !!msg.readAt;

    // Quick replies and a Thread Cash send are their own standalone rows —
    // not chat text, so they never get the colored/padded bubble treatment
    // (a gray "bubble around" a button row or a payment card just reads as
    // ugly, cramped chrome). Handled before the normal bubble render below.
    if (msg.attachment?.type === 'quick_replies') {
      const options = parseQuickReplies(msg.attachment.meta?.optionsJson);
      return (
        <View>
        {/* The message's own text (e.g. the welcome's closing line) sits
            above its chips instead of being dropped. */}
        {msg.text ? (
          <View style={{ paddingLeft: BUBBLE_COLUMN_LEFT, paddingRight: SP.md, marginTop: isFirstInGroup ? 12 : 2 }}>
            <View style={{ maxWidth: BUBBLE_MAX }}>
              <View style={[s.bubble, { backgroundColor: receivedBubbleColor, alignSelf: 'flex-start' }]}>
                <Text style={[s.msgText, { color: receivedTextColor }]}>{msg.text}</Text>
              </View>
            </View>
          </View>
        ) : null}
        <View style={[s.quickReplyOuterRow, { marginTop: msg.text ? 8 : isFirstInGroup ? 12 : 2 }]}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            // Starts flush with the bubble column (contentInset-style left
            // padding) instead of being clipped or right-anchored — nothing
            // is cut off at rest, and it scrolls right if it overflows.
            contentContainerStyle={s.quickReplyScrollContent}
            ref={(ref) => { quickReplyScrollRefs.current[msg.id] = ref; }}
          >
            {options.map((opt) => (
              <View key={opt.label} style={s.quickReplyChipWrap}>
                <Chip label={opt.label} selected={false} onPress={() => sendQuickReply(opt)} testID={`quick-reply-${opt.label}`} bounce={false} variant="quickReply" />
              </View>
            ))}
          </ScrollView>
        </View>
        </View>
      );
    }

    // An agent info/deep-link card (e.g. "How Thread Cash works") is the
    // same "full-width card, coin-in-circle icon, bold title, subtitle,
    // chevron" treatment, standalone — not squeezed into the bubble along
    // with whatever text follows it in the same message.
    if (msg.attachment?.type === 'agent_card') {
      const att = msg.attachment;
      const deepLink = att.meta?.deepLink;
      const cardKind = att.meta?.cardKind;
      return (
        <View style={{ marginTop: isFirstInGroup ? 12 : 2, paddingLeft: BUBBLE_COLUMN_LEFT, paddingRight: SP.md }}>
          {/* Reply text first, then its deep-link card. */}
          {msg.text ? (
            <View style={{ flexDirection: 'row', justifyContent: isOwn ? 'flex-end' : 'flex-start', marginBottom: 6 }}>
              <View style={{ maxWidth: BUBBLE_MAX }}>
                <View style={[s.bubble, { backgroundColor: isOwn ? sentBubbleColor : receivedBubbleColor, alignSelf: isOwn ? 'flex-end' : 'flex-start' }]}>
                  <Text style={[s.msgText, { color: isOwn ? sentTextColor : receivedTextColor }]}>{msg.text}</Text>
                </View>
              </View>
            </View>
          ) : null}
          <PressableScale rippleEnabled={false}
            bounce={false}
            style={[s.agentCardOuter, { backgroundColor: theme.cardElevated, borderColor: theme.border }]}
            activeOpacity={deepLink ? 0.7 : 1}
            onPress={() => { if (deepLink) router.push(deepLink as never); }}
            accessibilityRole={deepLink ? 'link' : 'text'}
            accessibilityLabel={[att.title, att.subtitle].filter(Boolean).join(', ') || 'Brandthread Agent card'}
          >
            <View style={[s.agentCardIconCircle, { backgroundColor: theme.accentDim }]}>
              {cardKind === 'thread_cash' ? (
                <ThreadCashBillIcon size={18} />
              ) : (
                <Feather
                  name={cardKind === 'product' ? 'shopping-bag' : cardKind === 'profile' ? 'user' : cardKind === 'link' ? 'arrow-up-right' : 'compass'}
                  size={18}
                  color={theme.accent}
                />
              )}
            </View>
            <View style={{ flex: 1, marginLeft: SP.sm }}>
              {att.title ? <Text style={s.attachTitle} numberOfLines={1}>{att.title}</Text> : null}
              {att.subtitle ? <Text style={s.attachSubtitle} numberOfLines={2}>{att.subtitle}</Text> : null}
            </View>
            {deepLink && <Feather name="chevron-right" size={ICON.xs} color={theme.muted} />}
          </PressableScale>
        </View>
      );
    }

    if (msg.attachment?.type === 'thread_cash') {
      const transferId = msg.attachment.meta?.transferId ?? '';
      const senderId = msg.attachment.meta?.senderId ?? '';
      const amountCents = Number(msg.attachment.meta?.amountCents ?? 0);
      const status = threadCashOverrides[transferId] ?? ((msg.attachment.meta?.status as ThreadCashTransferStatus) ?? 'pending');
      return (
        <View style={{ marginTop: isFirstInGroup ? 12 : 2, paddingLeft: BUBBLE_COLUMN_LEFT, paddingRight: SP.md }}>
          <ThreadCashMessageCard
            amountCents={amountCents}
            note={msg.attachment.meta?.note || null}
            status={status}
            isRecipient={senderId !== myId}
            isSender={senderId === myId}
            onClaim={async () => {
              try {
                await api.threadCash.claim({ transferId });
                setThreadCashOverrides((prev) => ({ ...prev, [transferId]: 'claimed' }));
                celebrateThreadCash({ amount: amountCents, from: displayName });
              } catch (e: unknown) {
                Alert.alert('Could not claim', errorMessageOr(e, 'Please try again.'));
                throw e;
              }
            }}
            onCancel={senderId === myId ? async () => {
              try {
                await api.threadCash.cancel({ transferId });
                setThreadCashOverrides((prev) => ({ ...prev, [transferId]: 'cancelled' }));
              } catch (e: unknown) {
                Alert.alert('Could not cancel', errorMessageOr(e, 'Please try again.'));
                throw e;
              }
            } : undefined}
          />
          {/* A free-text note sent alongside the transfer renders as its own
              ordinary chat bubble underneath the card, never merged into it. */}
          {msg.text ? (
            <View style={{ flexDirection: 'row', justifyContent: isOwn ? 'flex-end' : 'flex-start', marginTop: 4 }}>
              <View style={{ maxWidth: BUBBLE_MAX }}>
                <View style={[s.bubble, { backgroundColor: isOwn ? sentBubbleColor : receivedBubbleColor, alignSelf: isOwn ? 'flex-end' : 'flex-start' }]}>
                  <Text style={[s.msgText, { color: isOwn ? sentTextColor : receivedTextColor }]}>{msg.text}</Text>
                </View>
              </View>
            </View>
          ) : null}
        </View>
      );
    }

    // Standalone product/order card (Dev's chat-card-redesign feedback) —
    // NEVER rendered inside the text-message bubble. Bubbles are only for
    // actual text, so this uses the exact same msgOuter row + avatar +
    // left/right alignment a text bubble uses just below, but swaps the
    // bubble for the free-floating ChatAttachmentCard (no border, no bubble
    // wrapper, one tap target for the whole card). See
    // components/chat/ChatAttachmentCard.tsx.
    if (msg.attachment?.type === 'product' || msg.attachment?.type === 'order') {
      const att = msg.attachment;
      const isProduct = att.type === 'product';
      const unavailable = isProduct && att.meta?.unavailable === 'true';
      const orderId = att.meta?.orderId;
      const rawStatus = att.meta?.status;
      const uiStatus = !isProduct && rawStatus ? dbStatusToOrderStatus(rawStatus) : null;
      const trackingNumber = att.meta?.trackingNumber;
      const trackingUrl = !isProduct && trackingNumber ? carrierTrackingUrl(att.meta?.carrier, trackingNumber) : null;
      const footerLabel = isProduct ? 'View' : (trackingUrl ? 'Track' : 'View');
      const footerIcon = !isProduct && trackingUrl ? 'external-link' : 'chevron-right';
      const accessibilityLabel = isProduct
        ? `${att.title ?? 'Product'}, ${unavailable ? 'no longer available' : att.subtitle ?? ''}, View`
        : `${att.title ?? 'Order'}${uiStatus ? `, ${orderStatusBadgeLabel(uiStatus)}` : ''}, ${footerLabel}`;
      return (
        <View style={[s.msgOuter, { justifyContent: isOwn ? 'flex-end' : 'flex-start', marginTop: isFirstInGroup ? 12 : 2 }]}>
          {!isOwn && (
            isLastInGroup ? (
              showOfficialMark ? (
                <BrandthreadAvatar size={28} />
              ) : participant?.avatarUri ? (
                <CachedImage source={{ uri: participant.avatarUri }} style={s.msgAvatar} />
              ) : (
                <View style={[s.msgAvatar, { backgroundColor: msg.fromColor }]}>
                  {participant?.avatarUri ? (
                    <CachedImage source={{ uri: participant.avatarUri }} style={s.msgAvatarImage} />
                  ) : (
                    <Text style={s.msgAvatarInitials}>{msg.fromInitials}</Text>
                  )}
                </View>
              )
            ) : <View style={s.msgAvatarSpacer} />
          )}
          <ChatAttachmentCard
            theme={theme}
            isMe={isOwn}
            imageUri={isProduct ? att.uri : undefined}
            icon={isProduct ? 'shopping-bag' : 'package'}
            iconColor={theme.accent}
            title={att.title || (isProduct ? 'Product' : 'Order')}
            priceLabel={isProduct ? att.subtitle : undefined}
            statusBadge={!isProduct && uiStatus ? (
              <StatusBadge label={orderStatusBadgeLabel(uiStatus)} variant={orderStatusBadgeVariant(uiStatus)} small />
            ) : (!isProduct && !uiStatus && att.subtitle ? (
              <Text style={[s.attachSubtitle, { marginTop: 0 }]} numberOfLines={1}>{att.subtitle}</Text>
            ) : undefined)}
            unavailable={unavailable}
            footerLabel={footerLabel}
            footerIcon={footerIcon}
            testID={isProduct ? 'product-card-attachment' : 'order-card-attachment'}
            accessibilityLabel={accessibilityLabel}
            onPress={() => {
              if (isProduct) {
                const pid = att.meta?.productId;
                if (pid) router.push(('/buyer-product-detail?productId=' + pid) as never);
              } else if (trackingUrl) {
                Linking.openURL(trackingUrl).catch(() => {});
              } else if (isSeller) {
                router.push((orderId ? '/order-detail?id=' + orderId : '/(tabs)/orders') as never);
              } else if (orderId) {
                router.push(('/buyer-order-detail?id=' + orderId) as never);
              } else {
                router.navigate('/(buyer)/orders' as never);
              }
            }}
          />
        </View>
      );
    }

    const removedByModeration = isSeller && (msg as { removedByModeration?: boolean }).removedByModeration === true;
    return (
      <View style={[s.msgOuter, { justifyContent: isOwn ? 'flex-end' : 'flex-start', marginTop: isFirstInGroup ? 12 : 2 }]}>
        {/* Other-user avatar — only on the last bubble of a run, vertically
            aligned with it (s.msgOuter is alignItems: 'flex-end'). */}
        {!isOwn && (
          isLastInGroup ? (
            showOfficialMark ? (
              <BrandthreadAvatar size={28} />
            ) : participant?.avatarUri ? (
              <CachedImage source={{ uri: participant.avatarUri }} style={s.msgAvatar} />
            ) : (
              <View style={[s.msgAvatar, { backgroundColor: msg.fromColor }]}>
                {participant?.avatarUri ? (
                  <CachedImage source={{ uri: participant.avatarUri }} style={s.msgAvatarImage} />
                ) : (
                  <Text style={s.msgAvatarInitials}>{msg.fromInitials}</Text>
                )}
              </View>
            )
          ) : <View style={s.msgAvatarSpacer} />
        )}

        <View
          style={{ maxWidth: BUBBLE_MAX }}
          collapsable={false}
          ref={(r) => { bubbleAnchorRefs.current[msg.id] = r; }}
        >
          {/* Bubble — wrapped in a short swipe-right-to-reply gesture (see
              SwipeToReplyBubble's own doc comment for the tap/long-press
              disambiguation, borrowed from components/inbox/InboxSwipeRow.tsx). */}
          <SwipeToReplyBubble
            testID={`conversation-bubble-swipe-${msg.id}`}
            disabled={isDisabled || requestLocked || messaging.blockedByMe || messaging.unavailable || removedByModeration}
            iconColor={theme.muted}
            iconBg={theme.cardElevated}
            onReply={() => { setReplyTo(msg); }}
          >
          <PressableScale rippleEnabled={false}
            bounce={false}
            testID={`conversation-bubble-${msg.id}`}
            activeOpacity={0.88}
            onPress={(e) => handleBubblePress(msg, e)}
            // Reacting is a form of engagement Instagram gates behind
            // Accept, same as swipe-to-reply just above (SwipeToReplyBubble's
            // own `disabled={isRequestMode}`) and the hidden composer below —
            // without this, long-pressing a not-yet-accepted request's
            // message would still fire a real POST /reactions call (see
            // handleReact's `await addReaction(conv.id, ...)` for a non-
            // preview conversation id), silently exposing an action the
            // request-mode UI otherwise fully hides.
            onLongPress={requestLocked || removedByModeration ? undefined : () => openReactionOverlay(msg)}
            delayLongPress={280}
            // Voice and (multi-photo) image attachments each render their
            // own interactive control inside this bubble
            // (VoiceMessageBubble's play/scrub/speed buttons; each photo
            // cell below is its own PressableScale, opening the full-screen
            // MediaViewer — item 74 found this same class of bug already
            // present for image attachments and fixed it here). Product and
            // order cards no longer render inside this bubble at all — see
            // renderItem's standalone product/order branch above.
            // On web, accessibilityRole="button" makes react-native-web
            // render an actual <button>, and a <button> cannot legally
            // contain other interactive controls (the HTML nested-button
            // rule) — so those controls silently break the DOM tree even
            // though there's only ever one logical tap target per row. Drop
            // the role for both attachment kinds so the bubble renders as a
            // plain, still fully tappable/long-pressable <div> instead.
            accessibilityRole={
              msg.attachment?.type === 'voice'
              || msg.attachment?.type === 'image'
                ? 'none' : 'button'
            }
            accessibilityLabel={isOwn ? 'Your message' : `Message from ${msg.fromName}`}
            accessibilityHint="Double tap to like, or touch and hold for more actions"
            style={[
              s.bubble,
              {
                backgroundColor: isOwn ? sentBubbleColor : receivedBubbleColor,
                // IG-style grouping: the corner touching an adjacent bubble
                // in the same group (same side as the avatar column) is
                // reduced to 6pt; every outer corner stays the full 18pt.
                // Shared with app/seller-conversation.tsx via chatGrouping.ts
                // so a grouped run looks identical from both sides of the
                // same thread.
                ...groupCornerRadii(isOwn, isFirstInGroup, isLastInGroup, RADIUS.lg),
                alignSelf: isOwn ? 'flex-end' : 'flex-start',
                shadowColor: theme.shadowColor,
                shadowOffset: { width: 0, height: 2 },
                shadowOpacity: isOwn ? 0.16 : 0.08,
                shadowRadius: 0,
                elevation: 2,
              },
            ]}
          >
            {/* Quoted reply */}
            {msg.replyToId && !removedByModeration ? (
              <View style={[s.replyQuote, { borderLeftColor: isOwn ? theme.onAccent : theme.accent }]}>
                <Text style={[s.replyQuoteText, { color: isOwn ? `${theme.onAccent}CC` : theme.muted }]} numberOfLines={1}>
                  {msg.replyPreview ?? messagePreviewText(messages.find(m => m.id === msg.replyToId) ?? {})}
                </Text>
              </View>
            ) : null}

            {/* Attachment */}
            {msg.attachment && !removedByModeration && renderAttachment(msg.attachment, isOwn)}

            {/* Text */}
            {removedByModeration ? (
              <Text style={[s.msgText, { color: isOwn ? sentTextColor : theme.muted, fontStyle: 'italic' }]}>{REMOVED_MESSAGE_TEXT}</Text>
            ) : msg.text ? (
              <Text style={[s.msgText, { color: isOwn ? sentTextColor : receivedTextColor }]}>{msg.text}</Text>
            ) : null}

            {/* Inline bottom-right timestamp + read receipt (last bubble of a run) */}
            {isLastInGroup && (
              <View style={s.bubbleMeta}>
                <Text style={[s.bubbleTime, { color: isOwn ? `${theme.onAccent}B0` : theme.muted }]}>
                  {formatTime(msg.ts)}
                </Text>
                {isOwn && msg.status !== 'failed' && (
                  msg.status === 'sending' ? (
                    <Feather name="clock" size={11} color={`${theme.onAccent}B0`} style={s.receiptIcon} />
                  ) : (
                    <View style={s.receiptChecks}>
                      <Feather name="check" size={11} color={isRead ? theme.onAccent : `${theme.onAccent}B0`} />
                      {isRead && <Feather name="check" size={11} color={theme.onAccent} style={{ marginLeft: -7 }} />}
                    </View>
                  )
                )}
              </View>
            )}

            {/* Failed / retry */}
            {isOwn && msg.status === 'failed' && (
              <PressableScale rippleEnabled={false}
                onPress={() => { if (!conv) return; const queuedId = clientIdFromOutboxMessageId(msg.id); if (queuedId && userId) { void retryOutboxMessage(userId, conv.id, queuedId).then(() => flushOutboxNow()); return; } void retryMessage(conv.id, msg.id).catch(() => {}); }}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                style={s.retryRow}
                accessibilityRole="button"
                accessibilityLabel="Message not sent. Retry"
              >
                <Feather name="alert-circle" size={11} color={theme.error} />
                <Text style={[s.retryText, { color: theme.error }]}>Tap to retry</Text>
              </PressableScale>
            )}
          </PressableScale>
          </SwipeToReplyBubble>

          {/* Reaction chip summary */}
          {reactionEntries.length > 0 && (
            <View style={[s.reactionsRow, isOwn ? { alignSelf: 'flex-end' } : { alignSelf: 'flex-start' }]}>
              {reactionEntries.map(([kind, count]) => (
                <PressableScale rippleEnabled={false}
                  key={kind}
                  style={[
                    s.reactionChip,
                    { backgroundColor: mine === kind ? theme.accentDim : theme.card, borderColor: mine === kind ? theme.accent : theme.border },
                  ]}
                  onPress={() => handleReact(msg, kind)}
                  activeOpacity={0.7}
                  testID={`reaction-chip-${msg.id}-${kind}`}
                  accessibilityRole="button"
                  accessibilityLabel={`${kind} reaction${count > 1 ? `, ${count}` : ''}`}
                  accessibilityState={{ selected: mine === kind }}
                >
                  <ReactionGlyph type={kind} size={12} color={mine === kind ? theme.accent : theme.muted} />
                  <Text style={[s.reactionCount, { color: mine === kind ? theme.accent : theme.muted }]}>
                    {count > 1 ? count : reactionAuthorName(topReactor ?? { fromName: '' }).split(' ')[0]}
                  </Text>
                </PressableScale>
              ))}
            </View>
          )}

          {/* Seen receipt (Mobbin: Instagram DM "Seen just now" —
              mobbin.com/screens/674b1826-5513-4f83-ad23-89b4454e2129). Real
              conversation-level readAt from the backend, not a fake
              indicator — see lib/chatGrouping.ts's isSeenReceipt for the
              exact granularity this reflects. Shows once, under my own
              most recent message, once they've read up through it. */}
          {isOwn && msg.id === lastOwnMsgId && !!msg.readAt && (
            <Text style={s.seenReceipt}>
              Seen {formatTime(new Date(msg.readAt!).getTime())}
            </Text>
          )}
        </View>
      </View>
    );
  }

  // ── Main render ─────────────────────────────────────────────────────────────

  const visibleMessages = mergeOutboxIntoThread(messages.filter(m => !m.deletedForMe), outboxEntries.map(entry => outboxEntryToMessage(entry, { fromId: myId, fromName: myCallName, fromInitials: myCallInitials, fromColor: MY_COLOR })));
  const listData = mergeCallLogRows(buildListRows(visibleMessages, unreadDividerId), callLog);
  const listDataRef = useRef(listData);
  listDataRef.current = listData;
  const [focusedMessageId, setFocusedMessageId] = useState<string | null>(null);
  const focusHoldRef = useRef<number | null>(null);
  const focusScrollIdRef = useRef<string | null>(null);
  useFocusEffect(useCallback(() => {
    const target = takePendingChatFocus(conv?.id);
    if (!target) return;
    const index = messageRowIndex(listDataRef.current, target);
    if (index < 0) return;
    focusHoldRef.current = messages.length;
    focusScrollIdRef.current = target;
    setFocusedMessageId(target);
    requestAnimationFrame(() => flatListRef.current?.scrollToIndex({ index, viewPosition: 0.5, animated: true }));
    const timer = setTimeout(() => setFocusedMessageId(null), CHAT_FOCUS_HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, [conv?.id, messages.length]));
  useEffect(() => {
    focusHoldRef.current = null; focusScrollIdRef.current = null; setFocusedMessageId(null);
    searchFocusHoldRef.current = false;
  }, [userId, params.id]);

  // New focusMessageId (first open, or another search result) → queue it.
  useEffect(() => {
    if (!params.focusMessageId) return;
    focusPendingRef.current = params.focusMessageId;
    hasScrolledToUnreadRef.current = true;
  }, [params.focusMessageId]);

  useEffect(() => {
    const target = focusPendingRef.current;
    if (!target) return;
    const idx = listData.findIndex(r => r.type === 'message' && r.msg.id === target);
    if (idx < 0) return;
    focusPendingRef.current = null;
    // Hold the stick-to-bottom scrolls on the found message until a new
    // message arrives (released in the messages.length effect above).
    searchFocusHoldRef.current = true;
    focusHoldLenRef.current = messages.length;
    const scrollTimer = setTimeout(() => {
      flatListRef.current?.scrollToIndex({ index: idx, animated: true, viewPosition: 0.5 });
      setHighlightMsgId(target);
    }, 200);
    const clearTimer = setTimeout(() => setHighlightMsgId(null), 1800);
    return () => { clearTimeout(scrollTimer); clearTimeout(clearTimer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listData.length, params.focusMessageId]);

  useEffect(() => {
    if (!unreadDividerId || hasScrolledToUnreadRef.current) return;
    const idx = listData.findIndex(r => r.type === 'unread');
    if (idx < 0) return;
    hasScrolledToUnreadRef.current = true;
    const timer = setTimeout(() => {
      flatListRef.current?.scrollToIndex({ index: idx, animated: true, viewPosition: 0.25 });
    }, 150);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unreadDividerId, listData.length]);

  const myReactionOnSheet = activeSheetMsg ? myReaction(activeSheetMsg) : null;
  const isOwnSheetMsg = activeSheetMsg
    ? (activeSheetMsg.fromId === myId || activeSheetMsg.fromId === MY_USER_ID)
    : false;

  const attachmentChip = selectedAttachment && (() => {
            const uploadingMedia = selectedAttachment.meta?.uploading === 'true';
            const isMedia = selectedAttachment.type === 'image' || selectedAttachment.type === 'video';
            return (
            <View style={s.selectedAttachment} testID="conversation-selected-attachment">
              {isMedia ? (
                <MediaUploadThumb
                  type={selectedAttachment.type as 'image' | 'video'}
                  uri={selectedAttachment.type === 'image' ? selectedAttachment.uri : undefined}
                  uploading={uploadingMedia}
                  progress={uploadProgress ?? undefined}
                  size={40}
                  ringColor={theme.accent}
                  iconColor={theme.muted}
                  trackColor={theme.border}
                />
              ) : isUploading ? (
                <UploadRing size={22} color={theme.accent} trackColor={theme.border} />
              ) : (
                <Feather
                  name={
                    selectedAttachment.type === 'voice' ? 'mic' :
                    selectedAttachment.type === 'post'  ? 'image' :
                    selectedAttachment.type === 'order' ? 'package' : 'shopping-bag'
                  }
                  size={ICON.sm}
                  color={theme.accent}
                />
              )}
              <View style={{ flex: 1, marginLeft: SP.sm }}>
                <Text style={s.selectedAttachmentLabel}>
                  {
                    uploadingMedia ? 'Uploading…' :
                    selectedAttachment.type === 'image' ? 'Photo attached' :
                    selectedAttachment.type === 'video' ? 'Video attached' :
                    selectedAttachment.type === 'voice' ? 'Voice message' :
                    selectedAttachment.type === 'post'  ? 'Post attached'  :
                    selectedAttachment.type === 'order' ? 'Order attached' : 'Product attached'
                  }
                </Text>
                <Text style={s.selectedAttachmentTitle} numberOfLines={1}>
                  {selectedAttachment.title}
                </Text>
              </View>
              <PressableScale rippleEnabled={false}
                onPress={() => { mediaUploadTokenRef.current++; setSelectedAttachment(null); }}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                accessibilityRole="button"
                accessibilityLabel={uploadingMedia ? 'Cancel upload' : 'Remove attachment'}
                testID="conversation-selected-attachment-remove"
              >
                <Feather name="x" size={ICON.sm} color={theme.muted} />
              </PressableScale>
            </View>
            );
          })();

  // Reply preview — Mobbin: Instagram "Replying to a message".
  const replyBanner = replyTo && !requestLocked && !messaging.blockedByMe && !messaging.unavailable ? (
        <ReplyBanner
          testID="conversation-reply-banner"
          theme={theme}
          fromName={replyTo.fromName}
          previewText={messagePreviewText(replyTo)}
          onCancel={() => setReplyTo(null)}
        />
      ) : null;

  if (!isLoading && !conv) {
    return <View style={s.root}>
      <ScreenHeader title="Messages" onBack={() => goBackOr(router, isSeller ? '/seller-inbox' : '/(buyer)/inbox')} />
      <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', gap: 16 }}>
        <Text style={{ color: theme.text }}>{loadFailed ? "Couldn't load this conversation." : 'Conversation not found'}</Text>
        {loadFailed ? <PressableScale onPress={() => { void loadData(); }} accessibilityRole="button" accessibilityLabel="Retry loading conversation">
          <Text style={{ color: theme.text }}>Try again</Text>
        </PressableScale> : null}
      </View>
    </View>;
  }

  return (
    <KeyboardAvoidingView
      style={s.root}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      keyboardVerticalOffset={0}
    >
      {/* Chat details > Theme: the conversation's background, behind
          everything else, only when a theme is actually applied — an
          un-themed chat's background is untouched (s.root's own theme.background). */}
      {convTheme && (
        <LinearGradient
          colors={convTheme.gradient}
          style={StyleSheet.absoluteFill}
          testID="conversation-theme-background"
        />
      )}

      {/* Plain flat header — no card, no pill, no background decoration.
          Sits directly on the theme background with a hairline border
          underneath instead of a floating "glass" card. */}
      <View style={[s.headerWrap, { paddingTop: headerTopPad + SP.xs, paddingRight: SP.md + insets.right }]}>
        <View style={s.headerLeftGroup}>
          <PressableScale rippleEnabled={false}
            onPress={() => { hapticPrimaryAction(); goBackOr(router); }}
            style={s.roundBtn}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            testID="conversation-back"
            accessibilityRole="button"
            accessibilityLabel="Back"
          >
            <Feather name="arrow-left" size={ICON.md} color={theme.text} />
          </PressableScale>

          {/* PressableScale forwards `style` only to its inner Animated.View,
              never to the outer Pressable node that actually participates in
              headerLeftGroup's row layout — so the flex/minWidth constraint
              that lets the name truncate has to live on a plain wrapping
              View instead of on the PressableScale (headerCenter) itself.
              Same root cause as the Messages-button width bug and
              app/seller-conversation.tsx's identical header fix. */}
          <View style={s.headerCenterWrap}>
            <PressableScale rippleEnabled={false}
              style={s.headerCenter}
              activeOpacity={participant ? 0.7 : 1}
              disabled={!participant}
              onPress={() => { hapticPrimaryAction(); openChatDetails(); }}
              testID="conversation-header-name"
              accessibilityRole="button"
              accessibilityLabel={`${displayName} — chat details`}
            >
              {participant && (
                <View style={s.headerAvatarWrap} testID="conversation-avatar">
                  {showOfficialMark ? (
                    <BrandthreadAvatar size={32} />
                  ) : participant.avatarUri ? (
                    <CachedImage source={{ uri: participant.avatarUri }} style={s.headerAvatarCircle} testID="conversation-avatar-image" />
                  ) : (
                    <View style={[s.headerAvatarCircle, { backgroundColor: participant.color }]}>
                      {participant.avatarUri ? (
                        <CachedImage source={{ uri: participant.avatarUri }} style={s.headerAvatarImage} />
                      ) : (
                        <Text style={s.headerAvatarInitials}>{participant.initials}</Text>
                      )}
                    </View>
                  )}
                  {participant.isOnline && <View style={[s.headerAvatarOnlineDot, { backgroundColor: ONLINE_GREEN }]} />}
                </View>
              )}
              <View style={s.headerTextCol}>
                <View style={s.headerNameRow}>
                  <Text style={s.headerName} numberOfLines={1} ellipsizeMode="tail">{displayName}</Text>
                  {isAgentConv && (
                    <View style={s.headerAiBadgeRow} testID="conversation-official-badge">
                      <Feather name="check-circle" size={14} color={theme.accent} style={{ marginLeft: 4 }} />
                      <View style={[s.headerAiTag, { backgroundColor: theme.accentDim }]}>
                        <Text style={[s.headerAiTagText, { color: theme.accent }]}>AI</Text>
                      </View>
                    </View>
                  )}
                </View>
                {statusLine ? (
                  <Text style={[s.headerStatusLine, { color: theme.muted }]} numberOfLines={1}>
                    {statusLine}
                  </Text>
                ) : null}
              </View>
            </PressableScale>
          </View>
        </View>

        {/* Icon group hard-right-aligned to the header edge, per Mobbin
            (mobbin.com/screens/db4e29c8-e47e-47ce-8f01-b7a98376c6e7) — not
            centered/adjacent to the name. headerWrap's justifyContent:
            'space-between' pushes this group to the far right. */}
        <View style={s.headerIconGroup}>
          {/* An AI account can't take a call — no voice/video icons for it,
              just the info icon below. */}
          {conv && !isAgentConv && callsAvailable && !requestLocked && (
            <PressableScale rippleEnabled={false}
              style={[s.roundBtn, isRequestMode && { opacity: 0.55 }]}
              disabled={isRequestMode}
              accessibilityState={{ disabled: isRequestMode }}
              onPress={() => { hapticPrimaryAction(); handleStartCall('voice'); }}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              testID="conversation-call-voice"
              accessibilityRole="button"
              accessibilityLabel="Voice call"
            >
              <Feather name="phone" size={ICON.lg} color={theme.muted} />
            </PressableScale>
          )}
          {conv && !isAgentConv && callsAvailable && !requestLocked && (
            <PressableScale rippleEnabled={false}
              style={[s.roundBtn, isRequestMode && { opacity: 0.55 }]}
              disabled={isRequestMode}
              accessibilityState={{ disabled: isRequestMode }}
              onPress={() => { hapticPrimaryAction(); handleStartCall('video'); }}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              testID="conversation-call-video"
              accessibilityRole="button"
              accessibilityLabel="Video call"
            >
              <Feather name="video" size={ICON.lg} color={theme.muted} />
            </PressableScale>
          )}
          <PressableScale rippleEnabled={false}
            style={s.roundBtn}
            onPress={() => { hapticPrimaryAction(); if (isAgentConv) setAgentAboutVisible(true); else openOptions(); }}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            testID="conversation-options"
            accessibilityRole="button"
            accessibilityLabel={isAgentConv ? 'About Brandthread Agent' : 'More options'}
          >
            <Feather name={isAgentConv ? 'info' : 'more-horizontal'} size={ICON.lg} color={theme.muted} />
          </PressableScale>
        </View>
      </View>

      {/* Request-mode profile header — Instagram's message-request chat
          leads with a bigger avatar, name, @handle and a "View profile"
          pill before any messages, since this is often the first real
          context the recipient has on who's messaging them. */}
      {requestLocked && participant && (
        <View style={s.requestProfileHeader} testID="conversation-request-profile-header">
          <View style={[s.requestProfileAvatar, { backgroundColor: participant.color }]}>
            {participant.avatarUri ? (
              <CachedImage source={{ uri: participant.avatarUri }} style={s.requestProfileAvatarImage} />
            ) : (
              <Text style={s.requestProfileAvatarInitials}>{participant.initials}</Text>
            )}
          </View>
          <Text style={s.requestProfileName} numberOfLines={1}>{participant.name}</Text>
          {!!participant.handle && (
            <Text style={s.requestProfileHandle} numberOfLines={1}>{participant.handle}</Text>
          )}
          <PressableScale
            rippleEnabled={false}
            style={s.requestProfilePill}
            onPress={() => {
              hapticPrimaryAction();
              if (isSeller || participant?.accountType !== 'seller') openParticipantProfile();
              else if (participant) router.push(('/seller-profile?id=' + encodeURIComponent(participant.userId)) as never);
            }}
            accessibilityRole="button"
            accessibilityLabel={`View ${participant.name}'s profile`}
            testID="conversation-request-view-profile"
          >
            <Text style={s.requestProfilePillText}>View profile</Text>
          </PressableScale>
        </View>
      )}

      {/* Order context card */}
      {(conv?.type === 'buyer_to_seller_order' || (isSeller && !!conv?.contextOrderNumber)) && (
        <PressableScale rippleEnabled={false}
          style={s.orderCard}
          onPress={() => {
            if (isSeller) {
              router.push((conv?.contextOrderId ? '/order-detail?id=' + encodeURIComponent(conv.contextOrderId) : '/(tabs)/orders') as never);
            } else {
              if (conv?.contextOrderId) router.push(('/buyer-order-detail?id=' + encodeURIComponent(conv.contextOrderId)) as never);
              else router.navigate('/(buyer)/orders' as never);
            }
          }}
          activeOpacity={0.8}
          accessibilityRole="button"
          accessibilityLabel={`View order ${conv.contextOrderNumber ?? ''}`.trim()}
          testID="conversation-order-context"
        >
          <Feather name="package" size={ICON.md} color={theme.accent} />
          <View style={{ flex: 1, marginLeft: SP.sm }}>
            <Text style={s.orderCardNumber}>{conv.contextOrderNumber ?? 'Order'}</Text>
            {conv.contextProductName ? (
              <Text style={s.orderCardProduct} numberOfLines={1}>{conv.contextProductName}</Text>
            ) : null}
          </View>
          {conv.contextOrderStatus ? (
            <View style={s.orderStatusBadge}>
              <Text style={s.orderStatusText}>{isSeller ? humanOrderStatus(conv.contextOrderStatus) : conv.contextOrderStatus}</Text>
            </View>
          ) : null}
        </PressableScale>
      )}

      {/* Product context card — shown for seller product conversations */}
      {conv?.type === 'buyer_to_seller_product' && conv.contextProductName && (!isSeller || !!conv.contextProductId) && (
        <PressableScale rippleEnabled={false}
          style={s.orderCard}
          onPress={() => {
            // The product card opens the product; without an id, the store.
            if (conv.contextProductId) {
              router.push(('/buyer-product-detail?productId=' + encodeURIComponent(conv.contextProductId)) as never);
            } else if (participant) {
              router.push(('/seller-profile?id=' + encodeURIComponent(participant.userId)) as never);
            }
          }}
          activeOpacity={0.8}
          accessibilityRole="button"
          accessibilityLabel={conv.contextProductId ? `View ${conv.contextProductName}` : 'View store'}
        >
          <Feather name="shopping-bag" size={ICON.md} color={theme.accent} />
          <View style={{ flex: 1, marginLeft: SP.sm }}>
            <Text style={s.orderCardNumber} numberOfLines={1}>{conv.contextProductName}</Text>
            {conv.contextSellerName ? (
              <Text style={s.orderCardProduct} numberOfLines={1}>{conv.contextSellerName}</Text>
            ) : null}
          </View>
          <View style={s.orderStatusBadge}>
            <Text style={s.orderStatusText}>{conv.contextProductId ? 'View product' : 'View store'}</Text>
          </View>
        </PressableScale>
      )}

      {/* Friendship inactive banner */}
      {isDisabled && (
        <View style={s.disabledBanner}>
          <Feather name="info" size={ICON.sm} color={theme.warning} />
          <Text style={s.disabledBannerText}>
            Messaging disabled — friendship was removed.
          </Text>
        </View>
      )}

      {/* Messages list — wrapped in KeyboardGestureArea so an interactive
          drag on the list can swipe the keyboard down (iMessage-style),
          same gesture area the composer's TextInput links to via
          nativeID below. */}
      <KeyboardGestureArea style={{ flex: 1 }} textInputNativeID={chatInputNativeId}>
      <FlatList
        {...LONG_LIST_TUNING}
        ref={flatListRef}
        data={listData}
        ListFooterComponent={conv?.otherTyping ? <TypingBubble testID="conversation-typing-bubble" /> : null}
        keyExtractor={(item, i) =>
          item.type === 'message' ? item.msg.id : `${item.type}-${i}-${'key' in item ? item.key : ''}`
        }
        renderItem={renderItem}
        contentContainerStyle={s.listContent}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        onContentSizeChange={() => {
          if (searchFocusHoldRef.current) return;
          if (focusHoldRef.current === messages.length) return;
          focusHoldRef.current = null;
          listScroll.onContentSizeChange();
          if (!unreadDividerId || hasScrolledToUnreadRef.current) {
            flatListRef.current?.scrollToEnd({ animated: false });
          }
        }}
        onScrollToIndexFailed={(info) => {
          if (focusScrollIdRef.current) {
            flatListRef.current?.scrollToOffset({ offset: info.averageItemLength * info.index, animated: false });
            setTimeout(() => flatListRef.current?.scrollToIndex({ index: info.index, viewPosition: 0.5, animated: false }), 60);
            return;
          }
          listScroll.requestScrollToEnd(false);
        }}
        // Windowing kept at RN defaults (10/21) — the history stays performant
        // without extra tuning since bubbles are lightweight rows.
      />
      </KeyboardGestureArea>

      {/* Double-tap heart burst */}
      {likeBurst && (
        <LikeBurst key={likeBurst.key} x={likeBurst.x} y={likeBurst.y} color={theme.accent} onDone={() => setLikeBurst(null)} />
      )}

      {/* Seller side: the sender's own view of a pending request — they keep
          the composer, plus this one line. */}
      {isRequestSender && !messaging.blockedByMe && !messaging.unavailable && (
        <View style={s.sentRequestBanner} testID="conversation-sent-request-banner">
          <Feather name="clock" size={ICON.sm} color={theme.muted} />
          <Text style={s.sentRequestBannerText}>Sent as a message request</Text>
        </View>
      )}

      {/* Input row — request mode replaces the composer entirely with the
          accept/block/delete bottom panel (see RequestActionPanel below). */}
      {requestLocked && participant ? (
        <RequestActionPanel
          name={participant.name}
          bottomInset={insets.bottom}
          loading={requestActionLoading}
          onAccept={handleAcceptRequest}
          onDelete={handleDeleteRequest}
          onBlock={handleBlockRequest}
        />
      ) : participant && (messaging.blockedByMe || messaging.unavailable) ? (
        <BlockedComposer
          counterpartName={participant.name}
          messaging={messaging}
          bottomInset={insets.bottom}
          onUnblock={async () => {
            if (await confirmUnblock({ userId: participant.userId, name: participant.name }, api.social.unblock)) {
              setMessaging((current) => ({ ...current, blockedByMe: false }));
            }
          }}
        />
) : !isDisabled ? (
        voiceRecorder.phase !== 'idle' ? (
          <View style={[s.voiceBarWrap, { paddingBottom: composerBottomPad }]}>
            {attachmentChip}
            <VoiceRecordingBar
                theme={theme}
                phase={voiceRecorder.phase}
                elapsedMs={voiceRecorder.elapsedMs}
                waveform={voiceRecorder.waveform}
                dragX={voiceRecorder.dragX}
                dragY={voiceRecorder.dragY}
                isWeb={voiceRecorder.isWeb}
                onCancel={voiceRecorder.cancel}
                onLock={voiceRecorder.lock}
                onSend={() => { void voiceRecorder.finish(); }}
              />
          </View>
        ) : (
          <Composer
            testID="conversation"
            value={text}
            onChangeText={handleChangeText}
            onSend={() => { hapticPrimaryAction(); handleSend(); }}
            canSend={canSend}
            placeholder="Message…"
            inputRef={textInputRef}
            nativeID={chatInputNativeId}
            topSlot={<>{replyBanner}{attachmentChip}</>}
            leftAccessory={
              <PressableScale rippleEnabled={false}
                bounce={false}
                onPress={() => { hapticPrimaryAction(); setShowMediaSheet(true); }}
                style={s.attachCircleBtn}
                disabled={isUploading || isSending}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                testID="conversation-attach"
                accessibilityRole="button"
                accessibilityLabel="Attach"
              >
                {isUploading
                  ? <UploadRing size={ICON.md} color="#000000" />
                  : <Feather name="camera" size={18} color="#000000" />
                }
              </PressableScale>
            }
            rightAccessory={<>
              {/* Native: press-and-hold starts recording, then slide-to-
                  cancel/lock via the same gesture (see useVoiceRecorder).
                  Web has no press-hold-and-drag parity, so a tap toggles
                  recording instead — see docs/dm-flows.md. */}
                  {voiceRecorder.isWeb ? (
                    <PressableScale rippleEnabled={false}
                      bounce={false}
                      onPress={() => { void voiceRecorder.startWeb(); }}
                      disabled={isUploading || isSending}
                      style={s.composerIconBtn}
                      testID="conversation-mic"
                      accessibilityRole="button"
                      accessibilityLabel="Record voice message"
                    >
                      <Feather name="mic" size={COMPOSER_ICON} color={theme.muted} />
                    </PressableScale>
                  ) : (
                    <View
                      {...voiceRecorder.panHandlers}
                      style={s.composerIconBtn}
                      testID="conversation-mic"
                      accessibilityRole="button"
                      accessibilityLabel="Record voice message"
                    >
                      <Feather name="mic" size={COMPOSER_ICON} color={theme.muted} />
                    </View>
                  )}

              {/* Gallery quick-attach */}
              <PressableScale rippleEnabled={false}
                bounce={false}
                onPress={handlePickPhoto}
                style={s.composerIconBtn}
                disabled={isUploading || isSending}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                testID="conversation-gallery"
                accessibilityRole="button"
                accessibilityLabel="Photo library"
              >
                <Feather name="image" size={COMPOSER_ICON} color={theme.muted} />
              </PressableScale>

              {/* Thread Cash — disabled with an explanation rather than hidden
                  when not yet confirmed as a mutual follow. The server
                  independently re-validates at send AND claim. */}
              {threadCashSendEnabled && sellerUserId ? (
                <ThreadCashAttachButton
                  recipientId={sellerUserId}
                  recipientName={participant?.name}
                  recipientHandle={participant?.handle}
                  conversationId={conv?.id ?? ''}
                  disabled={threadCashMutual !== true}
                  disabledReason={threadCashDisabledReason}
                  renderTrigger={(open) => (
                    <PressableScale rippleEnabled={false}
                      bounce={false}
                      onPress={() => {
                        // Still checking mutual-follow status — silent no-op.
                        // Never surface a "checking…" string to the user.
                        if (threadCashMutual === null) return;
                        // Confirmed not mutual — the one clean explainer,
                        // with a Follow action, via the app's own Snackbar
                        // (Alert.alert() is a documented no-op on RN Web).
                        if (threadCashMutual === false) {
                          setThreadCashNotice(threadCashDisabledReason);
                          return;
                        }
                        open();
                      }}
                      style={s.threadCashCoinBtn}
                      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                      testID="conversation-thread-cash"
                      accessibilityRole="button"
                      accessibilityLabel={threadCashMutual !== true ? `Thread Cash — ${threadCashDisabledReason}` : 'Send Thread Cash'}
                      accessibilityState={{ disabled: threadCashMutual !== true }}
                    >
                      <ThreadCashBillMark size={COMPOSER_ICON} color={theme.text} accent={theme.accent} disabled={threadCashMutual !== true} />
                    </PressableScale>
                  )}
                  onSent={async ({ transferId, amountCents, note }) => {
                    if (!conv) return;
                    const attachment: MessageAttachment = {
                      type: 'thread_cash',
                      title: 'Thread Cash',
                      accentColor: theme.accent,
                      meta: {
                        transferId,
                        senderId: myId,
                        amountCents: String(amountCents),
                        status: 'pending',
                        ...(note ? { note } : {}),
                      },
                    };
                    // Preview conversations have no real backend to post
                    // to — append a local mock message directly, the same
                    // way the seeded agent-reply flow above does.
                    if (isPreviewId(conv.id)) {
                      setMessages((prev) => [...prev, {
                        id: `local-thread-cash-${transferId}`,
                        conversationId: conv.id,
                        fromId: myId,
                        fromName: 'You',
                        fromInitials: 'Y',
                        fromColor: theme.accent,
                        text: '',
                        attachment,
                        reactions: [],
                        status: 'sent',
                        ts: Date.now(),
                        deletedForMe: false,
                      }]);
                      setTimeout(() => flatListRef.current?.scrollToEnd({ animated: true }), 50);
                      return;
                    }
                    try {
                      await sendMessage(conv.id, '', attachment);
                    } catch (e) {
                      Alert.alert('Sent, but the chat message failed', apiErrorMessage(e, 'The Thread Cash send went through — refresh to see it in chat.'));
                      return;
                    }
                    // Posted. A failed refresh is not a failed chat message;
                    // the next poll / realtime event catches up.
                    try {
                      const msgs = await getMessages(conv.id);
                      setMessages(msgs);
                      setTimeout(() => flatListRef.current?.scrollToEnd({ animated: true }), 50);
                    } catch { /* refreshed later */ }
                  }}
                />
              ) : null}
            </>}
          />
        )
      ) : (
        <View style={[s.inputRow, s.disabledInputRow, { paddingBottom: composerBottomPad }]}>
          <Text style={s.disabledInputText}>Messaging disabled</Text>
        </View>
      )}

      {/* ── Media picker sheet ─────────────────────────────────────────────── */}
      <Sheet
        visible={showMediaSheet}
        onClose={() => setShowMediaSheet(false)}
        title="Add to message"
        testID="chat-media-sheet"
      >
            <PressableScale rippleEnabled={false} style={s.mediaSheetOption} onPress={handlePickPhoto}>
              <View style={s.mediaSheetIcon}><Feather name="image" size={ICON.md} color={theme.accent} /></View>
              <View>
                <Text style={s.mediaSheetLabel}>Photos</Text>
                <Text style={s.mediaSheetDesc}>Up to 15 at once</Text>
              </View>
            </PressableScale>
            <PressableScale rippleEnabled={false} style={s.mediaSheetOption} onPress={handlePickVideo} accessibilityRole="button" accessibilityLabel="Video clip, under 1 minute">
              <View style={s.mediaSheetIcon}><Feather name="video" size={ICON.md} color={theme.accent} /></View>
              <View>
                <Text style={s.mediaSheetLabel}>Video clip</Text>
                <Text style={s.mediaSheetDesc}>Under 1 minute</Text>
              </View>
            </PressableScale>
            {canAttachFromStore && (
              <PressableScale rippleEnabled={false} style={s.mediaSheetOption} onPress={openAttachmentPicker}>
                <View style={s.mediaSheetIcon}><Feather name="shopping-bag" size={ICON.md} color={theme.accent} /></View>
                <View>
                  <Text style={s.mediaSheetLabel}>Product or post</Text>
                  <Text style={s.mediaSheetDesc}>{isSeller ? 'Share from your store' : `Share from ${displayName}'s store`}</Text>
                </View>
              </PressableScale>
            )}
            {isSeller && conv?.contextOrderId ? (
              <PressableScale rippleEnabled={false} style={s.mediaSheetOption} onPress={attachLinkedOrder} testID="conversation-attach-linked-order">
                <View style={s.mediaSheetIcon}><Feather name="package" size={ICON.md} color={theme.accent} /></View>
                <View style={{ flex: 1 }}>
                  <Text style={s.mediaSheetLabel}>Linked order</Text>
                  <Text style={s.mediaSheetDesc} numberOfLines={1}>
                    {conv.contextOrderNumber ?? 'Order'}{conv.contextProductName ? ` · ${conv.contextProductName}` : ''}
                  </Text>
                </View>
              </PressableScale>
            ) : null}
            <View style={{ height: 20 }} />
      </Sheet>

      <Sheet
        visible={showAttachmentPicker}
        onClose={() => setShowAttachmentPicker(false)}
        title="Attach to message"
        scrollable={false}
        contentContainerStyle={{ height: Math.round(Dimensions.get('window').height * 0.72) }}
        testID="chat-attachment-sheet"
      >
            <View style={{ flex: 1, minHeight: 0 }}>
              <View style={s.attachmentTabs}>
              <PressableScale rippleEnabled={false}
                style={[s.attachmentTab, attachmentTab === 'product' && s.attachmentTabActive]}
                onPress={() => setAttachmentTab('product')}
                accessibilityRole="tab"
                accessibilityState={{ selected: attachmentTab === 'product' }}
              >
                <Feather name="shopping-bag" size={ICON.sm} color={attachmentTab === 'product' ? theme.accent : theme.muted} />
                <Text style={[s.attachmentTabText, attachmentTab === 'product' && s.attachmentTabTextActive]}>
                  Products
                </Text>
              </PressableScale>
              <PressableScale rippleEnabled={false}
                style={[s.attachmentTab, attachmentTab === 'post' && s.attachmentTabActive]}
                onPress={() => setAttachmentTab('post')}
                accessibilityRole="tab"
                accessibilityState={{ selected: attachmentTab === 'post' }}
              >
                <Feather name="image" size={ICON.sm} color={attachmentTab === 'post' ? theme.accent : theme.muted} />
                <Text style={[s.attachmentTabText, attachmentTab === 'post' && s.attachmentTabTextActive]}>
                  Posts
                </Text>
              </PressableScale>
            </View>
            {attachmentTab === 'product' ? (
              productsLoading ? (
                <View style={s.pickerLoading}>
                  <ActivityIndicator color={theme.accent} />
                  <Text style={s.pickerEmptyText}>Loading products…</Text>
                </View>
              ) : sellerProducts.length === 0 ? (
                <View style={s.pickerLoading}>
                  <Feather name="shopping-bag" size={ICON.lg} color={theme.subtle} />
                  <Text style={s.pickerEmptyText}>No active products available.</Text>
                </View>
              ) : (
                <ScrollView
                  contentContainerStyle={s.productList}
                  showsVerticalScrollIndicator={false}
                  keyboardShouldPersistTaps="handled"
                >
                  {sellerProducts.map((product) => {
                    const prices = (product.variants ?? [])
                      .map((variant) => variant.priceCents ?? 0)
                      .filter((price) => price > 0);
                    const lowestPriceCents = prices.length > 0 ? Math.min(...prices) : null;
                    return (
                      <PressableScale rippleEnabled={false}
                        key={product.id}
                        style={s.productOption}
                        onPress={() => pickProduct(product)}
                        activeOpacity={0.75}
                        accessibilityRole="button"
                        accessibilityLabel={`Attach ${product.name}`}
                      >
                        {product.images?.[0] ? (
                          <CachedImage source={{ uri: product.images[0] }} style={s.productThumb} recyclingKey={product.id} />
                        ) : (
                          <View style={s.productThumbPlaceholder}>
                            <Feather name="shopping-bag" size={ICON.md} color={theme.accent} />
                          </View>
                        )}
                        <View style={{ flex: 1, marginLeft: SP.sm }}>
                          <Text style={s.productOptionName} numberOfLines={1}>{product.name}</Text>
                          <Text style={s.productOptionMeta} numberOfLines={1}>
                            {lowestPriceCents == null ? 'Product' : formatCents(lowestPriceCents)}
                            {product.category ? ` · ${product.category}` : ''}
                          </Text>
                        </View>
                        <Feather name="plus-circle" size={ICON.md} color={theme.accent} />
                      </PressableScale>
                    );
                  })}
                </ScrollView>
              )
            ) : (
              postsLoading ? (
                <View style={s.pickerLoading}>
                  <ActivityIndicator color={theme.accent} />
                  <Text style={s.pickerEmptyText}>Loading posts…</Text>
                </View>
              ) : sellerPosts.length === 0 ? (
                <View style={s.pickerLoading}>
                  <Feather name="image" size={ICON.lg} color={theme.subtle} />
                  <Text style={s.pickerEmptyText}>No published posts available.</Text>
                </View>
              ) : (
                <ScrollView
                  contentContainerStyle={s.productList}
                  showsVerticalScrollIndicator={false}
                  keyboardShouldPersistTaps="handled"
                >
                  {sellerPosts.map((post) => (
                    <PressableScale rippleEnabled={false}
                      key={post.id}
                      style={s.productOption}
                      onPress={() => pickPost(post)}
                      activeOpacity={0.75}
                      accessibilityRole="button"
                      accessibilityLabel={`Attach post: ${post.caption?.trim() || 'Seller post'}`}
                    >
                      {post.mediaUrl ? (
                        <CachedImage source={{ uri: post.mediaUrl }} style={s.productThumb} recyclingKey={post.id} />
                      ) : (
                        <View style={s.productThumbPlaceholder}>
                          <Feather name="image" size={ICON.md} color={theme.accent} />
                        </View>
                      )}
                      <View style={{ flex: 1, marginLeft: SP.sm }}>
                        <Text style={s.productOptionName} numberOfLines={2}>
                          {post.caption?.trim() || 'Seller post'}
                        </Text>
                        <Text style={s.productOptionMeta} numberOfLines={1}>
                          {post.mediaType ?? 'post'} · {displayName}
                        </Text>
                      </View>
                      <Feather name="plus-circle" size={ICON.md} color={theme.accent} />
                    </PressableScale>
                  ))}
                </ScrollView>
              )
            )}
            </View>
      </Sheet>

      {/* Seller side: this buyer's orders with you — same sheet chrome as
          "Add to message" above. */}
      {isSeller ? (
        <Sheet
          visible={showBuyerOrders}
          onClose={() => setShowBuyerOrders(false)}
          title={`Orders from ${participant?.name ?? displayName}`}
        >
              <ScrollView style={{ maxHeight: 420 }} showsVerticalScrollIndicator={false} testID="conversation-buyer-orders">
                {buyerOrdersLoading ? (
                  <View style={s.pickerLoading}>
                    <ActivityIndicator color={theme.accent} />
                  </View>
                ) : buyerOrdersError ? (
                  <View style={s.pickerLoading}>
                    <Feather name="alert-circle" size={ICON.lg} color={theme.subtle} />
                    <Text style={s.pickerEmptyText}>Couldn't load orders</Text>
                    <PressableScale
                      rippleEnabled={false}
                      onPress={() => void loadBuyerOrders()}
                      accessibilityRole="button"
                      accessibilityLabel="Retry"
                      style={s.ordersRetryBtn}
                    >
                      <Text style={s.ordersRetryText}>Retry</Text>
                    </PressableScale>
                  </View>
                ) : (buyerOrders?.length ?? 0) === 0 ? (
                  <View style={s.pickerLoading}>
                    <Feather name="package" size={ICON.lg} color={theme.subtle} />
                    <Text style={s.pickerEmptyText}>No orders yet</Text>
                  </View>
                ) : (
                  buyerOrders!.map((row) => {
                    const uiStatus = dbStatusToOrderStatus(row.status);
                    const dateLabel = new Date(row.createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
                    return (
                      <PressableScale
                        rippleEnabled={false}
                        key={row.id}
                        style={s.mediaSheetOption}
                        testID={`buyer-context-order-${row.id}`}
                        accessibilityRole="button"
                        accessibilityLabel={`${row.orderNumber}, ${orderStatusBadgeLabel(uiStatus)}, ${formatCents(row.totalCents)}`}
                        onPress={() => {
                          hapticSelection();
                          setShowBuyerOrders(false);
                          router.push(('/order-detail?id=' + encodeURIComponent(row.id)) as never);
                        }}
                      >
                        <View style={s.mediaSheetIcon}><Feather name="package" size={ICON.md} color={theme.accent} /></View>
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Text style={s.mediaSheetLabel}>{row.orderNumber}</Text>
                          <View style={s.ordersMetaRow}>
                            <StatusBadge label={orderStatusBadgeLabel(uiStatus)} variant={orderStatusBadgeVariant(uiStatus)} small />
                            <Text style={s.mediaSheetDesc}>
                              {dateLabel}{row.itemCount ? ` · ${row.itemCount} item${row.itemCount === 1 ? '' : 's'}` : ''}
                            </Text>
                          </View>
                        </View>
                        <Text style={s.mediaSheetLabel}>{formatCents(row.totalCents)}</Text>
                      </PressableScale>
                    );
                  })
                )}
              </ScrollView>
              <View style={{ height: 20 }} />
        </Sheet>
      ) : null}

      {/* Long-press reactions — Glass overlay. Mobbin: Instagram DM "Tap and
          hold to super react" (mobbin.com/screens/5d13fdd9-75ad-43d6-9089-
          7b236e362b73) — dims/blurs the thread, floats 6 emoji above the
          elevated bubble with a hint label, and shows this same context
          menu below the bubble at the same time. */}
      <ReactionOverlay
        visible={activeSheetMsg != null}
        anchor={reactionAnchor}
        isOwn={isOwnSheetMsg}
        bubbleStyle={activeSheetMsg ? [
          s.bubble,
          { backgroundColor: isOwnSheetMsg ? sentBubbleColor : receivedBubbleColor, borderRadius: RADIUS.lg },
        ] : undefined}
        bubbleContent={activeSheetMsg ? (
          <Text style={[s.msgText, { color: isOwnSheetMsg ? sentTextColor : receivedTextColor }]}>
            {activeSheetMsg.text || sheetAttachmentLabel(activeSheetMsg)}
          </Text>
        ) : null}
        selected={myReactionOnSheet}
        onSelectReaction={(type) => {
          if (activeSheetMsg) void handleReact(activeSheetMsg, type);
          closeMessageSheet();
        }}
        menuItems={activeSheetMsg ? (
          [
            { key: 'reply', label: 'Reply', icon: 'corner-up-left', onPress: sheetReply },
            ...(activeSheetMsg.text?.trim() ? [{ key: 'copy', label: 'Copy', icon: 'copy', onPress: sheetCopy }] : []),
            canUnsend(activeSheetMsg, isOwnSheetMsg && !isPreviewId(conv?.id ?? ''))
              ? { key: 'unsend', label: 'Unsend', icon: 'rotate-ccw', destructive: true, onPress: sheetUnsend }
              : null,
            isOwnSheetMsg
              ? { key: 'delete', label: 'Delete for me', icon: 'trash-2', destructive: true, onPress: sheetDelete }
              : { key: 'report', label: 'Report message', icon: 'flag', destructive: true, onPress: sheetReport },
          ].filter(Boolean) as ReactionOverlayMenuItem[]
        ) : []}
        onClose={closeMessageSheet}
      />

      <MediaViewer visible={viewerUri != null} uri={viewerUri} onClose={() => setViewerUri(null)} />
      <VideoMessageViewer uri={viewerVideoUri} onClose={() => setViewerVideoUri(null)} />

      <Snackbar
        visible={copiedToast}
        message="Copied"
        onDismiss={() => setCopiedToast(false)}
      />

      <Snackbar
        visible={transcriptionToast}
        message={TRANSCRIPTION_STUB}
        onDismiss={() => setTranscriptionToast(false)}
      />

      <Snackbar
        visible={threadCashNotice != null}
        message={threadCashNotice ?? ''}
        actionLabel="Follow"
        onAction={async () => {
          setThreadCashNotice(null);
          if (!sellerUserId) return;
          hapticFollow(true);
          try {
            await api.social.follow(sellerUserId);
            setThreadCashMutual(null);
            const status = await api.social.status(sellerUserId);
            setThreadCashMutual(status.isMutual);
          } catch (e) {
            // Following can still fail (rate limit, blocked, etc.) — say so
            // instead of silently leaving the person thinking it worked.
            setErrorNotice(apiErrorMessage(e, 'Couldn’t follow. Please try again.'));
          }
        }}
        onDismiss={() => setThreadCashNotice(null)}
      />

      <Snackbar
        visible={errorNotice != null}
        message={errorNotice ?? ''}
        onDismiss={() => setErrorNotice(null)}
      />
    </KeyboardAvoidingView>
  );
}

// ─── Presence line ────────────────────────────────────────────────────────────

function statusLineFor(participant: ConversationParticipant | null): string | null {
  if (!participant) return null;
  if (participant.isOnline) return 'online';
  if (participant.lastSeenAt) {
    const ts = new Date(participant.lastSeenAt).getTime();
    if (!Number.isNaN(ts)) {
      const ago = timeAgo(ts);
      return ago === 'now' ? 'last seen just now' : `last seen ${ago} ago`;
    }
  }
  return null;
}

// ─── Double-tap heart burst ───────────────────────────────────────────────────

function LikeBurst({ x, y, color, onDone }: { x: number; y: number; color: string; onDone: () => void }) {
  const progress = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(progress, { toValue: 1, duration: 650, useNativeDriver: true }).start(({ finished }) => {
      if (finished) onDone();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const scale = progress.interpolate({ inputRange: [0, 0.3, 1], outputRange: [0.4, 1.3, 1] });
  const opacity = progress.interpolate({ inputRange: [0, 0.1, 0.7, 1], outputRange: [0, 1, 1, 0] });
  const translateY = progress.interpolate({ inputRange: [0, 1], outputRange: [0, -30] });
  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      <Animated.View style={{ position: 'absolute', left: x - 24, top: y - 24, opacity, transform: [{ scale }, { translateY }] }}>
        <Feather name="heart" size={48} color={color} />
      </Animated.View>
    </View>
  );
}

// ─── Request-mode bottom panel ─────────────────────────────────────────────────
// Replaces the composer while `conv.isRequest` is true (see isRequestMode in
// the screen above). Instagram reference: mobbin.com/screens/db4e29c8-e47e-
// 47ce-8f01-b7a98376c6e7 (Instagram chat) — a sheet-style panel that sits
// above the home indicator with the explainer copy and a three-way row
// (Block / Delete / Accept), Accept as the sole filled/primary action.
function RequestActionPanel({
  name, bottomInset, loading, onAccept, onDelete, onBlock,
}: {
  name: string;
  bottomInset: number;
  loading: boolean;
  onAccept: () => void;
  onDelete: () => void;
  onBlock: () => void;
}) {
  const { theme } = useAppTheme();
  const rs = requestPanelStyles;
  return (
    <View
      style={[rs.wrap, { borderTopColor: theme.border, backgroundColor: theme.surface, paddingBottom: Math.max(bottomInset, SP.md) }]}
      testID="conversation-request-panel"
    >
      <Text style={[rs.title, { color: theme.text }]}>{name} wants to send you a message</Text>
      <Text style={[rs.subline, { color: theme.muted }]}>
        Accepting lets them see when you’ve read their messages and message you freely.
      </Text>
      <View style={rs.actionsRow}>
        <View style={rs.actionCell}>
          <PressableScale
            rippleEnabled={false}
            style={rs.actionBtn}
            onPress={onBlock}
            disabled={loading}
            accessibilityRole="button"
            accessibilityLabel={`Block ${name}`}
            testID="conversation-request-block"
          >
            <Text style={[rs.actionText, { color: theme.error }]}>Block</Text>
          </PressableScale>
        </View>
        <View style={rs.actionCell}>
          <PressableScale
            rippleEnabled={false}
            style={rs.actionBtn}
            onPress={onDelete}
            disabled={loading}
            accessibilityRole="button"
            accessibilityLabel={`Delete request from ${name}`}
            testID="conversation-request-delete"
          >
            <Text style={[rs.actionText, { color: theme.text }]}>Delete</Text>
          </PressableScale>
        </View>
        <View style={rs.actionCell}>
          <PressableScale
            rippleEnabled={false}
            style={[rs.actionBtn, rs.acceptBtn, { backgroundColor: theme.accent }]}
            onPress={onAccept}
            disabled={loading}
            accessibilityRole="button"
            accessibilityLabel={`Accept message request from ${name}`}
            testID="conversation-request-accept"
          >
            {loading ? (
              <ActivityIndicator color={theme.onAccent} size="small" />
            ) : (
              <Text style={[rs.actionText, rs.acceptText, { color: theme.onAccent }]}>Accept</Text>
            )}
          </PressableScale>
        </View>
      </View>
    </View>
  );
}

const requestPanelStyles = StyleSheet.create({
  wrap: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: SP.md,
    paddingTop: SP.md,
    gap: SP.xs,
  },
  title: { fontFamily: FONT.semibold, fontSize: FS.sm, textAlign: 'center' },
  subline: { fontFamily: FONT.regular, fontSize: FS.meta, lineHeight: 16, textAlign: 'center', marginBottom: SP.sm },
  actionsRow: { flexDirection: 'row', gap: SP.sm },
  // PressableScale applies `style` only to its inner view, never to the
  // outer node that takes part in this row — so the equal thirds live on a
  // plain wrapping View (same fix as headerCenterWrap).
  actionCell: { flex: 1, minWidth: 0 },
  actionBtn: {
    alignSelf: 'stretch',
    paddingHorizontal: 12,
    height: 44,
    borderRadius: ControlRadius.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  acceptBtn: {},
  actionText: { fontFamily: FONT.semibold, fontSize: FS.sm },
  acceptText: {},
});

// ─── Styles ───────────────────────────────────────────────────────────────────

const makeStyles = (theme: ReturnType<typeof useAppTheme>['theme']) => {
  return StyleSheet.create({
  root: { flex: 1, backgroundColor: theme.background },

  // Floating glass header
  headerWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    // Left group (back + avatar + name) stays left; the icon group is
    // pushed to the far right edge — not centered/adjacent to the name.
    // Mobbin: Instagram DM header
    // (mobbin.com/screens/db4e29c8-e47e-47ce-8f01-b7a98376c6e7) — the icon
    // group is hard-right-aligned to the edge, evenly spaced, 16pt inset
    // from the screen edge (paddingRight is set inline: SP.md + insets.right).
    justifyContent: 'space-between',
    backgroundColor: theme.background,
    paddingLeft: SP.xs,
    paddingBottom: SP.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: theme.border,
    zIndex: 5,
  },
  // flex: 1 + minWidth: 0 all the way down this chain (leftGroup -> center
  // -> textCol -> nameRow -> name) is what actually lets a long name
  // truncate instead of overlapping the call/video/options icons —
  // flexShrink alone isn't enough on React Native Web, where a flex item's
  // default min-width is its own content width ("auto"), not 0, so it never
  // shrinks below that. Same overlap app/seller-conversation.tsx's header
  // had (confirmed live there for a long name against 3 icons + overflow),
  // fixed the same way here for parity.
  headerLeftGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    minWidth: 0,
    gap: SP.sm,
  },
  headerIconGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 20,
  },
  roundBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // The actual flex/minWidth constraint has to live on headerCenterWrap (a
  // plain View) — see the JSX's own comment on why it can't live on
  // headerCenter, which is a PressableScale.
  headerCenterWrap: {
    flex: 1,
    minWidth: 0,
  },
  headerCenter: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SP.sm,
  },
  headerTextCol: {
    // No alignItems here (default stretch): headerNameRow needs to actually
    // stretch to this column's now-bounded width (flex: 1 below) for
    // headerName's numberOfLines/flexShrink truncation to engage at all —
    // 'center' left this column sized to its own unconstrained content, so
    // it never got narrower than the name itself regardless of the row's
    // available space.
    flex: 1,
    minWidth: 0,
  },
  headerNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minWidth: 0,
  },
  headerName: {
    fontSize: FS.base,
    fontFamily: FONT.semibold,
    color: theme.text,
    letterSpacing: -0.2,
    flexShrink: 1,
    minWidth: 0,
  },
  headerAiBadgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  headerAiTag: {
    borderRadius: RADIUS.xs,
    paddingHorizontal: 5,
    paddingVertical: 1,
    marginLeft: 4,
  },
  headerAiTagText: {
    fontSize: 11,
    fontFamily: FONT.bold,
  },
  headerStatusLine: {
    fontSize: FS.xs,
    fontFamily: FONT.medium,
    color: theme.success,
    marginTop: 1,
  },
  headerAvatarWrap: { position: 'relative' },
  headerAvatarCircle: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  headerAvatarImage: { width: 32, height: 32 },
  headerAvatarOfficial: { borderWidth: 1 },
  headerAvatarInitials: {
    fontSize: FS.sm,
    fontFamily: FONT.bold,
    color: '#FFFFFF',
  },
  // Request-mode profile header (avatar / name / @handle / "View profile")
  requestProfileHeader: {
    alignItems: 'center',
    paddingVertical: SP.lg,
    paddingHorizontal: SP.lg,
    gap: 4,
  },
  requestProfileAvatar: {
    width: 88,
    height: 88,
    borderRadius: 44,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    marginBottom: SP.sm,
  },
  requestProfileAvatarImage: { width: 88, height: 88 },
  requestProfileAvatarInitials: { fontSize: FS.xl, fontFamily: FONT.bold, color: '#FFFFFF' },
  requestProfileName: { fontSize: FS.lg, fontFamily: FONT.bold, color: theme.text },
  requestProfileHandle: { fontSize: FS.sm, fontFamily: FONT.regular, color: theme.muted, marginBottom: SP.sm },
  requestProfilePill: {
    height: 34,
    paddingHorizontal: SP.md,
    borderRadius: ControlRadius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  requestProfilePillText: { fontSize: FS.xs, fontFamily: FONT.semibold, color: theme.text },
  headerAvatarOnlineDot: {
    position: 'absolute',
    bottom: -1,
    right: -1,
    width: 11,
    height: 11,
    borderRadius: 6,
    backgroundColor: theme.muted,
    borderWidth: 2,
    borderColor: theme.background,
  },

  // Order context card
  orderCard: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: SP.md,
    marginBottom: SP.sm,
    padding: SP.sm,
    backgroundColor: theme.cardGlass,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: theme.border,
  },
  orderCardNumber: {
    fontSize: FS.sm,
    fontFamily: FONT.semibold,
    color: theme.text,
  },
  orderCardProduct: {
    fontSize: FS.meta,
    fontFamily: FONT.medium,
    color: theme.muted,
    marginTop: 2,
  },
  orderStatusBadge: {
    backgroundColor: theme.accentDim,
    borderRadius: RADIUS.pill,
    paddingHorizontal: SP.sm,
    paddingVertical: SP.xs,
  },
  orderStatusText: {
    fontSize: FS.xs,
    fontFamily: FONT.semibold,
    color: theme.accent,
  },

  // Disabled banner
  disabledBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: SP.md,
    paddingVertical: SP.sm,
    backgroundColor: `${theme.warning}1F`,
    borderBottomWidth: 1,
    borderBottomColor: `${theme.warning}4D`,
  },
  // Seller side: the sender's own view of a pending request — neutral, no tint.
  sentRequestBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: SP.xs,
    paddingHorizontal: SP.md,
    paddingVertical: SP.sm,
  },
  sentRequestBannerText: {
    fontSize: FS.sm,
    fontFamily: FONT.regular,
    color: theme.muted,
  },
  disabledBannerText: {
    flex: 1,
    fontSize: FS.sm,
    fontFamily: FONT.regular,
    color: theme.warning,
    marginLeft: SP.sm,
  },

  // Messages
  listContent: {
    paddingVertical: SP.sm,
    paddingBottom: SP.md,
    flexGrow: 1,
  },
  listStateWrap: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: SP.lg, gap: SP.md },
  listStateTitle: { fontSize: FS.base, fontFamily: FONT.semibold, color: theme.text, textAlign: 'center' },
  listStateRetry: {
    height: 36, paddingHorizontal: SP.md, borderRadius: ControlRadius.sm,
    borderWidth: StyleSheet.hairlineWidth, borderColor: theme.border,
    alignItems: 'center', justifyContent: 'center',
  },
  listStateRetryText: { fontSize: FS.sm, fontFamily: FONT.semibold, color: theme.text },

  // Date separator — plain small gray centered text, no pill (IG-style).
  dateSeparatorWrap: {
    alignItems: 'center',
    marginVertical: SP.lg,
  },
  dateSeparatorText: {
    fontSize: FS.meta,
    fontFamily: FONT.medium,
    color: theme.muted,
  },

  // Unread divider
  unreadDividerWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SP.sm,
    marginVertical: SP.md,
    paddingHorizontal: SP.lg,
  },
  unreadDividerLine: {
    flex: 1,
    height: 1,
    backgroundColor: theme.error,
    opacity: 0.4,
  },
  unreadDividerText: {
    fontSize: FS.xs,
    fontFamily: FONT.semibold,
    color: theme.error,
  },

  // Message row
  msgOuter: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    paddingHorizontal: SP.md,
    marginBottom: 3,
  },
  msgAvatarImage: { width: AVATAR_SIZE, height: AVATAR_SIZE },
  msgAvatar: {
    width: AVATAR_SIZE,
    height: AVATAR_SIZE,
    borderRadius: AVATAR_SIZE / 2,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: AVATAR_GAP,
    marginBottom: 2,
  },
  msgAvatarOfficial: { borderWidth: 1 },
  msgAvatarSpacer: {
    width: AVATAR_SIZE,
    marginRight: AVATAR_GAP,
  },
  msgAvatarInitials: {
    fontSize: FS.xs,
    fontFamily: FONT.bold,
    color: '#FFFFFF',
  },

  // Bubble — 12x8pt padding, 18pt corner radius (Mobbin iMessage/Luma refs).
  bubble: {
    borderRadius: RADIUS.lg,
    paddingHorizontal: 12,
    paddingVertical: SP.sm,
  },
  bubbleMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-end',
    marginTop: 4,
    gap: 3,
  },
  bubbleTime: {
    fontSize: 11,
    fontFamily: FONT.regular,
  },
  receiptIcon: {
    marginLeft: 2,
  },
  receiptChecks: {
    flexDirection: 'row',
    marginLeft: 2,
  },
  retryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    marginTop: 4,
    alignSelf: 'flex-end',
  },
  retryText: {
    fontSize: FS.xs,
    fontFamily: FONT.regular,
  },

  // Attachment
  attachCard: {
    flexDirection: 'row',
    alignItems: 'center',
    width: 240,
    backgroundColor: theme.card,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: theme.border,
    padding: SP.sm,
    marginBottom: SP.xs,
  },
  // Product/order chat cards (item 70/71) moved to the standalone
  // ChatAttachmentCard component (components/chat/ChatAttachmentCard.tsx) —
  // no bubble, no border, own the tap target. See renderItem's product/
  // order branch.
  storyReplyCard: {
    alignItems: 'center',
    marginBottom: SP.xs,
  },
  storyReplyThumb: {
    width: 72,
    height: 108,
    borderRadius: RADIUS.md,
    backgroundColor: theme.cardElevated,
    overflow: 'hidden',
  },
  storyReplyLabel: {
    marginTop: 4,
    fontSize: FS.xs,
    fontFamily: FONT.regular,
    color: theme.muted,
  },
  // A standalone agent info/deep-link card — full width, coin/icon-in-a-
  // circle, bold title, subtitle, chevron. Same row shape as the Thread Cash
  // payment card below.
  agentCardOuter: {
    flexDirection: 'row', alignItems: 'center', gap: SP.sm,
    borderRadius: RADIUS.md, borderWidth: StyleSheet.hairlineWidth,
    padding: SP.sm, width: '100%', maxWidth: BUBBLE_MAX, alignSelf: 'flex-start',
  },
  agentCardIconCircle: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  // Quick replies: standalone chips below the last bubble, on the same
  // left edge as every incoming bubble/card — never inside a bubble.
  quickReplyOuterRow: {
    paddingLeft: BUBBLE_COLUMN_LEFT,
  },
  quickReplyScrollContent: {
    flexDirection: 'row',
    paddingRight: SP.md,
  },
  quickReplyChipWrap: {
    marginRight: SP.xs,
  },
  attachTitle: {
    fontSize: FS.sm,
    fontFamily: FONT.semibold,
    color: theme.text,
  },
  attachSubtitle: {
    fontSize: FS.meta,
    fontFamily: FONT.medium,
    color: theme.muted,
    marginTop: 1,
  },
  selectedAttachment: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: SP.md,
    paddingVertical: SP.sm,
    backgroundColor: theme.card,
    borderTopWidth: 1,
    borderTopColor: theme.border,
  },
  selectedAttachmentLabel: {
    fontSize: FS.xs,
    fontFamily: FONT.semibold,
    color: theme.accent,
  },
  selectedAttachmentTitle: {
    fontSize: FS.sm,
    fontFamily: FONT.regular,
    color: theme.text,
    marginTop: 1,
  },

  // Message text — 15pt per spec; emoji font stack biases toward Apple's own
  // emoji glyphs on web instead of the OS-default Noto/Segoe blobs.
  msgText: {
    fontSize: FS.base,
    fontFamily: FONT.regular,
    lineHeight: 21,
    ...(Platform.OS === 'web' ? { fontFamily: `${FONT.regular}, ${EMOJI_FONT_STACK}` } : null),
  },

  // Quoted reply snippet
  replyQuote: {
    borderLeftWidth: 2,
    paddingLeft: 8,
    marginBottom: 4,
  },
  replyQuoteText: {
    fontSize: FS.xs,
    fontFamily: FONT.regular,
  },

  // Reactions
  reactionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: SP.xs,
    marginTop: 4,
  },
  // Seen receipt (Instagram DM "Seen just now" reference) — small muted
  // text under the sender's own last message, right-aligned to match its
  // own bubble alignment.
  seenReceipt: {
    fontFamily: FONT.regular,
    fontSize: FS.xs,
    color: theme.muted,
    alignSelf: 'flex-end',
    marginTop: 3,
    marginRight: 2,
  },
  reactionChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: theme.card,
    borderRadius: ControlRadius.sm,
    borderWidth: 1,
    borderColor: theme.border,
    paddingHorizontal: SP.xs,
    paddingVertical: 2,
  },
  reactionCount: {
    fontSize: FS.xs,
    fontFamily: FONT.semibold,
  },

  // Reply bar
  replyBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: SP.md,
    paddingVertical: SP.sm,
    backgroundColor: theme.card,
    borderTopWidth: 1,
    borderTopColor: theme.border,
  },
  replyFromName: {
    fontSize: FS.xs,
    fontFamily: FONT.semibold,
    color: theme.accent,
  },
  replyPreviewText: {
    fontSize: FS.xs,
    fontFamily: FONT.regular,
    color: theme.muted,
    marginTop: 1,
  },
  replyClose: {
    fontSize: FS.md,
    fontFamily: FONT.regular,
    color: theme.muted,
    marginLeft: SP.sm,
  },

  // Input row
  inputRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    paddingHorizontal: SP.md,
    paddingTop: SP.sm,
    gap: SP.sm,
  },
  // Attach trigger left of the pill — solid white circle, black glyph.
  attachCircleBtn: {
    width: COMPOSER_ATTACH_SIZE,
    height: COMPOSER_ATTACH_SIZE,
    borderRadius: COMPOSER_ATTACH_SIZE / 2,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#FFFFFF',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.border,
  },
  // Inside-the-pill controls (mic, gallery, Thread Cash coin).
  threadCashCoinBtn: {
    width: COMPOSER_CONTROL,
    height: COMPOSER_CONTROL,
    alignItems: 'center',
    justifyContent: 'center',
  },
  composerIconBtn: {
    width: COMPOSER_CONTROL,
    height: COMPOSER_CONTROL,
    alignItems: 'center',
    justifyContent: 'center',
  },
  voiceBarWrap: {
    paddingHorizontal: SP.md,
    paddingTop: SP.sm,
    backgroundColor: theme.background,
  },
  modalBackdrop: {
    flex: 1,
    justifyContent: 'flex-end',
    backgroundColor: 'rgba(0,0,0,0.65)',
  },
  productPicker: {
    maxHeight: '78%',
    backgroundColor: theme.background,
    borderTopLeftRadius: RADIUS.xl,
    borderTopRightRadius: RADIUS.xl,
    borderTopWidth: 1,
    borderColor: theme.border,
    paddingBottom: SP.xl,
  },
  pickerHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: SP.md,
    paddingVertical: SP.md,
    borderBottomWidth: 1,
    borderBottomColor: theme.border,
  },
  pickerTitle: {
    fontSize: FS.lg,
    fontFamily: FONT.semibold,
    color: theme.text,
  },
  pickerSubtitle: {
    fontSize: FS.xs,
    fontFamily: FONT.regular,
    color: theme.muted,
    marginTop: 2,
  },
  attachmentTabs: {
    flexDirection: 'row',
    paddingHorizontal: SP.md,
    paddingTop: SP.sm,
    gap: SP.sm,
  },
  attachmentTab: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: SP.xs,
    paddingVertical: SP.sm,
    borderRadius: RADIUS.md,
    backgroundColor: theme.card,
    borderWidth: 1,
    borderColor: theme.border,
  },
  attachmentTabActive: {
    backgroundColor: theme.accentDim,
    borderColor: theme.accent,
  },
  attachmentTabText: {
    fontSize: FS.sm,
    fontFamily: FONT.medium,
    color: theme.muted,
  },
  attachmentTabTextActive: {
    color: theme.accent,
  },
  pickerLoading: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 150,
    gap: SP.sm,
  },
  pickerEmptyText: {
    fontSize: FS.sm,
    fontFamily: FONT.regular,
    color: theme.muted,
  },
  productList: {
    padding: SP.md,
    gap: SP.sm,
  },
  productOption: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: SP.sm,
    backgroundColor: theme.card,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: theme.border,
  },
  productThumb: {
    width: 52,
    height: 52,
    borderRadius: RADIUS.sm,
    backgroundColor: theme.cardElevated,
  },
  productThumbPlaceholder: {
    width: 52,
    height: 52,
    borderRadius: RADIUS.sm,
    backgroundColor: theme.accentDim,
    alignItems: 'center',
    justifyContent: 'center',
  },
  productOptionName: {
    fontSize: FS.sm,
    fontFamily: FONT.semibold,
    color: theme.text,
  },
  productOptionMeta: {
    fontSize: FS.xs,
    fontFamily: FONT.regular,
    color: theme.muted,
    marginTop: 3,
  },

  // Reaction / actions sheet
  reactionSheet: {
    position: 'absolute', bottom: 0, left: 0, right: 0,
    backgroundColor: theme.card, borderTopLeftRadius: RADIUS.lg, borderTopRightRadius: RADIUS.lg,
    paddingHorizontal: SP.md, paddingTop: SP.sm,
  },
  sheetDivider: {
    height: 1,
    backgroundColor: theme.border,
    marginVertical: SP.sm,
  },
  sheetAction: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SP.sm,
    paddingVertical: SP.sm,
  },
  sheetActionText: {
    fontSize: FS.base,
    fontFamily: FONT.medium,
    color: theme.text,
  },

  // Media sheet
  mediaSheet: {
    position: 'absolute', bottom: 0, left: 0, right: 0,
    backgroundColor: theme.card, borderTopLeftRadius: RADIUS.lg, borderTopRightRadius: RADIUS.lg,
    paddingHorizontal: SP.md, paddingTop: SP.sm,
  },
  mediaSheetHandle: { width: 36, height: 4, backgroundColor: theme.border, borderRadius: 2, alignSelf: 'center', marginBottom: SP.md },
  mediaSheetTitle:  { fontSize: FS.lg, fontFamily: FONT.semibold, color: theme.text, marginBottom: SP.md },
  mediaSheetOption: { flexDirection: 'row', alignItems: 'center', paddingVertical: SP.md, gap: SP.sm },
  mediaSheetIcon:   { width: 40, height: 40, borderRadius: RADIUS.md, backgroundColor: theme.accentDim, alignItems: 'center', justifyContent: 'center' },
  mediaSheetLabel:  { fontSize: FS.base, fontFamily: FONT.semibold, color: theme.text },
  mediaSheetDesc:   { fontSize: FS.meta, fontFamily: FONT.medium, color: theme.muted, marginTop: 2 },
  // Seller side's "Orders from <buyer>" sheet (same sheet chrome as above).
  focusedMsg:       { borderRadius: RADIUS.md },
  ordersMetaRow:    { flexDirection: 'row', alignItems: 'center', gap: SP.xs, marginTop: 4, flexWrap: 'wrap' },
  ordersRetryBtn:   { marginTop: SP.sm, paddingHorizontal: 16, height: 36, borderRadius: ControlRadius.md, backgroundColor: theme.text, alignItems: 'center', justifyContent: 'center' },
  ordersRetryText:  { fontSize: FS.sm, fontFamily: FONT.semibold, color: theme.background },

  // Photo grid
  photoGrid:      { flexDirection: 'row', flexWrap: 'wrap', gap: 2, borderRadius: RADIUS.md, overflow: 'hidden' },
  photoCell:      { width: '48%', aspectRatio: 1, overflow: 'hidden', borderRadius: RADIUS.sm, position: 'relative' },
  photoCellSingle:{ width: '100%', aspectRatio: 4 / 3 },
  photoImg:       { width: '100%', height: '100%' },
  photoMore:      { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.55)', alignItems: 'center', justifyContent: 'center' },
  photoMoreText:  { color: '#fff', fontSize: FS.lg, fontFamily: FONT.bold },

  // Video thumb
  videoThumb:       { borderRadius: RADIUS.md, overflow: 'hidden', width: 200, height: 130, position: 'relative' },
  videoThumbImg:    { width: '100%', height: '100%' },
  videoPlayOverlay: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.35)', alignItems: 'center', justifyContent: 'center' },
  videoDurBadge:    { position: 'absolute', bottom: SP.xs, right: SP.xs, backgroundColor: 'rgba(0,0,0,0.55)', borderRadius: RADIUS.sm, paddingHorizontal: SP.xs, paddingVertical: 2 },
  videoDurText:     { color: '#fff', fontSize: FS.xs, fontFamily: FONT.medium },

  // Voice player
  voiceRow:         { flexDirection: 'row', alignItems: 'center', gap: SP.sm, paddingVertical: SP.xs, minWidth: 160 },
  voicePlayBtn:     { width: 28, height: 28, borderRadius: 14, backgroundColor: theme.accent, alignItems: 'center', justifyContent: 'center' },
  voicePlayBtnActive: { backgroundColor: theme.error },
  voiceWave:        { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 3 },
  voiceBar:         { width: 3, backgroundColor: theme.accentDim, borderRadius: 2 },
  voiceDur:         { fontSize: FS.xs, fontFamily: FONT.medium, color: theme.muted },

  // Disabled input
  disabledInputRow: {
    justifyContent: 'center',
  },
  disabledInputText: {
    fontSize: FS.sm,
    fontFamily: FONT.regular,
    color: theme.subtle,
    textAlign: 'center',
  },
  });
};

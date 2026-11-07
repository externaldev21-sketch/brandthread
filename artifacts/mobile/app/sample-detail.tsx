import { friendlyError } from '@/lib/friendlyError';
/**
 * Sample Detail Screen — Brandthread Manufacturer Hub
 * Params: id (string)
 */

import React, { useEffect, useState, useRef, useCallback, useMemo } from 'react';
import { goBackOr } from '@/lib/navigation/goBackOr';
import {
  View, Text, ScrollView, Alert,
  StyleSheet, TouchableOpacity, Platform,
  ActivityIndicator,
} from 'react-native';
import { CachedImage as Image } from '@/components/CachedImage';
import { KeyboardAvoidingView } from '@/components/KeyboardProviderCompat';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Icon } from '@/components/ui/Icon';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import * as ImagePicker from 'expo-image-picker';
import * as WebBrowser from 'expo-web-browser';
import * as Linking from 'expo-linking';
import { formatCents } from '@/lib/money';
import { File as FSFile } from 'expo-file-system';

import {
  BrandthreadScreen, BrandthreadCard, GradientCard,
  PrimaryButton, SecondaryButton, StatusBadge, SectionHeader, FormInput,
  LoadingSkeleton, EmptyState,
} from '@/components/BrandthreadUI';
import { ScreenHeader } from '@/components/ScreenHeader';

import {
  getSample, submitSampleReview, addSampleRevision,
  getOrCreateConversation,
  uploadSampleImage,
  createSampleCheckoutSession, confirmSamplePayment,
} from '@/services/manufacturerService';
import { isStaleManufacturerWrite } from '@/services/manufacturerWriteRecovery';
import { Sample, SampleReview, SampleStatus } from '@/services/manufacturerTypes';

import {
  FONT, FS, SP, RADIUS, COMP, ICON,
} from '@/lib/theme';
import { useColors } from '@/hooks/useColors';
import { useAppTheme, type AppThemePreset } from '@/contexts/AppThemeContext';
import { NativeDateTimeField } from '@/components/ui/NativeDateTimeField';
import { dateToYmd, startOfToday, ymdToDate } from '@/lib/dateTimeField';
import { radius } from '@/constants/radii';
import { prepareImageForUpload } from '@/lib/imageUploadPrep';

// ─── Constants ────────────────────────────────────────────────────────────────

const SAMPLE_STATUSES: SampleStatus[] = [
  'requested', 'awaiting_payment', 'paid', 'in_development', 'revision_requested',
  'shipped', 'delivered', 'review_needed', 'approved',
];

const STATUS_LABELS: Record<string, string> = {
  requested: 'Requested',
  pending_payment: 'Awaiting payment',
  awaiting_payment: 'Awaiting payment',
  paid: 'Paid',
  in_development: 'In development',
  revision_requested: 'Revision requested',
  shipped: 'Shipped',
  delivered: 'Delivered',
  review_needed: 'Review needed',
  approved: 'Approved',
  rejected: 'Rejected',
  cancelled: 'Cancelled',
};

// Step descriptions for the timeline
const STATUS_DESCRIPTIONS: Record<string, string> = {
  requested: 'Sample request submitted to manufacturer.',
  awaiting_payment: 'Payment required before production begins.',
  paid: 'Payment confirmed. Ready to start.',
  in_development: 'Manufacturer is building the sample.',
  shipped: 'Sample is on its way to you.',
  delivered: 'Sample has been delivered.',
  review_needed: 'Your review is needed to proceed.',
  approved: 'Sample approved.',
  revision_requested: 'The manufacturer is applying requested changes.',
  rejected: 'The sample was rejected.',
  cancelled: 'The sample order was cancelled.',
};

const TYPE_LABELS: Record<string, string> = {
  proto: 'Prototype',
  size_set: 'Size set',
  pre_production: 'Pre-production',
  production: 'Production',
};

const RATING_DIMENSIONS: { key: keyof RatingState; label: string }[] = [
  { key: 'overallRating', label: 'Overall' },
  { key: 'qualityRating', label: 'Quality' },
  { key: 'fitRating', label: 'Fit' },
  { key: 'materialRating', label: 'Material' },
  { key: 'colorRating', label: 'Color' },
  { key: 'printRating', label: 'Print' },
  { key: 'packagingRating', label: 'Packaging' },
];

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatDate(iso?: string) {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
  } catch { return iso; }
}

function statusVariant(status: string): 'success' | 'warning' | 'error' | 'info' | 'neutral' | 'purple' {
  if (status === 'approved') return 'success';
  if (status === 'rejected' || status === 'cancelled') return 'error';
  if (status === 'shipped' || status === 'delivered') return 'info';
  if (status === 'review_needed') return 'warning';
  if (status === 'in_development' || status === 'revision_requested') return 'purple';
  return 'neutral';
}

function priorityVariant(p: string): 'error' | 'warning' | 'neutral' {
  if (p === 'high') return 'error';
  if (p === 'medium') return 'warning';
  return 'neutral';
}

// ─── StarRow ──────────────────────────────────────────────────────────────────

function StarRow({
  rating,
  onRate,
  readonly,
}: {
  rating: number;
  onRate?: (r: number) => void;
  readonly?: boolean;
}) {
  const { theme } = useAppTheme();
  return (
    <View style={sr.row}>
      {[1, 2, 3, 4, 5].map(i => (
        <TouchableOpacity
          key={i}
          onPress={() => !readonly && onRate?.(i)}
          disabled={readonly}
          hitSlop={{ top: 12, bottom: 12, left: 2, right: 2 }}
          accessibilityRole="button"
          accessibilityLabel={`${i} star${i === 1 ? '' : 's'}`}
          accessibilityState={{ selected: i <= rating, disabled: readonly }}
        >
          <Icon
            name="star"
            size={ICON.md}
            color={i <= rating ? theme.text : theme.border}
          />
        </TouchableOpacity>
      ))}
    </View>
  );
}

const sr = StyleSheet.create({
  row: { flexDirection: 'row', gap: 4 },
});

// ─── Types ────────────────────────────────────────────────────────────────────

interface RatingState {
  overallRating: number;
  qualityRating: number;
  fitRating: number;
  materialRating: number;
  colorRating: number;
  printRating: number;
  packagingRating: number;
}

// ─── Vertical Connected-Dot Timeline ─────────────────────────────────────────

function SampleTimeline({
  currentStatus,
  imageUris,
}: {
  currentStatus: string;
  imageUris: string[];
}) {
  const normalizedStatus = currentStatus === 'pending_payment' ? 'awaiting_payment' : currentStatus;
  const isTerminal = normalizedStatus === 'rejected' || normalizedStatus === 'cancelled';
  const timelineStatuses = isTerminal
    ? (['requested', normalizedStatus] as SampleStatus[])
    : SAMPLE_STATUSES.filter(st => st !== 'revision_requested' || normalizedStatus === 'revision_requested');
  const currentIdx = timelineStatuses.indexOf(normalizedStatus as SampleStatus);
  const { theme } = useAppTheme();
  const tl = useMemo(() => makeTimelineStyles(theme), [theme]);

  return (
    <View style={tl.container}>
      {timelineStatuses.map((st, idx) => {
        const isCompleted = idx < currentIdx;
        const isActive    = idx === currentIdx;
        const isFuture    = idx > currentIdx;
        const isLast      = idx === timelineStatuses.length - 1;
        // Show the first sample image on the active step when available
        const showImage   = isActive && imageUris.length > 0;

        return (
          <View key={st} style={tl.row}>
            {/* Left: dot + connector line — matches ProductionTimeline's dot/rail language */}
            <View style={tl.dotCol}>
              {isCompleted && (
                <View style={tl.dotCompleted}>
                  <Icon name="check" size={13} color={theme.background} />
                </View>
              )}
              {isActive && (
                <View style={tl.dotActive}>
                  <View style={tl.dotActiveInner} />
                </View>
              )}
              {isFuture && (
                <View style={tl.dotFuture}>
                  <Text style={tl.dotFutureText}>{idx + 1}</Text>
                </View>
              )}
              {!isLast && (
                <View style={[tl.line, isCompleted && tl.lineCompleted]} />
              )}
            </View>

            {/* Right: label + description + optional image */}
            <View style={[tl.textCol, isLast && { paddingBottom: 0 }]}>
              <Text style={[
                tl.stepTitle,
                isCompleted && tl.stepTitleCompleted,
                isActive && tl.stepTitleActive,
                isFuture && tl.stepTitleFuture,
              ]}>
                {STATUS_LABELS[st] ?? st}
              </Text>
              {(isCompleted || isActive) && STATUS_DESCRIPTIONS[st] && (
                <Text style={[tl.stepDesc, isActive && tl.stepDescActive]}>
                  {STATUS_DESCRIPTIONS[st]}
                </Text>
              )}
              {showImage && (
                <Image
                  cachePolicy="memory-disk"
                  source={{ uri: imageUris[0] }}
                  style={tl.activeImage}
                  contentFit="cover"
                />
              )}
            </View>
          </View>
        );
      })}
    </View>
  );
}

const makeTimelineStyles = (theme: AppThemePreset) => StyleSheet.create({
  container: {
    paddingHorizontal: SP.md,
    paddingVertical: SP.sm,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: SP.md,
  },
  dotCol: {
    alignItems: 'center',
    width: 26,
  },
  dotCompleted: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: theme.text,
    borderWidth: 1,
    borderColor: theme.text,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 1,
  },
  dotActive: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: theme.surface,
    borderWidth: 2,
    borderColor: theme.text,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 1,
  },
  dotActiveInner: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: theme.text,
  },
  dotFuture: {
    width: 26,
    height: 26,
    borderRadius: 13,
    borderWidth: 1,
    borderColor: theme.border,
    backgroundColor: theme.surface,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 1,
  },
  dotFutureText: {
    fontSize: FS.xs,
    fontFamily: FONT.semibold,
    color: theme.subtle,
  },
  line: {
    width: 2,
    flex: 1,
    minHeight: 20,
    backgroundColor: theme.border,
    marginVertical: 2,
  },
  lineCompleted: {
    backgroundColor: theme.text,
  },
  textCol: {
    flex: 1,
    paddingBottom: SP.md,
    paddingTop: 3,
  },
  stepTitle: {
    fontSize: FS.base,
    fontFamily: FONT.semibold,
    color: theme.muted,
  },
  stepTitleCompleted: {
    color: theme.text,
  },
  stepTitleActive: {
    color: theme.text,
    fontSize: FS.base,
  },
  stepTitleFuture: {
    color: theme.muted,
  },
  stepDesc: {
    fontSize: FS.sm,
    fontFamily: FONT.regular,
    color: theme.muted,
    marginTop: 2,
    lineHeight: 18,
  },
  stepDescActive: {
    color: theme.muted,
  },
  activeImage: {
    width: 120,
    height: 120,
    borderRadius: RADIUS.md,
    marginTop: SP.sm,
    backgroundColor: theme.surface,
  },
});

// ─── Main Screen ──────────────────────────────────────────────────────────────

export default function SampleDetailScreen() {
  const colors = useColors();
  const { theme } = useAppTheme();
  const s = useMemo(() => makeStyles(theme), [theme]);
  const { id, paymentPrompt, paymentReturn, action } = useLocalSearchParams<{ id: string; paymentPrompt?: string; paymentReturn?: string; action?: string }>();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const reviewSectionRef = useRef<ScrollView>(null);
  const paymentPromptConsumed = useRef(false);
  // "Approve" / "Revision" on the Manufacturer hub card open this screen with
  // ?action=approve|revision: open the review form with that decision picked.
  const reviewActionConsumed = useRef(false);
  const reviewSectionY = useRef<number | null>(null);
  const paymentReturnConsumed = useRef(false);

  const [sample, setSample] = useState<Sample | null>(null);
  const [manufacturerName, setManufacturerName] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [actionLoading, setActionLoading] = useState(false);

  // Review form state
  const [reviewMode, setReviewMode] = useState(false);
  const [reviewDecision, setReviewDecision] = useState<'approved' | 'revision_requested' | 'rejected'>('approved');
  const [ratings, setRatings] = useState<RatingState>({
    overallRating: 0, qualityRating: 0, fitRating: 0,
    materialRating: 0, colorRating: 0, printRating: 0, packagingRating: 0,
  });
  const [reviewNotes, setReviewNotes] = useState('');
  const [reviewSubmitting, setReviewSubmitting] = useState(false);

  // Revision form state
  const [revisionMode, setRevisionMode] = useState(false);
  const [revTitle, setRevTitle] = useState('');
  const [revNotes, setRevNotes] = useState('');
  const [revPriority, setRevPriority] = useState<'low' | 'medium' | 'high'>('medium');
  const [revDeadline, setRevDeadline] = useState('');
  const [revSubmitting, setRevSubmitting] = useState(false);

  // Image upload state
  const [imageUploading, setImageUploading] = useState(false);
  const [paying, setPaying] = useState(false);
  const [paymentError, setPaymentError] = useState('');
  const loadGeneration = useRef(0);

  // isInitialLoad=false (the default, used by the 15s poll) refreshes silently
  // in the background — it never toggles the loading flag, which previously
  // wiped the whole screen to skeletons, reset scroll position and dropped
  // keyboard focus on every poll tick, even mid-typing in the review form.
  const load = useCallback(async (isInitialLoad = false) => {
    // No id never fetches, so resolve straight to the not-found state.
    if (!id) { setLoading(false); return; }
    const generation = ++loadGeneration.current;
    if (isInitialLoad) { setLoading(true); setLoadError(false); }
    try {
      const s = await getSample(id);
      if (s && generation === loadGeneration.current) {
        setSample(s);
        setManufacturerName(s.manufacturerName ?? 'Manufacturer');
      } else if (generation === loadGeneration.current && isInitialLoad) {
        setSample(null);
      }
    } catch {
      if (generation === loadGeneration.current && isInitialLoad) { setSample(null); setLoadError(true); }
    } finally {
      if (generation === loadGeneration.current) setLoading(false);
    }
  }, [id]);

  useEffect(() => { load(true); }, [load]);
  useEffect(() => {
    // Skip polling entirely while the review form is open, so a background
    // refresh can never wipe out an in-progress review the seller is typing.
    if (reviewMode) return;
    const timer = setInterval(() => load(false), 15_000);
    return () => clearInterval(timer);
  }, [load, reviewMode]);

  const confirmHostedPayment = useCallback(async () => {
    if (!sample || paying) return false;
    setPaying(true);
    setPaymentError('');
    try {
      await confirmSamplePayment(sample.id);
      await load();
      return true;
    } catch (error: any) {
      setPaymentError(error?.message?.includes('not succeeded')
        ? 'Payment is still being confirmed. Refresh in a moment and try again.'
        : friendlyError(error, "Couldn't confirm payment. Try again."));
      return false;
    } finally {
      setPaying(false);
    }
  }, [sample, paying, load]);

  const handlePaySecurely = useCallback(async () => {
    if (!sample || sample.status !== 'pending_payment' || paying || sample.manufacturerPayoutReady !== true) return;
    setPaying(true);
    setPaymentError('');
    try {
      const returnUrl = Linking.createURL('sample-detail', {
        queryParams: { id: sample.id, paymentReturn: '1' },
      });
      const session = await createSampleCheckoutSession(sample.id, returnUrl);
      if (!session.url) {
        // The idempotent backend can return no URL for a session that Stripe
        // already settled. Confirm before treating it as unavailable.
        setPaying(false);
        const confirmed = await confirmHostedPayment();
        if (!confirmed) setPaymentError("Couldn't open checkout, and payment isn't confirmed yet. Try again.");
        return;
      }
      const result = await WebBrowser.openAuthSessionAsync(session.url, returnUrl);
      if (result.type === 'success') {
        setPaying(false);
        await confirmHostedPayment();
        return;
      }
      if (result.type === 'cancel' || result.type === 'dismiss') {
        setPaymentError('Checkout was cancelled. Your order is still awaiting payment.');
        return;
      }
      setPaymentError("Payment wasn't confirmed. Try again.");
    } catch (error: any) {
      const message = String(error?.message ?? '');
      setPaymentError(
        message.includes('Manufacturer cannot receive') || message.includes('payouts are not ready')
          ? 'The manufacturer needs to finish payout setup before you can pay. Message them, then refresh.'
          : message || "Couldn't open checkout. Try again.",
      );
    } finally {
      setPaying(false);
    }
  }, [sample, paying, confirmHostedPayment]);

  useEffect(() => {
    if (paymentPrompt === '1' && !paymentPromptConsumed.current && sample?.status === 'pending_payment' && sample.manufacturerPayoutReady === true && !paying) {
      paymentPromptConsumed.current = true;
      void handlePaySecurely();
    }
  }, [paymentPrompt, sample?.id, sample?.status, paying, handlePaySecurely]);

  useEffect(() => {
    if (reviewActionConsumed.current || !sample) return;
    if (action !== 'approve' && action !== 'revision') return;
    reviewActionConsumed.current = true;
    const reviewable = (sample.status === 'review_needed' || sample.status === 'delivered') && !sample.review;
    if (!reviewable) return;
    setReviewDecision(action === 'approve' ? 'approved' : 'revision_requested');
    setReviewMode(true);
    setTimeout(() => {
      if (reviewSectionY.current != null) reviewSectionRef.current?.scrollTo({ y: reviewSectionY.current, animated: true });
    }, 250);
  }, [action, sample]);

  // A Checkout redirect can recreate the app (cold return) or update route
  // params in place (warm return). Confirmation is idempotent server-side;
  // consume this marker locally and remove it from the route to avoid loops.
  useEffect(() => {
    if (paymentReturn !== '1' || paymentReturnConsumed.current || !sample || paying) return;
    paymentReturnConsumed.current = true;
    router.setParams({ paymentReturn: undefined, paymentPrompt: undefined } as never);
    void confirmHostedPayment();
  }, [paymentReturn, sample?.id, paying, confirmHostedPayment, router]);

  // Opens the review form and brings it into view (it sits below the fold).
  const openReview = useCallback(() => {
    setReviewMode(true);
    setTimeout(() => {
      if (reviewSectionY.current != null) reviewSectionRef.current?.scrollTo({ y: reviewSectionY.current, animated: true });
    }, 250);
  }, []);

  const setRating = (dim: keyof RatingState) => (val: number) =>
    setRatings(prev => ({ ...prev, [dim]: val }));

  const handleSubmitReview = async () => {
    if (!sample) return;
    if (ratings.overallRating === 0) {
      Alert.alert('Add a rating', 'Pick an overall rating first.');
      return;
    }
    setReviewSubmitting(true);
    try {
      const updated = await submitSampleReview(sample.id, sample.revision, {
        decision: reviewDecision,
        ...ratings,
        notes: reviewNotes,
        imageUris: [],
      });
      if (updated) {
        setSample(current => current && current.id === updated.id
          ? { ...current, ...updated, imageUris: updated.imageUris.length ? updated.imageUris : current.imageUris }
          : updated);
      }
      setReviewMode(false);
    } catch (error) {
      if (isStaleManufacturerWrite(error)) {
        await load();
        Alert.alert('Sample changed', 'This sample changed since it was loaded. The latest version was reloaded; review it and try again.');
      } else {
        Alert.alert("Couldn't submit review", friendlyError(error, 'Try again.'));
      }
    } finally {
      setReviewSubmitting(false);
    }
  };

  const handleSubmitRevision = async () => {
    if (!sample) return;
    if (!revTitle.trim()) {
      Alert.alert('Add a title', 'Give this revision a title.');
      return;
    }
    setRevSubmitting(true);
    try {
      const updated = await addSampleRevision(sample.id, sample.revision, {
        title: revTitle,
        notes: revNotes,
        priority: revPriority,
        deadline: revDeadline || undefined,
        imageUris: [],
        fileIds: [],
      });
      if (updated) {
        setSample(current => current && current.id === updated.id
          ? { ...current, ...updated, imageUris: updated.imageUris.length ? updated.imageUris : current.imageUris }
          : updated);
      }
      setRevisionMode(false);
      setRevTitle(''); setRevNotes(''); setRevDeadline('');
    } catch (error) {
      if (isStaleManufacturerWrite(error)) {
        await load();
        Alert.alert('Sample changed', 'This sample changed since it was loaded. The latest version was reloaded; review it and try again.');
      } else {
        Alert.alert("Couldn't submit revision", friendlyError(error, 'Try again.'));
      }
    } finally {
      setRevSubmitting(false);
    }
  };

  const handleAddImage = useCallback(async () => {
    if (!sample || imageUploading) return;

    const { status } = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (status !== 'granted') {
      Alert.alert(
        'Photo access needed',
        'Allow photo library access in Settings to upload sample images.',
      );
      return;
    }

    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      quality: 0.9,
      allowsMultipleSelection: false,
      allowsEditing: false,
    });
    if (result.canceled || result.assets.length === 0) return;

    const asset = result.assets[0];
    const uri = asset.uri;
    const ext = uri.split('.').pop()?.toLowerCase() ?? 'jpg';
    const mimeMap: Record<string, string> = {
      jpg: 'image/jpeg', jpeg: 'image/jpeg',
      png: 'image/png', webp: 'image/webp',
      heic: 'image/heic', heif: 'image/heif',
    };
    const contentType = asset.mimeType ?? mimeMap[ext] ?? 'image/jpeg';

    setImageUploading(true);
    try {
      // Read the file bytes so we can send them as the raw PUT body and report
      // an accurate size for server-side validation.
      // Shared compress/resize step first (product preset; fails open).
      const prepared = await prepareImageForUpload({ uri, mimeType: contentType }, 'product');
      const file = new FSFile(prepared.uri);
      const bytes = await file.bytes();
      // The authenticated API enforces the byte limit and validates image
      // signatures before it writes any object to private storage.
      const updated = await uploadSampleImage(sample.id, prepared.mimeType || contentType, bytes);
      setSample(current => current && current.id === sample.id
        ? { ...current, imageUris: updated.imageUrls, revision: updated.revision }
        : current);
    } catch (err: any) {
      console.error('[SampleDetail] image upload error:', err);
      Alert.alert('Upload failed', friendlyError(err, 'Try again.'));
    } finally {
      setImageUploading(false);
    }
  }, [sample, imageUploading, load]);

  const handleMessage = async () => {
    if (!sample) return;
    try {
      const threadId = sample.threadId ?? (await getOrCreateConversation(sample.manufacturerId, {
        sampleId: sample.id,
        contextLabel: `Sample: ${sample.productName}`,
      })).id;
      router.push({ pathname: '/manufacturer-messages', params: { threadId } } as any);
    } catch (error) {
      Alert.alert("Couldn't open messages", friendlyError(error, 'Try again.'));
    }
  };

  if (loading) {
    return (
      <BrandthreadScreen noSafeTop>
        <ScreenHeader title="Sample details" onBack={() => goBackOr(router)} />
        <View style={s.loadingContainer}>
          <LoadingSkeleton height={120} style={s.skeleton} />
          <LoadingSkeleton height={200} style={s.skeleton} />
          <LoadingSkeleton height={160} style={s.skeleton} />
        </View>
      </BrandthreadScreen>
    );
  }

  if (!sample && loadError) {
    return (
      <BrandthreadScreen noSafeTop>
        <ScreenHeader title="Sample details" onBack={() => goBackOr(router)} />
        <View style={s.centered}>
          <EmptyState
            icon="alert-circle"
            title="Couldn't load this sample"
            description="Check your connection and try again."
            action={{ label: 'Retry', onPress: () => { void load(true); } }}
          />
        </View>
      </BrandthreadScreen>
    );
  }

  if (!sample) {
    return (
      <BrandthreadScreen noSafeTop>
        <ScreenHeader title="Sample details" onBack={() => goBackOr(router)} />
        <View style={s.centered}>
          <EmptyState
            icon="package"
            title="Sample not found"
            description="It may have been withdrawn."
            action={{ label: 'Back', onPress: () => goBackOr(router) }}
          />
        </View>
      </BrandthreadScreen>
    );
  }

  const canReview = sample.status === 'review_needed' || sample.status === 'delivered';
  const currentStatusIdx = SAMPLE_STATUSES.indexOf(sample.status as SampleStatus);

  // Derive primary bottom action
  const isPendingPayment = sample.status === 'pending_payment';
  const primaryLabel = isPendingPayment
    ? (sample.manufacturerPayoutReady !== true ? 'Manufacturer payout setup required' : 'Pay securely')
    : (canReview && !sample.review)
      ? 'Write review'
      : 'Message manufacturer';
  const primaryIcon = (isPendingPayment
    ? (sample.manufacturerPayoutReady !== true ? 'alert-circle' : 'lock')
    : (canReview && !sample.review) ? 'star' : 'message-square') as 'alert-circle' | 'lock' | 'star' | 'message-square';
  const primaryAction = isPendingPayment
    ? handlePaySecurely
    : (canReview && !sample.review)
      ? openReview
      : handleMessage;
  const primaryDisabled = isPendingPayment && sample.manufacturerPayoutReady !== true;

  return (
    <BrandthreadScreen noSafeTop>
      <ScreenHeader
        title="Sample details"
        onBack={() => goBackOr(router)}
        actions={[{ icon: 'help-circle', accessibilityLabel: 'Help center', onPress: () => router.push('/help' as never) }]}
      />
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
        <ScrollView
          ref={reviewSectionRef}
          showsVerticalScrollIndicator={false}
          contentContainerStyle={[s.scroll, { paddingBottom: insets.bottom + COMP.buttonH + 72 }]}
        >
          {/* ── HEADER BADGES ────────────────────────────────────── */}
          <View style={s.badgeRow}>
            <StatusBadge label={STATUS_LABELS[sample.status] ?? sample.status} variant={statusVariant(sample.status)} />
            <StatusBadge label={TYPE_LABELS[sample.type] ?? sample.type} variant="neutral" />
          </View>

          {/* ── PAYMENT REQUIRED ─────────────────────────────────── */}
          {sample.status === 'pending_payment' && (
            <BrandthreadCard style={s.section} elevated>
              <Text style={s.paymentTitle}>Payment required</Text>
              <Text style={s.paymentText}>
                {sample.manufacturerPayoutReady !== true
                  ? 'The manufacturer needs to finish payout setup before you can pay. Message them, then refresh.'
                  : 'Pay securely. Funds are held until your sample ships.'}
              </Text>
              {!!paymentError && <Text style={[s.paymentError, { color: colors.destructive }]}>{paymentError}</Text>}
            </BrandthreadCard>
          )}

          {/* ── STATUS TIMELINE ──────────────────────────────────── */}
          <SectionHeader
            title="Progress"
            action={{ label: 'Live tracker', onPress: () => router.push({ pathname: '/production-detail', params: { id: sample.id } } as never) }}
            style={s.sectionHeader}
          />
          <BrandthreadCard style={s.section}>
            <SampleTimeline
              currentStatus={sample.status}
              imageUris={sample.imageUris}
            />
          </BrandthreadCard>

          {/* ── DETAILS ──────────────────────────────────────────── */}
          <SectionHeader title="Details" style={s.sectionHeader} />
          <BrandthreadCard style={s.section}>
            <View style={s.infoRow}>
              <Text style={s.infoLabel}>Product</Text>
              <Text style={s.infoValue}>{sample.productName}</Text>
            </View>
            <View style={s.infoRow}>
              <Text style={s.infoLabel}>Manufacturer</Text>
              <Text style={s.infoValue}>{manufacturerName}</Text>
            </View>
            <View style={s.infoRow}>
              <Text style={s.infoLabel}>Type</Text>
              <Text style={s.infoValue}>{TYPE_LABELS[sample.type]}</Text>
            </View>
            <View style={s.infoRow}>
              <Text style={s.infoLabel}>Cost</Text>
              <Text style={s.infoValue}>{formatCents(sample.costCents)}</Text>
            </View>
            <View style={s.infoRow}>
              <Text style={s.infoLabel}>Payment</Text>
              <Text style={[s.infoValue, sample.paymentStatus === 'paid' && s.paidText]}>
                {sample.paymentStatus.charAt(0).toUpperCase() + sample.paymentStatus.slice(1)}
              </Text>
            </View>
            <View style={s.infoRow}>
              <Text style={s.infoLabel}>Est. completion</Text>
              <Text style={s.infoValue}>{formatDate(sample.estimatedCompletionDate)}</Text>
            </View>
            {sample.trackingNumber && (
              <View style={s.infoRow}>
                <Text style={s.infoLabel}>Tracking</Text>
                <Text style={s.infoValue}>
                  {sample.trackingNumber}{sample.trackingCarrier ? ` · ${sample.trackingCarrier}` : ''}
                </Text>
              </View>
            )}
            {sample.notes && (
              <>
                <View style={s.separator} />
                <Text style={s.notesLabel}>Notes</Text>
                <Text style={s.notesText}>{sample.notes}</Text>
              </>
            )}
          </BrandthreadCard>

          {/* ── IMAGES ───────────────────────────────────────────── */}
          <SectionHeader
            title="Images"
            action={imageUploading ? undefined : { label: 'Add image', onPress: handleAddImage }}
            style={s.sectionHeader}
          />
          {imageUploading && (
            <View style={s.uploadingRow}>
              <ActivityIndicator size="small" color={colors.accentForeground} />
              <Text style={s.uploadingText}>Uploading…</Text>
            </View>
          )}
          {sample.imageUris.length > 0 ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={s.imageScroll} contentContainerStyle={s.imageScrollContent}>
              {sample.imageUris.map((uri, i) => (
                <Image cachePolicy="memory-disk" key={i} source={{ uri }} style={s.sampleImage} />
              ))}
            </ScrollView>
          ) : (
            <TouchableOpacity onPress={handleAddImage} disabled={imageUploading} activeOpacity={0.75}>
              <GradientCard style={[s.section, s.imagePlaceholder]} colors={theme.glowGradient}>
                <Icon name="camera" size={ICON.xl} color={colors.accentForeground} style={{ marginBottom: SP.sm }} />
                <Text style={s.imagePlaceholderText}>No images yet</Text>
                <Text style={s.imagePlaceholderSub}>Tap to add a sample progress photo</Text>
              </GradientCard>
            </TouchableOpacity>
          )}

          {/* ── REVISION HISTORY ─────────────────────────────────── */}
          {sample.revisions.length > 0 && (
            <>
              <SectionHeader title={`Revision history (${sample.revisions.length})`} style={s.sectionHeader} />
              {sample.revisions.map(rev => (
                <BrandthreadCard key={rev.id} style={s.section}>
                  <View style={s.revHeader}>
                    <Text style={s.revTitle}>{rev.title}</Text>
                    <View style={s.revBadges}>
                      <StatusBadge
                        label={rev.priority.charAt(0).toUpperCase() + rev.priority.slice(1)}
                        variant={priorityVariant(rev.priority)}
                        small
                      />
                      <StatusBadge
                        label={rev.status.replace(/_/g, ' ')}
                        variant={rev.status === 'completed' ? 'success' : rev.status === 'in_progress' ? 'purple' : 'neutral'}
                        small
                      />
                    </View>
                  </View>
                  {rev.notes ? <Text style={s.revNotes}>{rev.notes}</Text> : null}
                  {rev.deadline && <Text style={s.revDeadline}>Deadline: {formatDate(rev.deadline)}</Text>}
                </BrandthreadCard>
              ))}
            </>
          )}

          {/* ── REVIEW SECTION ───────────────────────────────────── */}
          {/* The "Write review" button lives in the action bar; this section
              shows the form once it's open, or the submitted review. */}
          {(sample.review || (canReview && reviewMode)) && (
            <>
              <View onLayout={(e) => { reviewSectionY.current = e.nativeEvent.layout.y; }} />
              <SectionHeader title="Review" style={s.sectionHeader} />
              {sample.review ? (
                <BrandthreadCard style={s.section} elevated>
                  <View style={s.reviewHeader}>
                    <Text style={s.reviewDecisionLabel}>Decision</Text>
                    <StatusBadge
                      label={sample.review.decision === 'approved' ? 'Approved' : sample.review.decision === 'rejected' ? 'Rejected' : 'Revision requested'}
                      variant={sample.review.decision === 'approved' ? 'success' : sample.review.decision === 'rejected' ? 'error' : 'warning'}
                    />
                  </View>
                  {RATING_DIMENSIONS.map(dim => (
                    <View key={dim.key} style={s.ratingRow}>
                      <Text style={s.ratingLabel}>{dim.label}</Text>
                      <StarRow rating={(sample.review as any)[dim.key]} readonly />
                    </View>
                  ))}
                  {sample.review.notes ? (
                    <>
                      <View style={s.separator} />
                      <Text style={s.notesLabel}>Notes</Text>
                      <Text style={s.notesText}>{sample.review.notes}</Text>
                    </>
                  ) : null}
                </BrandthreadCard>
              ) : canReview && reviewMode ? (
                <BrandthreadCard style={s.section} elevated>
                  <Text style={s.reviewFormTitle}>Write a review</Text>

                  {/* Decision chips */}
                  <Text style={s.chipGroupLabel}>Decision</Text>
                  <View style={s.chipRow}>
                    {(
                      [
                        { key: 'approved', label: 'Approve', variant: 'success' },
                        { key: 'revision_requested', label: 'Request revision', variant: 'warning' },
                        { key: 'rejected', label: 'Reject', variant: 'error' },
                      ] as const
                    ).map(opt => (
                      <TouchableOpacity
                        key={opt.key}
                        onPress={() => setReviewDecision(opt.key)}
                        accessibilityRole="radio"
                        accessibilityLabel={opt.label}
                        accessibilityState={{ selected: reviewDecision === opt.key, checked: reviewDecision === opt.key }}
                        style={[s.chip, reviewDecision === opt.key && s.chipActive]}
                      >
                        <Text style={[s.chipText, reviewDecision === opt.key && s.chipTextActive]}>
                          {opt.label}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>

                  {/* Star ratings */}
                  {RATING_DIMENSIONS.map(dim => (
                    <View key={dim.key} style={s.ratingRow}>
                      <Text style={s.ratingLabel}>{dim.label}</Text>
                      <StarRow rating={ratings[dim.key]} onRate={setRating(dim.key)} />
                    </View>
                  ))}

                  {/* Notes */}
                  <View style={s.formGap}>
                    <FormInput
                      label="Notes"
                      value={reviewNotes}
                      onChange={setReviewNotes}
                      placeholder="Share detailed feedback for the manufacturer…"
                      multiline
                    />
                    <PrimaryButton
                      label="Submit review"
                      onPress={handleSubmitReview}
                      loading={reviewSubmitting}
                      icon="send"
                    />
                    <SecondaryButton
                      label="Cancel"
                      onPress={() => setReviewMode(false)}
                    />
                  </View>
                </BrandthreadCard>
              ) : null}
            </>
          )}

          {/* ── REVISION REQUEST FORM ────────────────────────────── */}
          {revisionMode && (
            <>
              <SectionHeader title="Request revision" style={s.sectionHeader} />
              <BrandthreadCard style={s.section} elevated>
                <View style={s.formGap}>
                  <FormInput
                    label="Title"
                    value={revTitle}
                    onChange={setRevTitle}
                    placeholder="e.g. Adjust collar width"
                  />
                  <FormInput
                    label="Detailed notes"
                    value={revNotes}
                    onChange={setRevNotes}
                    placeholder="Describe the change needed in detail…"
                    multiline
                  />
                  <Text style={s.chipGroupLabel}>Priority</Text>
                  <View style={s.chipRow}>
                    {(['low', 'medium', 'high'] as const).map(p => (
                      <TouchableOpacity
                        key={p}
                        onPress={() => setRevPriority(p)}
                        accessibilityRole="radio"
                        accessibilityLabel={`${p.charAt(0).toUpperCase() + p.slice(1)} priority`}
                        accessibilityState={{ selected: revPriority === p, checked: revPriority === p }}
                        style={[s.chip, revPriority === p && s.chipActive]}
                      >
                        <Text style={[s.chipText, revPriority === p && s.chipTextActive]}>
                          {p.charAt(0).toUpperCase() + p.slice(1)}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                  <NativeDateTimeField
                    mode="date"
                    label="Deadline"
                    placeholder="Optional"
                    value={ymdToDate(revDeadline)}
                    onChange={(d) => setRevDeadline(dateToYmd(d))}
                    onClear={() => setRevDeadline('')}
                    minimumDate={startOfToday()}
                    testID="sample-revision-deadline"
                  />
                  <PrimaryButton
                    label="Submit revision"
                    onPress={handleSubmitRevision}
                    loading={revSubmitting}
                    icon="edit-3"
                  />
                  <SecondaryButton
                    label="Cancel"
                    onPress={() => setRevisionMode(false)}
                  />
                </View>
              </BrandthreadCard>
            </>
          )}
        </ScrollView>

        {/* ── ACTION BAR ───────────────────────────────────────────── */}
        <View style={[s.actionBar, { paddingBottom: Math.max(insets.bottom, SP.md) }]}>
          {/* One row: the contextual secondary action, then the primary.
              Help center is the "?" in the header. */}
          {canReview && (
            <SecondaryButton
              label="Request revision"
              onPress={() => setRevisionMode(true)}
              icon="edit-3"
              style={s.actionBtn}
            />
          )}

          {/* Primary action: context-driven */}
          <PrimaryButton
            label={primaryLabel}
            onPress={primaryAction}
            icon={primaryIcon}
            loading={paying && isPendingPayment}
            disabled={primaryDisabled}
            style={s.actionBtn}
          />
        </View>
      </KeyboardAvoidingView>
    </BrandthreadScreen>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────

const makeStyles = (theme: AppThemePreset) => StyleSheet.create({
  scroll: {
    paddingTop: SP.sm,
  },
  section: {
    marginHorizontal: SP.md,
    marginBottom: SP.sm,
  },
  sectionHeader: {
    marginTop: SP.sm,
  },
  paymentTitle: { fontSize: FS.base, fontFamily: FONT.bold, color: theme.text, marginBottom: SP.xs },
  paymentText: { fontSize: FS.sm, fontFamily: FONT.regular, color: theme.muted, marginBottom: SP.md },
  paymentError: { fontSize: FS.sm, fontFamily: FONT.medium, marginBottom: SP.sm },
  loadingContainer: {
    padding: SP.md,
    gap: SP.md,
  },
  skeleton: {
    marginHorizontal: SP.md,
  },
  centered: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // Badge row
  badgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SP.sm,
    paddingHorizontal: SP.md,
    marginBottom: SP.sm,
  },

  // InfoRow
  infoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: SP.xs,
  },
  infoLabel: {
    fontSize: FS.sm,
    fontFamily: FONT.medium,
    color: theme.muted,
    flex: 1,
  },
  infoValue: {
    fontSize: FS.sm,
    fontFamily: FONT.semibold,
    color: theme.text,
    textAlign: 'right',
    flex: 1,
  },
  paidText: {
    color: theme.text,
  },

  // Separator
  separator: {
    height: 1,
    backgroundColor: theme.border,
    marginVertical: SP.sm,
  },

  // Notes
  notesLabel: {
    fontSize: FS.xs,
    fontFamily: FONT.semibold,
    color: theme.muted,
    marginBottom: SP.xs,
    letterSpacing: 0.2,
  },
  notesText: {
    fontSize: FS.sm,
    fontFamily: FONT.regular,
    color: theme.text,
    lineHeight: 20,
  },

  // Images
  imageScroll: {
    marginBottom: SP.sm,
  },
  imageScrollContent: {
    paddingHorizontal: SP.md,
    gap: SP.sm,
  },
  sampleImage: {
    width: 180,
    height: 180,
    borderRadius: RADIUS.md,
    backgroundColor: theme.surface,
  },
  imagePlaceholder: {
    alignItems: 'center',
    paddingVertical: SP.xl,
  },
  imagePlaceholderText: {
    fontSize: FS.base,
    fontFamily: FONT.semibold,
    color: theme.muted,
    marginBottom: SP.xs,
  },
  imagePlaceholderSub: {
    fontSize: FS.sm,
    fontFamily: FONT.regular,
    color: theme.subtle,
    textAlign: 'center',
  },
  uploadingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SP.sm,
    paddingHorizontal: SP.md,
    paddingBottom: SP.sm,
  },
  uploadingText: {
    fontSize: FS.sm,
    fontFamily: FONT.regular,
    color: theme.muted,
  },

  // Revision
  revHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    marginBottom: SP.xs,
    gap: SP.sm,
  },
  revTitle: {
    fontSize: FS.base,
    fontFamily: FONT.semibold,
    color: theme.text,
    flex: 1,
  },
  revBadges: {
    flexDirection: 'row',
    gap: SP.xs,
    flexShrink: 0,
  },
  revNotes: {
    fontSize: FS.sm,
    fontFamily: FONT.regular,
    color: theme.muted,
    lineHeight: 18,
    marginTop: SP.xs,
  },
  revDeadline: {
    fontSize: FS.xs,
    fontFamily: FONT.medium,
    color: theme.subtle,
    marginTop: SP.xs,
  },

  // Review
  reviewHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: SP.md,
  },
  reviewDecisionLabel: {
    fontSize: FS.sm,
    fontFamily: FONT.semibold,
    color: theme.muted,
  },
  reviewFormTitle: {
    fontSize: FS.md,
    fontFamily: FONT.bold,
    color: theme.text,
    marginBottom: SP.md,
    letterSpacing: -0.2,
  },
  ratingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: SP.xs,
  },
  ratingLabel: {
    fontSize: FS.sm,
    fontFamily: FONT.medium,
    color: theme.muted,
    flex: 1,
  },

  // Chips
  chipGroupLabel: {
    fontSize: FS.xs,
    fontFamily: FONT.semibold,
    color: theme.muted,
    marginBottom: SP.sm,
    marginTop: SP.sm,
    letterSpacing: 0.2,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: SP.sm,
    marginBottom: SP.sm,
  },
  chip: {
    paddingHorizontal: SP.md,
    paddingVertical: SP.sm,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: theme.border,
    backgroundColor: theme.surface,
  },
  chipActive: {
    borderColor: theme.text,
    backgroundColor: 'transparent',
  },
  chipText: {
    fontSize: FS.sm,
    fontFamily: FONT.medium,
    color: theme.muted,
  },
  chipTextActive: {
    color: theme.accentLight,
    fontFamily: FONT.semibold,
  },

  // Form
  formGap: {
    gap: SP.md,
  },

  // Action bar
  actionBar: {
    borderTopWidth: 1,
    borderTopColor: theme.border,
    backgroundColor: theme.background,
    paddingHorizontal: SP.md,
    paddingTop: SP.sm,
    flexDirection: 'row',
    gap: SP.sm,
  },
  actionBtn: {
    flex: 1,
  },
});

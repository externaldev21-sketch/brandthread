import * as Haptics from 'expo-haptics';
import { radius as ControlRadius } from '@/constants/radii';
/**
 * Buyer Order Detail
 *
 * Depop-inspired hierarchy:
 *   1. Status badge + progress timeline (most prominent)
 *   2. Items — with thumbnail images, title, variant, qty × price
 *   3. Shipping address
 *   4. Payment/totals receipt
 *   5. Tracking, pre-order info, return status
 *   6. Secondary actions (cancel, return, report)
 *
 * Rating flow (delivered orders only, real API orders only):
 *   - "Leave feedback" CTA in bottom bar → inline star picker sheet
 *   - Star selection → optional review text → Submit
 *   - On submit: real api.reviews.create() call
 *   - Post-submit: "Thanks for reviewing" state, no re-entry
 *   - Gate: order.status === 'delivered' && !reviewSubmitted && real order ID (not local/demo)
 */
import { shareInvoice, invoiceFromBuyerOrder } from '@/lib/invoice';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { goBackOr } from '@/lib/navigation/goBackOr';
import {
  View, Text, ScrollView, TouchableOpacity, Alert, StyleSheet,
  ActivityIndicator, Modal, TextInput, RefreshControl,
  Linking, Platform, type LayoutChangeEvent,
} from 'react-native';
import { CachedImage as Image } from '@/components/CachedImage';
import { KeyboardAvoidingView } from '@/components/KeyboardProviderCompat';
import * as Clipboard from 'expo-clipboard';
import { useLocalSearchParams, useRouter, useFocusEffect } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAuth } from '@clerk/expo';
import { haptics } from '@/lib/haptics';
import * as ImagePicker from 'expo-image-picker';
import { FIT_OPTIONS, MAX_REVIEW_PHOTOS, addReviewPhotos, type FitOption } from '@/lib/reviewDisplay';
import { getPreviewBuyerOrder, isPreviewOrderId } from '@/lib/previewOrders';
import { getPreviewBuyerOrderView, isPreviewCommerceId } from '@/lib/previewCommerce';
import { useReorderFlow } from '@/components/orders/ReorderFlow';
import { MysteryReveal } from '@/components/orders/MysteryReveal';
import { mapDelivery, safeTrackingUrl } from '@/lib/deliveryGuarantee';
import { DeliveryTrackerCard, AutoRefundCard } from '@/components/orders/DeliveryTracker';
import { useAppTheme } from '@/contexts/AppThemeContext';
import type { AppThemePreset } from '@/contexts/AppThemeContext';
import { Icon } from '@/components/ui/Icon';
import { Button } from '@/components/ui/Button';
import { AddToWalletButton } from '@/components/orders/AddToWalletButton';
import { BuyerOrderView, cancellationReasonLabel, OrderStatus, TrackingStatus } from '@/services/orderTypes';
import type { BuyerOrderApiRow, BuyerOrderItemApiRow } from '@/services/orderService';
import { useApi } from '@/hooks/useApi';
import { FONT, FS, SP, RADIUS, COMP, ICON } from '@/lib/theme';
import {
  BrandthreadScreen, BrandthreadCard,
  GradientCard, StatusBadge, PrimaryButton, SecondaryButton, PressableScale,
} from '@/components/BrandthreadUI';
import { ScreenHeader } from '@/components/ScreenHeader';
import { UnavailableScreen, isMissingParam } from '@/components/ui/UnavailableScreen';
import { ModalSafeArea } from '@/components/ModalSafeArea';
import { ResponsiveContainer } from '@/components/layout';
import { OrderProgressTimeline } from '@/components/orders/OrderProgressTimeline';
import { ShipmentHeadline, ShipmentMapPlaceholder, hasShipped, type ShipmentInfo } from '@/components/orders/ShipmentTracking';
import { formatCents } from '@/lib/money';
import { visibleOrderForBuyer } from '@/lib/buyerOrdersVisibility';
import { canBuyerCancel } from '@/services/orderPolicy';
import { CancelDeadlineNote } from '@/components/orders/CancelDeadlineNote';
import { refundExpectedLabel } from '@/lib/refundEta';
import { SheetRise } from '@/components/motion/SheetRise';
import { BuyerProtectionNote } from '@/components/BuyerProtectionNote';
import { productDetailHref, profileHref } from '@/lib/profileNavigation';
import { formatDate } from '@/lib/format';
import { isRefundEligible, isReturnEligible, returnReasonLabel, statusLabel as returnStatusLabel, type ReturnStatusKey } from '@/lib/returns';
import { useQueryClient } from '@tanstack/react-query';
import { PRESS_IN_REUSE_MS, queryKeys } from '@/lib/queryClient';
import { classifyNetworkError } from '@/lib/networkNotice';
import { useRealtimeConnected, useRealtimeEvents } from '@/lib/realtime/conversationRealtime';
import { syncOrderActivities } from '@/lib/nativeSystem';

// ─── Helpers ──────────────────────────────────────────────────────────────────

const GRAD_CARD_GLOW = ['rgba(255,255,255,0.06)', 'rgba(255,255,255,0.01)'] as const;

function fmtDate(iso: string): string {
  return formatDate(iso, { month: 'short', day: 'numeric', year: 'numeric' });
}

// Builds a real carrier tracking URL from the carrier name + tracking number.
// Falls back to a tracking-number web search when the carrier isn't recognized.
function carrierTrackingUrl(carrier: string | undefined, trackingNumber: string): string {
  const key = (carrier ?? '').toLowerCase();
  const encoded = encodeURIComponent(trackingNumber);
  if (key.includes('usps')) return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${encoded}`;
  if (key.includes('ups')) return `https://www.ups.com/track?tracknum=${encoded}`;
  if (key.includes('fedex')) return `https://www.fedex.com/fedextrack/?trknbr=${encoded}`;
  if (key.includes('dhl')) return `https://www.dhl.com/en/express/tracking.html?AWB=${encoded}`;
  return `https://www.google.com/search?q=${encoded}+tracking`;
}

// Monochrome (item 107): every normal order state is the neutral badge;
// only real problems keep the error treatment.
function statusBadgeVariant(status: OrderStatus): 'info' | 'purple' | 'warning' | 'success' | 'neutral' | 'error' {
  switch (status) {
    case 'new':           return 'neutral';
    case 'processing':    return 'neutral';
    case 'ready_to_ship': return 'neutral';
    case 'shipped':       return 'neutral';
    case 'delivered':     return 'neutral';
    case 'cancelled':     return 'neutral';
    case 'refunded':      return 'error';
    case 'disputed':      return 'error';
    default:              return 'neutral';
  }
}

function statusBadgeLabel(status: OrderStatus): string {
  switch (status) {
    case 'new':           return 'NEW';
    case 'processing':    return 'PROCESSING';
    case 'ready_to_ship': return 'READY TO SHIP';
    case 'shipped':       return 'SHIPPED';
    case 'delivered':     return 'DELIVERED';
    case 'cancelled':     return 'CANCELLED';
    case 'refunded':      return 'REFUNDED';
    case 'disputed':      return 'DISPUTED';
    default:              return (status as string).toUpperCase();
  }
}

function trackingStatusLabel(ts: TrackingStatus): string {
  switch (ts) {
    case 'label_created':    return 'Label Created';
    case 'accepted':         return 'Accepted';
    case 'in_transit':       return 'In Transit';
    case 'out_for_delivery': return 'Out for Delivery';
    case 'delivered':        return 'Delivered';
    case 'exception':        return 'Exception';
    case 'returned_to_sender': return 'Returned to Sender';
    default: return ts;
  }
}

function trackingStatusVariant(ts: TrackingStatus): 'info' | 'purple' | 'warning' | 'success' | 'neutral' | 'error' {
  switch (ts) {
    case 'label_created': return 'neutral';
    case 'accepted':      return 'neutral';
    case 'in_transit':    return 'neutral';
    case 'out_for_delivery': return 'neutral';
    case 'delivered':     return 'neutral';
    case 'exception':     return 'error';
    case 'returned_to_sender': return 'error';
    default:              return 'neutral';
  }
}

function fulfillmentStatusLabel(fs: string): string {
  switch (fs) {
    case 'unfulfilled':          return 'Unfulfilled';
    case 'partially_fulfilled':  return 'Partially Fulfilled';
    case 'fulfilled':            return 'Fulfilled';
    case 'manufacturer_pending': return 'In Production';
    case 'returned':             return 'Returned';
    case 'cancelled':            return 'Cancelled';
    default:                     return fs;
  }
}

/** Returns true when the order ID is a real API order (not a local/demo ID). */
function isRealOrderId(id: string | undefined): boolean {
  if (!id) return false;
  // Demo/local IDs generated with Date.now().toString(36) are short + alphabetic
  // Real server IDs are UUIDs (36 chars) or numeric strings ≥ 8 digits
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return true;
  if (/^\d{6,}$/.test(id)) return true;
  return false;
}

// The order's progress is now rendered entirely by the shared
// OrderStatusTimeline component (see components/orders/OrderStatusTimeline)
// so the seller and buyer screens can never disagree on stage order or
// terminal-state handling. Terminal (non-happy-path) statuses that get their
// own exception treatment throughout this screen.
const TERMINAL_STATUSES: OrderStatus[] = ['cancelled', 'refunded', 'disputed'];

// ─── Section Card ─────────────────────────────────────────────────────────────

function SectionCard({ title, children }: { title: string; children: React.ReactNode }) {
  const { theme } = useAppTheme();
  return (
    <View style={sc.root}>
      <Text style={[sc.title, { color: theme.muted }]}>{title}</Text>
      <BrandthreadCard>{children}</BrandthreadCard>
    </View>
  );
}

const sc = StyleSheet.create({
  root:  { marginBottom: SP.md },
  title: { fontSize: FS.sm, fontFamily: FONT.semibold, marginBottom: SP.sm, paddingHorizontal: SP.md },
});

// ─── Row ──────────────────────────────────────────────────────────────────────

function Row({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  const { theme } = useAppTheme();
  return (
    <View style={row.root}>
      <Text style={[row.label, { color: theme.muted }]}>{label}</Text>
      <Text style={[row.value, { color: theme.text }, mono && row.mono]}>{value}</Text>
    </View>
  );
}

const row = StyleSheet.create({
  root:  { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: SP.xs },
  label: { fontSize: FS.sm, fontFamily: FONT.regular, flex: 1 },
  value: { fontSize: FS.sm, fontFamily: FONT.semibold, flex: 1, textAlign: 'right' },
  mono:  { fontFamily: FONT.regular, fontSize: FS.xs },
});

// ─── Star Rating component ────────────────────────────────────────────────────
// Filled stars use theme.warning (the same themed amber token seller-reviews.tsx
// uses for its Stars component) instead of a fixed hex, so ratings stay legible
// but still react to all 12 themes.

function StarRating({ rating, size = 36, interactive = true, onRate }: {
  rating: number; size?: number; interactive?: boolean; onRate?: (r: number) => void;
}) {
  const { theme } = useAppTheme();
  return (
    <View style={{ flexDirection: 'row', gap: 6 }}>
      {[1, 2, 3, 4, 5].map(n => (
        <TouchableOpacity
          key={n}
          onPress={interactive && onRate ? () => {
            haptics.selection();
            onRate(n);
          } : undefined}
          disabled={!interactive || !onRate}
          activeOpacity={0.7}
          accessibilityRole={interactive ? 'button' : 'image'}
          accessibilityLabel={`${n} star${n > 1 ? 's' : ''}`}
          accessibilityState={interactive ? { selected: n <= rating } : undefined}
        >
          <Text style={{ fontSize: size, color: n <= rating ? theme.warning : theme.muted }}>★</Text>
        </TouchableOpacity>
      ))}
    </View>
  );
}

export interface ReviewExtras {
  photoUris: string[]; fitNote: FitOption | null;
  /** Optional detail ratings (0 = not rated). */
  shipSpeedRating: number; accuracyRating: number;
}

// ─── Inline review rating sheet (Depop-pattern) ───────────────────────────────

function ReviewSheet({
  visible, sellerName, onClose, onSubmit, submitting,
}: {
  visible: boolean; sellerName: string;
  onClose: () => void; onSubmit: (rating: number, body: string, extras: ReviewExtras) => void;
  submitting: boolean;
}) {
  const insets = useSafeAreaInsets();
  const { theme } = useAppTheme();
  const [rating, setRating] = useState(0);
  const [body, setBody] = useState('');
  const [photos, setPhotos] = useState<string[]>([]);
  const [fit, setFit] = useState<FitOption | null>(null);
  const [photoNotice, setPhotoNotice] = useState<string | null>(null);
  const [accuracyRating, setAccuracyRating] = useState(0);
  const [shipSpeedRating, setShipSpeedRating] = useState(0);

  // Reset when sheet opens
  useEffect(() => {
    if (visible) {
      setRating(0); setBody(''); setPhotos([]); setFit(null); setPhotoNotice(null);
      setAccuracyRating(0); setShipSpeedRating(0);
    }
  }, [visible]);

  async function pickPhotos() {
    setPhotoNotice(null);
    try {
      const { status } = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (status !== 'granted') {
        setPhotoNotice('Allow photo access in Settings to add photos.');
        return;
      }
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsMultipleSelection: true,
        quality: 0.9,
        selectionLimit: MAX_REVIEW_PHOTOS - photos.length,
      });
      if (!result.canceled) setPhotos(prev => addReviewPhotos(prev, result.assets.map(a => a.uri)));
    } catch {
      setPhotoNotice('Couldn’t open your photos. Try again.');
    }
  }

  const canSubmit = rating > 0 && !submitting;
  const ratingLabel = rating === 0 ? 'Tap to rate your experience'
    : rating <= 2 ? 'Not great'
    : rating === 3 ? 'It was okay'
    : rating === 4 ? 'Pretty good'
    : 'Excellent';

  if (!visible) return null;

  return (
    <Modal transparent animationType="fade" visible={visible} onRequestClose={onClose}>
      <ModalSafeArea>
        <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <View style={{ flex: 1 }}>
      <TouchableOpacity
        style={{ ...StyleSheet.absoluteFill, backgroundColor: 'rgba(0,0,0,0.62)' }}
        activeOpacity={1}
        onPress={onClose}
        accessibilityLabel="Close review"
      />
      <SheetRise style={[rvs.sheet, { backgroundColor: theme.card, borderTopColor: theme.border, paddingBottom: Math.max(insets.bottom, SP.lg) }]}>
        {/* Handle */}
        <View style={[rvs.handle, { backgroundColor: theme.border }]} />

        {/* Header */}
        <View style={rvs.header}>
          <View style={{ flex: 1 }}>
            <Text style={[rvs.eyebrow, { color: theme.muted }]}>LEAVE FEEDBACK</Text>
            <Text style={[rvs.title, { color: theme.text }]}>Rate {sellerName}</Text>
          </View>
          <TouchableOpacity onPress={onClose} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }} accessibilityLabel="Close">
            <Icon name="x" size={22} color={theme.text} />
          </TouchableOpacity>
        </View>

        {/* Stars */}
        <View style={rvs.starsRow}>
          <StarRating rating={rating} size={42} interactive onRate={setRating} />
          <Text style={[rvs.ratingLabel, { color: theme.muted }]}>{ratingLabel}</Text>
        </View>

        {/* Rate the details (Etsy pattern): optional, shown once there's an overall rating */}
        {rating > 0 && (
          <View style={rvs.details} testID="review-detail-ratings">
            <Text style={[rvs.detailsTitle, { color: theme.text }]}>Rate the details</Text>
            {([
              ['Item as described', accuracyRating, setAccuracyRating],
              ['Shipping', shipSpeedRating, setShipSpeedRating],
            ] as const).map(([label, value, set]) => (
              <View key={label} style={rvs.detailRow} accessibilityLabel={label}>
                <Text style={[rvs.detailLabel, { color: theme.text }]} numberOfLines={1}>{label}</Text>
                <StarRating rating={value} size={24} interactive onRate={set} />
              </View>
            ))}
          </View>
        )}

        {/* Review text */}
        <TextInput
          style={[rvs.input, { backgroundColor: theme.cardElevated, borderColor: theme.border, color: theme.text }]}
          placeholder="Share your experience (optional)"
          placeholderTextColor={theme.subtle}
          value={body}
          onChangeText={setBody}
          multiline
          maxLength={500}
          textAlignVertical="top"
          accessibilityLabel="Review text"
        />
        <Text style={[rvs.charCount, { color: theme.subtle }]}>{body.length}/500</Text>

        {/* Fit */}
        <View style={rvs.chipRow} accessibilityLabel="How did it fit">
          {FIT_OPTIONS.map(option => {
            const active = fit === option;
            return (
              <PressableScale
                key={option}
                onPress={() => setFit(active ? null : option)}
                style={[rvs.chip, { borderColor: active ? theme.text : theme.border, backgroundColor: active ? theme.text : 'transparent' }]}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                accessibilityLabel={option}
              >
                <Text style={[rvs.chipText, { color: active ? theme.background : theme.muted }]}>{option}</Text>
              </PressableScale>
            );
          })}
        </View>

        {/* Add photos */}
        <View style={rvs.photoRow}>
          {photos.map(uri => (
            <View key={uri} style={rvs.photoWrap}>
              <Image cachePolicy="memory-disk" source={{ uri }} style={[rvs.photo, { backgroundColor: theme.cardElevated }]} />
              <View style={rvs.photoRemoveSlot} pointerEvents="box-none">
                <PressableScale
                  onPress={() => setPhotos(prev => prev.filter(u => u !== uri))}
                  style={[rvs.photoRemove, { backgroundColor: theme.text }]}
                  accessibilityRole="button"
                  accessibilityLabel="Remove photo"
                  hitSlop={12}
                  noMinHeight
                >
                  <Icon name="x" size={11} color={theme.background} />
                </PressableScale>
              </View>
            </View>
          ))}
          {photos.length < MAX_REVIEW_PHOTOS && (
            <PressableScale
              onPress={pickPhotos}
              style={[rvs.addPhoto, { borderColor: theme.border }]}
              accessibilityRole="button"
              accessibilityLabel="Add photos"
            >
              <Icon name="camera" size={16} color={theme.text} />
              <Text style={[rvs.addPhotoText, { color: theme.text }]}>Add photos</Text>
            </PressableScale>
          )}
        </View>
        {!!photoNotice && <Text style={[rvs.charCount, { color: theme.muted, textAlign: 'left' }]}>{photoNotice}</Text>}

        {/* Actions */}
        <View style={rvs.actions}>
          <TouchableOpacity
            style={[rvs.cancelBtn, { borderColor: theme.border }]}
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel="Cancel"
          >
            <Text style={[rvs.cancelBtnText, { color: theme.muted }]}>Not now</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[rvs.submitBtn, { backgroundColor: theme.accent }, !canSubmit && rvs.submitBtnDisabled]}
            onPress={canSubmit ? () => onSubmit(rating, body, { photoUris: photos, fitNote: fit, shipSpeedRating, accuracyRating }) : undefined}
            disabled={!canSubmit}
            activeOpacity={0.8}
            accessibilityRole="button"
            accessibilityLabel="Submit review"
            accessibilityState={{ disabled: !canSubmit, busy: submitting }}
          >
            {submitting
              ? <ActivityIndicator color={theme.onAccent} size="small" />
              : <Text style={[rvs.submitBtnText, { color: theme.onAccent }]}>Submit review</Text>
            }
          </TouchableOpacity>
        </View>
      </SheetRise>
          </View>
        </KeyboardAvoidingView>
      </ModalSafeArea>
    </Modal>
  );
}

const rvs = StyleSheet.create({
  sheet: {
    position: 'absolute', left: 0, right: 0, bottom: 0,
    borderTopLeftRadius: 16, borderTopRightRadius: 16,
    borderTopWidth: 1,
    padding: SP.lg,
  },
  handle: { width: 36, height: 4, borderRadius: 2, alignSelf: 'center', marginBottom: SP.md },
  header: { flexDirection: 'row', alignItems: 'flex-start', marginBottom: SP.lg },
  eyebrow: { fontFamily: FONT.bold, fontSize: FS.xs, marginBottom: 4 },
  title: { fontFamily: FONT.bold, fontSize: FS.lg, letterSpacing: -0.3 },
  starsRow: { alignItems: 'center', marginBottom: SP.lg, gap: SP.sm },
  ratingLabel: { fontFamily: FONT.medium, fontSize: FS.sm, textAlign: 'center' },
  details: { marginBottom: SP.md, gap: SP.xs },
  detailsTitle: { fontFamily: FONT.semibold, fontSize: FS.base, marginBottom: SP.xs },
  detailRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 44, gap: SP.sm },
  detailLabel: { flex: 1, fontFamily: FONT.regular, fontSize: FS.base },
  input: {
    minHeight: 88, borderRadius: RADIUS.md,
    borderWidth: 1, padding: SP.md,
    fontFamily: FONT.regular, fontSize: FS.sm,
    marginBottom: 4,
  },
  charCount: { fontFamily: FONT.regular, fontSize: FS.xs, textAlign: 'right', marginBottom: SP.md, fontVariant: ['tabular-nums'] },
  chipRow: { flexDirection: 'row', gap: SP.sm, marginBottom: SP.md, flexWrap: 'wrap' },
  chip: { paddingHorizontal: 14, minHeight: 40, borderRadius: ControlRadius.md, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  chipText: { fontFamily: FONT.semibold, fontSize: FS.meta },
  photoRow: { flexDirection: 'row', gap: SP.sm, marginBottom: SP.md, alignItems: 'center', flexWrap: 'wrap' },
  photoWrap: { width: 56, height: 56 },
  photo: { width: 56, height: 56, borderRadius: 8 },
  photoRemoveSlot: { position: 'absolute', top: -6, right: -6 },
  photoRemove: { width: 20, height: 20, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  addPhoto: { height: 56, paddingHorizontal: 16, borderRadius: 8, borderWidth: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  addPhotoText: { fontFamily: FONT.semibold, fontSize: FS.sm },
  actions: { flexDirection: 'row', gap: SP.sm },
  cancelBtn: { flex: 1, height: COMP.buttonH, borderRadius: RADIUS.md, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  cancelBtnText: { fontFamily: FONT.semibold, fontSize: FS.sm },
  submitBtn: { flex: 2, height: COMP.buttonH, borderRadius: RADIUS.md, alignItems: 'center', justifyContent: 'center' },
  submitBtnDisabled: { opacity: 0.42 },
  submitBtnText: { fontFamily: FONT.bold, fontSize: FS.base },
});

// ─── API adapter ──────────────────────────────────────────────────────────────

/** What the order's fulfilment is, from its status (the API has no separate field). */
export function fulfillmentFromStatus(status: OrderStatus): BuyerOrderView['fulfillmentStatus'] {
  if (status === 'shipped' || status === 'delivered') return 'fulfilled';
  if (status === 'cancelled' || status === 'refunded') return 'cancelled';
  return 'unfulfilled';
}

/** A GET /api/buyer/orders/:id line item; the detail screen reads these as sent. */
type OrderDetailItemRow = Omit<BuyerOrderItemApiRow, 'productName' | 'quantity'> & {
  productName: string;
  quantity: number;
};

/** GET /api/buyer/orders/:id row (only the fields read here). */
type OrderDetailRow = Omit<BuyerOrderApiRow, 'items'> & { items?: OrderDetailItemRow[] | null };

/** A GET /api/returns/buyer row, as the return card below reads it. */
interface BuyerReturnSummary {
  id: string;
  orderId: string;
  status: string;
  reason?: string | null;
  refundAmountCents?: number | null;
  sellerResponse?: string | null;
  updatedAt: string;
}

export function adaptOrderDetail(row: OrderDetailRow): BuyerOrderView {
  const dbAddr = row.shippingAddress;
  const items = Array.isArray(row.items) ? row.items : [];
  const shippingAddress: import('@/services/orderTypes').OrderAddress = dbAddr
    ? { name: dbAddr.name ?? '', line1: dbAddr.street ?? '', line2: '', city: dbAddr.city ?? '', state: dbAddr.state ?? '', zip: dbAddr.zip ?? '', country: dbAddr.country ?? 'US', phone: '' }
    : { name: '', line1: '', city: '', state: '', zip: '', country: 'US' };

  const delivery = mapDelivery(row.delivery);
  const status = (row.status === 'pending' ? 'new' : row.status === 'fulfilled' ? 'ready_to_ship' : (row.status ?? 'new')) as OrderStatus;
  return {
    id:                row.id,
    returnWindow:      row.returnWindow,
    orderNumber:       row.orderNumber,
    sellerId:          row.ownerId ?? '',
    sellerName:        row.sellerDisplayName ?? 'Seller',
    sellerHandle:      '',
    status,
    paymentStatus:     row.stripePaymentIntentId || row.paidAt ? 'paid' : 'pending',
    // Was hard-coded 'unfulfilled', so a shipped order read "SHIPPED · Unfulfilled".
    fulfillmentStatus: fulfillmentFromStatus(status),
    lineItems: items.map((item: OrderDetailItemRow) => ({
      productId:      typeof item.productId === 'string' ? item.productId : null,
      productName:    item.productName,
      variant:        item.variantLabel ?? '',
      quantity:       item.quantity,
      unitPriceCents: item.priceCents ?? 0,
      imageUri:       item.imageUri ?? item.imageUrl ?? undefined,
    })),
    shippingAddress,
    payment: {
      subtotalCents:     row.subtotalCents ?? 0,
      shippingTotalCents: row.shippingCents ?? 0,
      // Item 109: the buyer orders API now returns these (additive); older
      // responses leave them undefined, which keeps the old receipt.
      taxTotalCents:     row.taxCents ?? 0,
      // Intl #109: DDP duties & import taxes (0 / absent on every other order).
      dutiesCents:       Math.max(0, row.dutiesCents ?? 0),
      totalCents:        row.totalCents ?? 0,
      discountCents:     Math.max(0, (row.discountAmountCents ?? 0) - (row.threadCashAppliedCents ?? 0)),
      threadCashCents:   Math.max(0, row.threadCashAppliedCents ?? 0),
    },
    trackingNumber:    row.trackingNumber    ?? undefined,
    trackingCarrier:   row.carrier           ?? undefined,
    trackingStatus:    row.trackingStatus    ?? undefined,
    estimatedDelivery: row.estimatedDelivery ?? undefined,
    shippedAt:         row.shippedAt         ?? undefined,
    paidAt:            row.paidAt            ?? undefined,
    isPreOrder:        delivery?.isPreorder ?? false,
    preOrderEstShipDate: delivery?.promisedShipDate ?? undefined,
    hasReturnRequest:  false,
    cancellationReason: row.cancellationReason ?? null,
    cancellationNotes:  row.cancellationNotes ?? null,
    isCustomerVisible: row.isCustomerVisible === true,
    buyerCancelDeadline: typeof row.buyerCancelDeadline === 'string' ? row.buyerCancelDeadline : null,
    delivery,
    createdAt:         row.createdAt ?? new Date().toISOString(),
    gift: row.isGift ? { to: row.gift?.to ?? null, from: row.gift?.from ?? null, message: row.gift?.message ?? null } : null,
  };
}

// ─── Exported sub-components ──────────────────────────────────────────────────

/** Whether BuyerCancellationDetailsCard renders for this order. */
export function showsCancellationDetails(
  order: Pick<BuyerOrderView, 'status' | 'isCustomerVisible' | 'cancellationReason'>,
): boolean {
  return order.status === 'cancelled' && !!order.isCustomerVisible && !!order.cancellationReason;
}

export function BuyerCancellationDetailsCard({ order }: {
  order: Pick<BuyerOrderView, 'status' | 'isCustomerVisible' | 'cancellationReason' | 'cancellationNotes'>;
}) {
  const { theme } = useAppTheme();
  if (!showsCancellationDetails(order)) return null;
  return (
    <View style={{ paddingHorizontal: SP.md, marginBottom: SP.md }}>
      <GradientCard colors={[`${theme.error}24`, `${theme.error}0D`]} style={{ borderColor: `${theme.error}59` }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: SP.sm, marginBottom: SP.xs }}>
          <Icon name="x-circle" size={ICON.sm} color={theme.error} />
          <Text style={{ fontSize: FS.sm, fontFamily: FONT.bold, color: theme.error }}>Order cancelled</Text>
        </View>
        <Text style={{ fontSize: FS.sm, fontFamily: FONT.semibold, color: theme.text, marginBottom: 2 }}>
          {cancellationReasonLabel(order.cancellationReason)}
        </Text>
        {!!order.cancellationNotes && (
          <Text style={{ fontSize: FS.sm, fontFamily: FONT.regular, color: theme.muted, marginTop: SP.xs, lineHeight: 18 }}>
            {order.cancellationNotes}
          </Text>
        )}
      </GradientCard>
    </View>
  );
}

export function BuyerTrackingAlertCard({ trackingStatus }: { trackingStatus?: TrackingStatus }) {
  const { theme } = useAppTheme();
  const isOutForDelivery  = trackingStatus === 'out_for_delivery';
  const isDeliveryProblem = trackingStatus === 'exception' || trackingStatus === 'returned_to_sender';
  if (!isOutForDelivery && !isDeliveryProblem) return null;
  const title   = isOutForDelivery ? 'Arriving today' : trackingStatus === 'returned_to_sender' ? 'Package returning to sender' : 'Delivery problem';
  const message = isOutForDelivery
    ? 'Your package is out for delivery. Keep an eye out for it today.'
    : trackingStatus === 'returned_to_sender'
      ? 'The carrier is returning this package to the sender. Contact the seller for help.'
      : 'The carrier reported a problem with this delivery. Check the tracking details or contact the seller.';
  const color = isOutForDelivery ? theme.warning : theme.error;
  return (
    <View style={{ paddingHorizontal: SP.md, marginBottom: SP.md }}>
      <GradientCard colors={[`${color}24`, `${color}0D`]} style={{ borderColor: `${color}66` }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: SP.sm, marginBottom: SP.xs }}>
          <Icon name={isOutForDelivery ? 'truck' : 'alert-triangle'} size={ICON.sm} color={color} />
          <Text style={{ fontSize: FS.sm, fontFamily: FONT.bold, color }}>{title}</Text>
        </View>
        <Text style={{ fontSize: FS.sm, fontFamily: FONT.regular, color: theme.text, lineHeight: 18 }}>{message}</Text>
      </GradientCard>
    </View>
  );
}

/** A synthetic preview order (seeded, placed this session, or a My orders
 *  preview card), resolved locally — never through the live API. */
function previewOrderView(id: string): BuyerOrderView | null {
  const row = getPreviewBuyerOrder(id);
  return row ? adaptOrderDetail(row as OrderDetailRow) : getPreviewBuyerOrderView(id);
}

// ─── Main Screen ──────────────────────────────────────────────────────────────

export default function BuyerOrderDetailScreen() {
  const { theme } = useAppTheme();
  const PURPLE = theme.accent;
  const PURPLE_LIGHT = theme.accentLight;
  const PURPLE_DIM = theme.accentDim;
  const CYAN = theme.secondary;
  const styles = React.useMemo(() => makeStyles(theme), [theme]);
  const { id, review: reviewParam, focus: focusParam, receiptCheck } = useLocalSearchParams<{ id: string; review?: string; focus?: string; receiptCheck?: string }>();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const api = useApi();
  const { reorder, busyOrderId: reorderBusyId, element: reorderElement } = useReorderFlow();
  const { userId } = useAuth();
  const queryClient = useQueryClient();
  // Synthetic preview orders render read-only from local preview data: no
  // live API request, and every order action is hidden.
  const previewOnly = !!id && (isPreviewOrderId(id) || isPreviewCommerceId(id));

  // The real order, or — only when that request fails in the dev-web
  // preview (no account) — the seeded order a preview Activity row points
  // at (lib/previewOrders.ts), instead of "Could not load order details".
  const loadBuyerOrder = useCallback((orderId: string) => (
    api.buyer.orders.get(orderId).catch((err: unknown) => {
      const preview = getPreviewBuyerOrder(orderId);
      if (preview) return preview;
      throw err;
    })
  ), [api]);

  // Cache-first: the row warmed by the order list's press-in prefetch (or a
  // recent visit) paints on the first frame; the focus fetch below refreshes it.
  const cachedRow = id ? queryClient.getQueryData<unknown>(queryKeys.buyerOrder(id)) : undefined;
  const [storedOrder, setOrder] = useState<BuyerOrderView | null>(() => (cachedRow ? adaptOrderDetail(cachedRow as any) : null));
  const [orderOwnerId, setOrderOwnerId] = useState<string | null | undefined>(userId);
  const [loading, setLoading] = useState(() => !cachedRow);
  const [fetchError, setFetchError] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [isFetching, setIsFetching] = useState(false);
  const [reviewSubmitted, setReviewSubmitted] = useState(false);
  const [showReviewSheet, setShowReviewSheet] = useState(false);
  const [submittingReview, setSubmittingReview] = useState(false);
  const [showCancelModal, setShowCancelModal] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [trackingCopied, setTrackingCopied] = useState(false);
  const [showReceiptSheet, setShowReceiptSheet] = useState(false);
  const [confirmingReceipt, setConfirmingReceipt] = useState(false);
  const [returnRequest, setReturnRequest] = useState<BuyerReturnSummary | null>(null);

  // "Track order" / "Track shipment" entry points open this screen with
  // `focus=tracking`: once the order is loaded and the tracking section has
  // laid out, scroll straight to it (once). No tracking section yet (not
  // shipped) → the screen just opens at the top as usual. onLayout +
  // scrollTo work the same on native and web.
  const scrollRef = useRef<ScrollView | null>(null);
  const [contentY, setContentY] = useState<number | null>(null);
  const [trackingSectionY, setTrackingSectionY] = useState<number | null>(null);
  const focusedTrackingRef = useRef(false);
  const wantsTrackingFocus = (Array.isArray(focusParam) ? focusParam[0] : focusParam) === 'tracking';
  useEffect(() => {
    if (!wantsTrackingFocus || focusedTrackingRef.current) return;
    if (contentY == null || trackingSectionY == null) return;
    focusedTrackingRef.current = true;
    scrollRef.current?.scrollTo({ y: Math.max(0, contentY + trackingSectionY - SP.sm), animated: true });
  }, [wantsTrackingFocus, contentY, trackingSectionY]);
  const onTrackingSectionLayout = useCallback((e: LayoutChangeEvent) => {
    setTrackingSectionY(e.nativeEvent.layout.y);
  }, []);

  // Keep this order's tracking Live Activity in step with what's on screen
  // (iOS builds; a no-op elsewhere).
  useEffect(() => {
    if (storedOrder && orderOwnerId === userId) syncOrderActivities([storedOrder]);
  }, [storedOrder, orderOwnerId, userId]);

  const consecutiveFailuresRef = useRef(0);
  const hasOrderRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const accountGenerationRef = useRef(0);
  const fetchOrderRef = useRef<(() => void) | null>(null);
  // Realtime: shipped / delivered / refunded and every other status change
  // lands the moment it happens (api-server lib/orderChangeListener.ts). The
  // 15s poll below only runs while the socket is down.
  const realtimeConnected = useRealtimeConnected();
  useRealtimeEvents((event) => {
    if (event.type === 'order.updated' && event.orderId === id) fetchOrderRef.current?.();
  }, !!id);

  const lastAccountRef = useRef(userId);
  useEffect(() => {
    // Only an actual account change resets — not the first mount, which
    // would throw away the cached order painted above.
    if (lastAccountRef.current === userId) return;
    lastAccountRef.current = userId;
    accountGenerationRef.current += 1;
    consecutiveFailuresRef.current = 0;
    setOrder(null);
    setOrderOwnerId(userId);
    setReturnRequest(null);
    setFetchError(false);
    setRefreshing(false);
    setIsFetching(false);
    setLoading(true);
    setShowReviewSheet(false);
    setShowCancelModal(false);
  }, [userId]);

  useFocusEffect(useCallback(() => {
    // No id (a bad deep link): show "not found" instead of spinning forever.
    if (!id) { setLoading(false); return; }
    if (previewOnly) {
      const view = previewOrderView(id);
      setOrder(view);
      setOrderOwnerId(userId);
      setFetchError(!view);
      setLoading(false);
      return;
    }
    let cancelled = false;
    const accountGeneration = accountGenerationRef.current;
    consecutiveFailuresRef.current = 0;
    setIsFetching(true);

    let firstFetch = true;
    function fetchOrder() {
      // The first fetch of a focus may reuse a press-in prefetch from the last
      // few seconds (or join one still in flight); anything older, and every
      // later poll, is a real refresh — orders change (cancel, ship, receipt).
      // Either way the result lands in the query cache so the next visit
      // paints instantly.
      const staleTime = firstFetch ? PRESS_IN_REUSE_MS : 0;
      firstFetch = false;
      queryClient.fetchQuery({
        queryKey: queryKeys.buyerOrder(id!),
        queryFn: () => loadBuyerOrder(id!),
        staleTime,
      }).then(row => {
        if (!cancelled && accountGenerationRef.current === accountGeneration) {
          setOrder(adaptOrderDetail(row));
          setOrderOwnerId(userId);
          setFetchError(false);
          setLoading(false);
          setIsFetching(false);
          consecutiveFailuresRef.current = 0;
        }
      }).catch((err: unknown) => {
        if (!cancelled && accountGenerationRef.current === accountGeneration) {
          // Bad connection with the order already on screen: keep showing it
          // (it refreshes on the next poll) instead of swapping in the error
          // state. A real answer (e.g. 404) still clears it.
          if (!hasOrderRef.current || classifyNetworkError(err) === null) {
            setOrder(null);
            setFetchError(true);
          }
          setOrderOwnerId(userId);
          setLoading(false);
          setIsFetching(false);
          consecutiveFailuresRef.current += 1;
          if (consecutiveFailuresRef.current >= 3 && timerRef.current !== null) {
            clearInterval(timerRef.current);
            timerRef.current = null;
          }
        }
      });
      api.returns.listBuyer()
        .then(rows => {
          if (!cancelled && accountGenerationRef.current === accountGeneration) {
            setReturnRequest(rows.find((req: BuyerReturnSummary) => req.orderId === id) ?? null);
          }
        })
        .catch(() => {});
    }

    fetchOrderRef.current = fetchOrder;
    fetchOrder();
    if (!realtimeConnected) timerRef.current = setInterval(fetchOrder, 15_000);
    return () => {
      cancelled = true;
      fetchOrderRef.current = null;
      setIsFetching(false);
      if (timerRef.current !== null) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [api, id, previewOnly, loadBuyerOrder, userId, realtimeConnected]));

  function handlePullRefresh() {
    if (!id || refreshing) return;
    if (previewOnly) {
      const view = previewOrderView(id);
      setOrder(view);
      setFetchError(!view);
      return;
    }
    const accountGeneration = accountGenerationRef.current;
    setRefreshing(true);
    setIsFetching(true);
    loadBuyerOrder(id).then(row => {
      if (accountGenerationRef.current !== accountGeneration) return;
      setOrder(adaptOrderDetail(row));
      setOrderOwnerId(userId);
      setFetchError(false);
      setRefreshing(false);
      setIsFetching(false);
    }).catch(() => {
      if (accountGenerationRef.current !== accountGeneration) return;
      setOrder(null);
      setOrderOwnerId(userId);
      setRefreshing(false);
      setIsFetching(false);
      setFetchError(true);
    });
    api.returns.listBuyer().then(rows => {
      if (accountGenerationRef.current === accountGeneration) {
        setReturnRequest(rows.find((req: BuyerReturnSummary) => req.orderId === id) ?? null);
      }
    }).catch(() => {});
  }

  const order = visibleOrderForBuyer(storedOrder, orderOwnerId, userId);
  hasOrderRef.current = !!order;
  const visibleLoading = loading || orderOwnerId !== userId;
  const receiptOpened = useRef(false);
  useEffect(() => {
    if (!order || !receiptCheck || receiptOpened.current) return;
    receiptOpened.current = true;
    if (receiptCheck === 'missing') {
      router.push((`/buyer-refund-request?orderId=${encodeURIComponent(order.id)}&reason=not_received`) as never);
    } else {
      setShowReceiptSheet(true);
    }
  }, [order, receiptCheck, router]);

  // Review-request push/email opens ?review=1: open the review sheet once.
  const autoReviewOpenedRef = useRef(false);
  useEffect(() => {
    if (reviewParam !== '1' || autoReviewOpenedRef.current || !order) return;
    if (order.status !== 'delivered' || !isRealOrderId(order.id)) return;
    autoReviewOpenedRef.current = true;
    setShowReviewSheet(true);
  }, [reviewParam, order]);

  function handleCopyTracking() {
    if (!order?.trackingNumber) return;
    Clipboard.setStringAsync(order.trackingNumber);
    setTrackingCopied(true);
    setTimeout(() => setTrackingCopied(false), 2000);
  }

  function handleTrackOnCarrier() {
    if (!order?.trackingNumber) return;
    // Prefer the server's carrier link; fall back to the generic builder.
    const url = safeTrackingUrl(order.delivery?.trackingUrl) ?? carrierTrackingUrl(order.trackingCarrier, order.trackingNumber);
    Linking.openURL(url).catch(() => {
      Alert.alert("Couldn't open tracking", 'Try again in a moment.');
    });
  }

  async function handleConfirmReceipt() {
    if (!order || confirmingReceipt) return;
    setConfirmingReceipt(true);
    try {
      const res = await api.buyer.orders.confirmReceipt(order.id);
      const delivery = mapDelivery(res?.delivery);
      haptics.success();
      setShowReceiptSheet(false);
      if (delivery) setOrder(prev => (prev ? { ...prev, status: 'delivered', fulfillmentStatus: 'fulfilled', delivery } : prev));
      // Re-read so the status, steps and review prompt all come from the server.
      loadBuyerOrder(order.id).then(row => setOrder(adaptOrderDetail(row))).catch(() => {});
    } catch (err: unknown) {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      setShowReceiptSheet(false);
      const code = (err as { code?: unknown } | null | undefined)?.code;
      Alert.alert(
        "Couldn't confirm delivery",
        code === 'NOT_SHIPPED' ? "This order hasn't shipped yet, so there is nothing to confirm."
          : code === 'ALREADY_REFUNDED' ? 'This order was already refunded, so it cannot be marked as received.'
          : 'Check your connection and try again.',
      );
    } finally {
      setConfirmingReceipt(false);
    }
  }

  function handleContactSeller() {
    if (!order) return;
    const initials = order.sellerName.split(/\s+/).map(w => w[0] ?? '').slice(0, 2).join('').toUpperCase();
    router.push((
      '/buyer-conversation?participantId=' + encodeURIComponent(order.sellerId) +
      '&participantName=' + encodeURIComponent(order.sellerName) +
      '&participantHandle=' + encodeURIComponent(order.sellerHandle) +
      '&participantInitials=' + encodeURIComponent(initials) +
      '&participantColor=' + encodeURIComponent(PURPLE) +
      '&participantAccountType=seller' +
      '&type=buyer_to_seller_order' +
      '&contextOrderId=' + encodeURIComponent(order.id) +
      '&contextOrderNumber=' + encodeURIComponent(order.orderNumber) +
      '&contextOrderStatus=' + encodeURIComponent(order.status) +
      '&contextSellerName=' + encodeURIComponent(order.sellerName)
    ) as never);
  }

  function handleViewSeller() {
    if (!order?.sellerId) return;
    router.push(profileHref({ userId: order.sellerId, accountType: 'seller' }) as never);
  }

  function handleViewProduct(productId: string | null | undefined) {
    if (!productId) return;
    router.push(productDetailHref(productId) as never);
  }

  function handleReportSeller() {
    if (!order) return;
    router.push(('/buyer-report?targetType=seller&targetId=' + encodeURIComponent(order.sellerId) + '&targetLabel=' + encodeURIComponent(order.sellerName)) as never);
  }

  async function handleSubmitReview(rating: number, body: string, extras: ReviewExtras) {
    if (!order) return;
    // Gate: only allow reviews on real API orders to prevent demo/local data contamination
    if (!isRealOrderId(order.id)) {
      Alert.alert('Reviews unavailable', 'Reviews can only be submitted for completed purchases.');
      return;
    }
    if (submittingReview) return;
    setSubmittingReview(true);
    try {
      // Photos upload first; the review carries only the returned private paths.
      const photos: string[] = [];
      for (const uri of extras.photoUris) {
        const { objectPath } = await api.reviews.uploadPhoto({ uri });
        photos.push(objectPath);
      }
      await api.reviews.create({
        orderId:  order.id,
        sellerId: order.sellerId,
        rating,
        body: body.trim() || undefined,
        ...(photos.length ? { photos } : {}),
        ...(extras.fitNote ? { fitNote: extras.fitNote } : {}),
        ...(extras.shipSpeedRating > 0 ? { shipSpeedRating: extras.shipSpeedRating } : {}),
        ...(extras.accuracyRating > 0 ? { accuracyRating: extras.accuracyRating } : {}),
      });
      setReviewSubmitted(true);
      setShowReviewSheet(false);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } catch {
      Alert.alert('Error', "Couldn't post your review. Try again.");
    } finally {
      setSubmittingReview(false);
    }
  }

  // Item 108: the button only exists when it can do something. A delivered
  // order opens the request form; an order with a return opens its status.
  // (It used to show for every order and, on web, do nothing: Alert.alert
  // is a no-op there.)
  function handleRequestReturn() {
    if (!order) return;
    if (returnRequest?.id && (returnRequest.status === 'pending' || returnRequest.status === 'approved')) {
      router.push(('/return-detail?returnId=' + encodeURIComponent(returnRequest.id)) as never);
      return;
    }
    if (order.returnWindow?.eligible ?? order.status === 'delivered') {
      router.push(('/return-request?orderId=' + encodeURIComponent(order.id)) as never);
    }
  }

  function handleReportProblem() {
    if (!order) return;
    router.push(('/buyer-problem-report?orderId=' + order.id) as never);
  }

  // A quick double tap on "Yes, cancel" lands before the modal closes; the
  // second request would fail and show an error over the success alert.
  const cancelInFlightRef = useRef(false);
  async function handleCancelOrder() {
    if (!order || cancelInFlightRef.current) return;
    cancelInFlightRef.current = true;
    setCancelling(true);
    setShowCancelModal(false);
    try {
      const result = await api.buyer.orders.cancel(order.id);
      if (result.cancelled) {
        haptics.success();
        const msg = result.refunded
          ? `Your order has been cancelled and a full refund has been issued. ${refundExpectedLabel(new Date())} on your statement.`
          : 'Your order has been cancelled.';
        Alert.alert('Order cancelled', msg, [{ text: 'OK', onPress: () => goBackOr(router, '/(buyer)/orders') }]);
      }
    } catch {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      Alert.alert("Couldn't cancel this order", "This order can't be cancelled now. Message the seller for help.");
    } finally {
      cancelInFlightRef.current = false;
      setCancelling(false);
    }
  }

  // Extends the old "Buy Again" alert (which only pointed at Discover): one
  // tap now re-checks price/stock and adds every available line to the cart.
  function handleBuyAgain() {
    if (!order) return;
    void reorder(order.id);
  }

  // ── Render states ────────────────────────────────────────────────────────────

  // Opened without an order id (deep link / typed route): nothing to fetch,
  // so say so instead of spinning forever.
  if (isMissingParam(id)) {
    return (
      <UnavailableScreen
        title="Order details"
        heading="Order not found"
        message="This order link is missing or no longer valid."
        icon="package"
        fallback="/(buyer)/orders"
      />
    );
  }

  if (visibleLoading) {
    return (
      <View style={{ flex: 1, backgroundColor: 'transparent' }}>
        <ScreenHeader title="Order details" onBack={() => goBackOr(router, '/(buyer)/orders')} />
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
          <ActivityIndicator color={theme.accent} size="large" />
        </View>
      </View>
    );
  }

  if (fetchError && !order) {
    return (
      <BrandthreadScreen noSafeTop>
        <ScreenHeader title="Order details" onBack={() => goBackOr(router, '/(buyer)/orders')} />
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: SP.lg }}>
          <Icon name="wifi-off" size={40} color={theme.muted} />
          <Text style={{ color: theme.muted, fontFamily: FONT.medium, fontSize: FS.base, marginTop: SP.md, textAlign: 'center' }}>
            Could not load order details
          </Text>
          <Button label="Retry" variant="secondary" size="small" style={{ marginTop: SP.md }} onPress={handlePullRefresh} />
        </View>
      </BrandthreadScreen>
    );
  }

  if (!order) {
    return (
      <BrandthreadScreen noSafeTop>
        <ScreenHeader title="Order details" onBack={() => goBackOr(router, '/(buyer)/orders')} />
        <View style={{ flex: 1 }} />
      </BrandthreadScreen>
    );
  }

  const isTerminal = TERMINAL_STATUSES.includes(order.status);
  const cancellationCardShown = !order.delivery?.autoRefund && showsCancellationDetails(order);
  const shipment: ShipmentInfo = {
    status: order.status,
    trackingStatus: order.trackingStatus,
    trackingCarrier: order.trackingCarrier,
    estimatedDelivery: order.estimatedDelivery,
    paidAt: order.paidAt,
    sellerName: order.sellerName,
    destinationCity: order.shippingAddress.city,
    destinationState: order.shippingAddress.state,
  };
  // Rating eligibility: delivered, real API order, not yet reviewed
  const canLeaveReview = order.status === 'delivered' && !reviewSubmitted && isRealOrderId(order.id);

  return (
    <BrandthreadScreen noSafeTop>
      {/* Header */}
      <ScreenHeader
        title={`Order ${order.orderNumber}`}
        divider={false}
        onBack={() => goBackOr(router, '/(buyer)/orders')}
      />

      <ScrollView
        ref={scrollRef}
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingTop: SP.md, paddingBottom: Math.max(insets.bottom, SP.md) + COMP.buttonH + SP.xl }}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={handlePullRefresh} tintColor={theme.accent} colors={[theme.accent]} />
        }
      >
      {isFetching && (
        <View testID="buyer-order-refresh-progress" style={{ flexDirection: 'row', alignItems: 'center', gap: SP.sm, paddingHorizontal: SP.md, marginBottom: SP.sm }}>
          <ActivityIndicator size="small" color={theme.muted} />
          <Text style={{ color: theme.muted, fontSize: 12 }}>Updating order status…</Text>
        </View>
      )}
      {/* Centers content in a max-width column on iPad/landscape; each section
          below keeps its own SP.md gutter so phones render unchanged. */}
      <View testID="buyer-order-detail-content" onLayout={(e: LayoutChangeEvent) => setContentY(e.nativeEvent.layout.y)}>
      <ResponsiveContainer style={{ paddingHorizontal: 0 }}>
        {/* ── 1. Status + Progress ─────────────────────────────────────────── */}
        <View style={{ paddingHorizontal: SP.md, marginBottom: SP.md }}>
          <GradientCard colors={GRAD_CARD_GLOW} glow>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap' }}>
              <StatusBadge
                label={order.delivery?.autoRefund ? (order.delivery.autoRefund.partial ? 'PARTIALLY REFUNDED' : 'REFUNDED') : statusBadgeLabel(order.status)}
                variant={order.delivery?.autoRefund ? 'neutral' : statusBadgeVariant(order.status)}
              />
              <Text style={styles.fulfillmentStatus}>
                {order.delivery?.autoRefund ? 'Not delivered in time' : fulfillmentStatusLabel(order.fulfillmentStatus)}
              </Text>
            </View>
            {!order.delivery && order.isPreOrder && order.preOrderEstShipDate && (
              <View style={styles.preOrderInfoRow}>
                <Icon name="clock" size={ICON.xs} color={CYAN} />
                <Text style={[styles.preOrderInfoText, { color: CYAN }]}>
                  Pre-order — Est. ship {fmtDate(order.preOrderEstShipDate)}
                </Text>
              </View>
            )}
            {!order.delivery && order.trackingNumber && (
              <View style={styles.trackingInfoRow}>
                <Icon name="truck" size={ICON.xs} color={theme.muted} />
                <Text style={[styles.trackingInfoText, { color: theme.text }]}>
                  {order.trackingCarrier ? `Shipped via ${order.trackingCarrier}` : 'Shipped'}
                </Text>
                <View style={[styles.trackingChip, { backgroundColor: theme.cardElevated, borderWidth: 1, borderColor: theme.border }]}>
                  <Text style={[styles.trackingChipText, { color: theme.muted }]} numberOfLines={1}>{order.trackingNumber}</Text>
                </View>
              </View>
            )}
          </GradientCard>
        </View>

        {/* Live, timestamped progress tracker — the visual centerpiece of this
            screen: Order placed → Processing → Shipped (carrier + tracking,
            tap to track) → Out for delivery → Delivered, current step
            highlighted and animated, future steps dimmed. Cancel/return/
            refund states are handled by the cards below (BuyerCancellation-
            DetailsCard / return request card / BuyerTrackingAlertCard) — this
            tracker itself collapses to a single exception pill for those. */}
        {order.delivery ? (
          <View
            style={{ marginBottom: SP.xs }}
            // The delivery tracker (carrier, tracking number, scans) is this
            // order's tracking section; a full auto-refund has none.
            {...(!order.delivery.autoRefund || order.delivery.autoRefund.partial
              ? { testID: 'order-tracking-section', onLayout: onTrackingSectionLayout }
              : null)}
          >
            <Text style={[sc.title, { color: theme.muted, paddingHorizontal: SP.md }]}>
              {order.delivery.autoRefund ? 'Refund' : 'Delivery'}
            </Text>
            {order.delivery.autoRefund ? <AutoRefundCard autoRefund={order.delivery.autoRefund} /> : null}
            {!order.delivery.autoRefund || order.delivery.autoRefund.partial ? (
              <DeliveryTrackerCard
                delivery={previewOnly ? { ...order.delivery, canConfirmReceipt: false } : order.delivery}
                status={order.status}
                storeName={order.sellerName}
                onCopyTracking={handleCopyTracking}
                trackingCopied={trackingCopied}
                onOpenTracking={handleTrackOnCarrier}
                onConfirmReceipt={() => { setShowReceiptSheet(true); }}
              />
            ) : null}
          </View>
        ) : cancellationCardShown ? null : (
        // A cancelled order's progress card is only the "Order cancelled"
        // exception pill; when the cancellation card below renders, it
        // already says that (with the reason), so the pill is dropped.
        <View style={{ marginBottom: SP.md }}>
          <Text style={[sc.title, { color: theme.muted, paddingHorizontal: SP.md }]}>Order progress</Text>
          <BrandthreadCard style={{ marginHorizontal: SP.md }} glow={!isTerminal}>
            {/* Item 107: "where is it" headline + static route map (Shop
                app tracking pattern) over the timeline. */}
            <ShipmentHeadline info={shipment} />
            {!isTerminal && hasShipped(shipment) ? <ShipmentMapPlaceholder info={shipment} /> : null}
            <OrderProgressTimeline
              status={order.status}
              createdAt={order.createdAt}
              paidAt={order.paidAt}
              shippedAt={order.shippedAt}
              estimatedDelivery={order.estimatedDelivery}
              trackingStatus={order.trackingStatus}
              trackingCarrier={order.trackingCarrier}
              trackingNumber={order.trackingNumber}
              // No onTrackPress: the Tracking section's "Track on carrier"
              // button is the one tracking control on this screen.
            />
          </BrandthreadCard>
        </View>
        )}

        {/* Return request: tap for its full status (/return-detail). */}
        {returnRequest && (
          <TouchableOpacity
            style={{ paddingHorizontal: SP.md, marginBottom: SP.md }}
            onPress={handleRequestReturn}
            activeOpacity={0.8}
            accessibilityRole="button"
            accessibilityLabel={`Return ${returnStatusLabel(returnRequest.status as ReturnStatusKey)}. View return status`}
            testID="order-return-card"
          >
            <GradientCard colors={GRAD_CARD_GLOW}>
              <View style={styles.returnHeader}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.returnEyebrow}>RETURN</Text>
                  <Text style={styles.returnTitle}>{returnStatusLabel(returnRequest.status as ReturnStatusKey)}</Text>
                </View>
                <StatusBadge label={returnStatusLabel(returnRequest.status as ReturnStatusKey).toUpperCase()} variant="neutral" />
                <Icon name="chevron-right" size={ICON.sm} color={theme.muted} />
              </View>
              <Text style={styles.returnDetail}>Reason: {returnReasonLabel(String(returnRequest.reason ?? 'other'))}</Text>
              {returnRequest.refundAmountCents != null && (
                <Text style={styles.returnDetail}>Refunded: {formatCents(returnRequest.refundAmountCents)}</Text>
              )}
              {returnRequest.status === 'refunded' && refundExpectedLabel(returnRequest.updatedAt) ? (
                <Text style={styles.returnDetail}>{refundExpectedLabel(returnRequest.updatedAt)} on your statement</Text>
              ) : null}
              {returnRequest.sellerResponse ? (
                <View style={styles.sellerResponse}>
                  <Text style={[styles.sellerResponseLabel, { color: theme.muted }]}>Seller response</Text>
                  <Text style={styles.sellerResponseText}>{returnRequest.sellerResponse}</Text>
                </View>
              ) : returnRequest.status === 'pending' ? (
                <Text style={styles.returnPendingText}>Waiting for the seller to respond.</Text>
              ) : null}
              <Text style={styles.returnUpdated}>Updated {fmtDate(returnRequest.updatedAt)}</Text>
            </GradientCard>
          </TouchableOpacity>
        )}

        {!order.delivery?.autoRefund && <BuyerCancellationDetailsCard order={order} />}
        <BuyerTrackingAlertCard trackingStatus={order.trackingStatus} />

        {/* ── 2. Items (with thumbnails) ───────────────────────────────────── */}
        <SectionCard title={`Items (${order.lineItems.length})`}>
          {order.lineItems.map((item, idx) => (
            <TouchableOpacity
              key={idx}
              disabled={!item.productId}
              onPress={() => handleViewProduct(item.productId)}
              activeOpacity={0.75}
              accessibilityRole={item.productId ? 'button' : undefined}
              accessibilityLabel={item.productId ? `View ${item.productName}` : undefined}
              testID={item.productId ? `order-item-product-${item.productId}` : undefined}
              style={[
                styles.lineItemRow,
                idx < order.lineItems.length - 1 && { borderBottomWidth: 1, borderBottomColor: theme.border, paddingBottom: SP.sm, marginBottom: SP.sm },
              ]}
            >
              {/* Thumbnail */}
              {item.imageUri ? (
                <Image
                  cachePolicy="memory-disk"
                  source={{ uri: item.imageUri }}
                  style={styles.itemThumb}
                  contentFit="cover"
                  accessibilityLabel={`Product image for ${item.productName}`}
                />
              ) : (
                <View style={[styles.itemThumb, styles.itemThumbFallback]}>
                  <Icon name="image" size={18} color={theme.subtle} />
                </View>
              )}
              {/* Info */}
              <View style={{ flex: 1 }}>
                <Text style={styles.lineItemName}>{item.productName}</Text>
                {!!item.variant && <Text style={styles.lineItemVariant}>{item.variant}</Text>}
              </View>
              <View style={{ alignItems: 'flex-end' }}>
                <Text style={styles.lineItemPrice}>{formatCents(item.unitPriceCents * item.quantity)}</Text>
                {item.quantity > 1 && <Text style={styles.lineItemVariant}>×{item.quantity}</Text>}
              </View>
              {item.productId ? <Icon name="chevron-right" size={ICON.sm} color={theme.muted} /> : null}
            </TouchableOpacity>
          ))}
          {previewOnly ? null : <MysteryReveal orderId={id} />}
          <TouchableOpacity
            onPress={handleViewSeller}
            activeOpacity={0.75}
            accessibilityRole="button"
            accessibilityLabel={`View ${order.sellerName}'s profile`}
            testID="order-seller-profile"
            style={styles.sellerLinkRow}
          >
            <Icon name="shopping-bag" size={ICON.sm} color={theme.muted} />
            <Text style={styles.sellerLinkText} numberOfLines={1}>Sold by {order.sellerName}</Text>
            <Icon name="chevron-right" size={ICON.sm} color={theme.muted} />
          </TouchableOpacity>
        </SectionCard>

        {/* ── 3. Shipping address ──────────────────────────────────────────── */}
        <SectionCard title="Shipping address">
          <Text style={styles.addressLine}>{order.shippingAddress.name}</Text>
          <Text style={styles.addressLine}>{order.shippingAddress.line1}</Text>
          {order.shippingAddress.line2 ? <Text style={styles.addressLine}>{order.shippingAddress.line2}</Text> : null}
          <Text style={styles.addressLine}>{order.shippingAddress.city}, {order.shippingAddress.state} {order.shippingAddress.zip}</Text>
          <Text style={styles.addressLine}>{order.shippingAddress.country}</Text>
        </SectionCard>

        {order.gift ? (
          <SectionCard title="Gift message">
            {order.gift.to ? <Row label="To" value={order.gift.to} /> : null}
            {order.gift.from ? <Row label="From" value={order.gift.from} /> : null}
            {order.gift.message ? <Text style={styles.addressLine} testID="buyer-order-gift-message">{order.gift.message}</Text> : null}
          </SectionCard>
        ) : null}

        {/* ── 4. Payment / totals receipt ──────────────────────────────────── */}
        <SectionCard title="Payment summary">
          <Row label="Subtotal" value={formatCents(order.payment.subtotalCents)} />
          <Row label="Shipping" value={formatCents(order.payment.shippingTotalCents)} />
          {/* Tax is hidden rather than shown as "$0.00" when it isn't known/charged —
              display-only guard; the underlying total is unchanged. */}
          {!!order.payment.taxTotalCents && (
            <Row label="Tax" value={formatCents(order.payment.taxTotalCents)} />
          )}
          {!!order.payment.dutiesCents && (
            <Row label="Duties & import taxes" value={formatCents(order.payment.dutiesCents)} />
          )}
          {!!order.payment.discountCents && (
            <Row label="Discount" value={`−${formatCents(order.payment.discountCents)}`} />
          )}
          {!!order.payment.threadCashCents && (
            <Row label="Thread Cash" value={`−${formatCents(order.payment.threadCashCents)}`} />
          )}
          <View style={styles.divider} />
          <View style={styles.totalRow}>
            <Text style={styles.totalLabel}>{order.payment.threadCashCents ? 'Charged to card' : 'Total'}</Text>
            <Text style={styles.totalAmount}>{formatCents(order.payment.totalCents)}</Text>
          </View>
          <Text style={styles.paymentNote}>Payment processed securely via Brandthread</Text>
          <SecondaryButton
            label="Download invoice"
            icon="file-text"
            onPress={() => { shareInvoice(invoiceFromBuyerOrder(order)).catch(() => Alert.alert('Could not create invoice', 'Please try again.')); }}
            style={{ marginTop: SP.md }}
          />
        </SectionCard>

        {/* ── Buyer protection (same note as product detail + checkout) ──── */}
        <View style={{ paddingHorizontal: SP.md, marginBottom: SP.md }}>
          <BuyerProtectionNote preorder={order.isPreOrder} />
        </View>

        {/* ── 5. Tracking ─────────────────────────────────────────────────── */}
        {!order.delivery && order.trackingNumber && (
          <View testID="order-tracking-section" onLayout={onTrackingSectionLayout}>
          <SectionCard title="Tracking">
            <Text style={styles.trackingNumberDisplay}>{order.trackingNumber}</Text>
            <View style={{ flexDirection: 'row', gap: SP.sm, marginTop: SP.sm, flexWrap: 'wrap' }}>
              {order.trackingCarrier && (
                <View style={styles.carrierChip}>
                  <Text style={styles.carrierChipText} numberOfLines={1}>{order.trackingCarrier}</Text>
                </View>
              )}
              {order.trackingStatus && (
                <StatusBadge label={trackingStatusLabel(order.trackingStatus)} variant={trackingStatusVariant(order.trackingStatus)} />
              )}
            </View>
            {order.estimatedDelivery && order.status !== 'delivered' && (
              <View style={styles.estDeliveryRow}>
                <Icon name="calendar" size={ICON.xs} color={theme.muted} />
                <Text style={styles.estDeliveryText}>Est. delivery {fmtDate(order.estimatedDelivery)}</Text>
              </View>
            )}
            <View style={{ flexDirection: 'row', gap: SP.sm, marginTop: SP.md }}>
              <SecondaryButton
                label={trackingCopied ? 'Copied' : 'Copy tracking'}
                icon={trackingCopied ? 'check' : 'copy'}
                onPress={handleCopyTracking}
                small style={{ flex: 1 }}
              />
              <SecondaryButton
                label="Track on carrier"
                icon="external-link"
                onPress={handleTrackOnCarrier}
                small style={{ flex: 1 }}
              />
            </View>
          </SectionCard>
          </View>
        )}

        {/* Pre-order info */}
        {!order.delivery && order.isPreOrder && (
          <View style={{ paddingHorizontal: SP.md, marginBottom: SP.md }}>
            <Text style={[sc.title, { color: theme.muted }]}>Pre-order status</Text>
            <GradientCard colors={[theme.secondaryDim, `${theme.secondary}0A`]} style={{ borderColor: `${theme.secondary}59` }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: SP.sm, marginBottom: SP.sm }}>
                <Icon name="clock" size={ICON.sm} color={CYAN} />
                <Text style={[styles.preOrderTitle, { color: CYAN }]}>Your pre-order is being produced.</Text>
              </View>
              {order.preOrderEstShipDate && (
                <Text style={styles.preOrderDetail}>Est. ship date: {fmtDate(order.preOrderEstShipDate)}</Text>
              )}
              <View style={{ marginTop: SP.sm }}>
                <StatusBadge label="IN PRODUCTION" variant="info" />
              </View>
            </GradientCard>
            {previewOnly ? null : <AddToWalletButton orderId={order.id} />}
          </View>
        )}

        {/* ── 6. Contextual secondary actions ─────────────────────────────── */}
        {!previewOnly && (
        <View style={{ paddingHorizontal: SP.md, gap: SP.sm, marginBottom: SP.md }}>
          {canBuyerCancel(order.status, order.createdAt, Date.now(), order.buyerCancelDeadline) && (
            <>
            <SecondaryButton
              label={cancelling ? 'Cancelling…' : 'Cancel order'}
              icon="x-circle"
              onPress={() => { haptics.warning(); setShowCancelModal(true); }}
              accent={theme.error}
              disabled={cancelling}
            />
            <CancelDeadlineNote deadline={order.buyerCancelDeadline} />
            </>
          )}
          {/* Once a return exists, its status card above is the one way in. */}
          {(!returnRequest || returnRequest.status === 'refunded' || returnRequest.status === 'denied') && (order.returnWindow?.eligible ?? order.status === 'delivered') ? (
            <SecondaryButton
              label="Request return"
              icon="refresh-ccw"
              onPress={() => { handleRequestReturn(); }}
            />
          ) : null}
          {!returnRequest && !order.delivery?.autoRefund && isRefundEligible(order.status) ? (
            <SecondaryButton
              label="Request a Refund"
              icon="rotate-ccw"
              onPress={() => {
                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                router.push(('/buyer-refund-request?orderId=' + encodeURIComponent(order.id)) as never);
              }}
            />
          ) : null}
          <SecondaryButton label="Report a problem" icon="alert-circle" onPress={handleReportProblem} accent={theme.error} />
          <SecondaryButton label="Report seller" icon="flag" onPress={handleReportSeller} accent={theme.error} />
          {order.status === 'delivered' && (
            <SecondaryButton label={reorderBusyId === order.id ? 'Adding…' : 'Reorder'} icon="repeat" onPress={handleBuyAgain} disabled={reorderBusyId === order.id} />
          )}
        </View>
        )}

      </ResponsiveContainer>
      </View>
      </ScrollView>

      {/* ── Bottom Action Bar ────────────────────────────────────────────── */}
      <View style={[styles.actionBar, { paddingBottom: Math.max(insets.bottom, SP.md) }]}>
        {/* Review CTA or submitted state */}
        {order.status === 'delivered' && reviewSubmitted && (
          <View style={styles.reviewDoneRow}>
            <Icon name="check-circle" size={ICON.sm} color={theme.success} />
            <Text style={styles.reviewDoneText}>Review submitted</Text>
          </View>
        )}
        {canLeaveReview && (
          <TouchableOpacity
            style={styles.reviewCTA}
            onPress={() => {
              setShowReviewSheet(true);
            }}
            activeOpacity={0.8}
            accessibilityRole="button"
            accessibilityLabel="Leave a review"
          >
            <Icon name="star" size={ICON.sm} color={theme.warning} />
            <View style={{ flex: 1 }}>
              <Text style={styles.reviewCTATitle}>Leave a review</Text>
              <Text style={styles.reviewCTASub}>Share your experience with {order.sellerName}</Text>
            </View>
            <Icon name="chevron-right" size={ICON.sm} color={theme.muted} />
          </TouchableOpacity>
        )}

        <SecondaryButton label="Help center" icon="help-circle" onPress={() => router.push('/help' as never)} small />
        {previewOnly ? (
          <Text style={styles.paymentNote} testID="order-preview-note">Preview order. Order actions are off.</Text>
        ) : (
          <PrimaryButton label="Contact seller" icon="message-circle" onPress={handleContactSeller} />
        )}
      </View>

      {/* ── Cancel Confirmation Modal ─────────────────────────────────────── */}
      <Modal visible={showCancelModal} transparent animationType="slide" onRequestClose={() => setShowCancelModal(false)}>
        <ModalSafeArea>
          <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.7)', justifyContent: 'flex-end' }}>
            <View style={{ backgroundColor: theme.card, borderTopLeftRadius: 16, borderTopRightRadius: 16, padding: SP.lg, paddingBottom: SP.xl + 20 }}>
              <View style={{ alignItems: 'center', marginBottom: SP.md }}>
                <View style={{ width: 52, height: 52, borderRadius: 26, backgroundColor: `${theme.error}24`, alignItems: 'center', justifyContent: 'center', marginBottom: SP.sm }}>
                  <Icon name="x-circle" size={24} color={theme.error} />
                </View>
                <Text style={{ fontSize: FS.lg, fontFamily: FONT.bold, color: theme.text }}>Cancel this order?</Text>
              </View>
              <Text style={{ fontSize: FS.sm, fontFamily: FONT.regular, color: theme.muted, textAlign: 'center', lineHeight: 18, marginBottom: SP.lg }}>
                Your payment will be fully refunded. {refundExpectedLabel(new Date())} on your statement.
              </Text>
              <View style={{ flexDirection: 'row', gap: SP.sm }}>
                <SecondaryButton label="Keep order" onPress={() => setShowCancelModal(false)} style={{ flex: 1 }} />
                <TouchableOpacity
                  style={{ flex: 1, height: COMP.buttonH, borderRadius: RADIUS.md, backgroundColor: `${theme.error}24`, borderWidth: 1, borderColor: `${theme.error}60`, alignItems: 'center', justifyContent: 'center' }}
                  onPress={handleCancelOrder}
                  activeOpacity={0.8}
                  accessibilityRole="button"
                  accessibilityLabel="Yes, cancel this order"
                >
                  <Text style={{ fontSize: FS.sm, fontFamily: FONT.bold, color: theme.error }}>Yes, cancel</Text>
                </TouchableOpacity>
              </View>
            </View>
          </View>
        </ModalSafeArea>
      </Modal>

      {/* ── "I received it" confirmation ─────────────────────────────────── */}
      <Modal visible={showReceiptSheet} transparent animationType="slide" onRequestClose={() => setShowReceiptSheet(false)}>
        <ModalSafeArea>
          <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.7)', justifyContent: 'flex-end' }}>
            <View style={{ backgroundColor: theme.card, borderTopLeftRadius: 16, borderTopRightRadius: 16, padding: SP.lg, paddingBottom: SP.xl + 20 }}>
              <View style={{ alignItems: 'center', marginBottom: SP.md }}>
                <View style={{ width: 52, height: 52, borderRadius: 26, backgroundColor: theme.cardElevated, borderWidth: 1, borderColor: theme.border, alignItems: 'center', justifyContent: 'center', marginBottom: SP.sm }}>
                  <Icon name="package" size={24} color={theme.text} />
                </View>
                <Text style={{ fontSize: FS.lg, fontFamily: FONT.bold, color: theme.text }}>Did it arrive?</Text>
              </View>
              <Text style={{ fontSize: FS.sm, fontFamily: FONT.regular, color: theme.muted, textAlign: 'center', lineHeight: 18, marginBottom: SP.lg }}>
                Confirming marks this order as delivered and ends eligibility for automatic late-delivery refunds for this order. Only confirm once it is in your hands.
              </Text>
              <View style={{ flexDirection: 'row', gap: SP.sm }}>
                <SecondaryButton label={receiptCheck ? 'No, report it missing' : 'Not yet'} onPress={() => {
                  setShowReceiptSheet(false);
                  if (receiptCheck && order) router.push((`/buyer-refund-request?orderId=${encodeURIComponent(order.id)}&reason=not_received`) as never);
                }} style={{ flex: 1 }} />
                <PrimaryButton
                  label={confirmingReceipt ? 'Confirming…' : 'Yes, I received it'}
                  onPress={handleConfirmReceipt}
                  disabled={confirmingReceipt}
                  style={{ flex: 1 }}
                />
              </View>
            </View>
          </View>
        </ModalSafeArea>
      </Modal>

      {/* ── Depop-style Review Sheet ──────────────────────────────────────── */}
      <ReviewSheet
        visible={showReviewSheet}
        sellerName={order.sellerName}
        onClose={() => setShowReviewSheet(false)}
        onSubmit={handleSubmitReview}
        submitting={submittingReview}
      />
      {reorderElement}
    </BrandthreadScreen>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────

const makeStyles = (theme: AppThemePreset) => {
  return StyleSheet.create({
    fulfillmentStatus: { fontSize: FS.sm, fontFamily: FONT.medium, color: theme.muted },
    preOrderInfoRow: { flexDirection: 'row', alignItems: 'center', gap: SP.xs, marginTop: SP.sm },
    preOrderInfoText: { fontSize: FS.sm, fontFamily: FONT.medium },
    trackingInfoRow: { flexDirection: 'row', alignItems: 'center', gap: SP.xs, marginTop: SP.sm, flexWrap: 'wrap' },
    trackingInfoText: { fontSize: FS.sm, fontFamily: FONT.medium },
    trackingChip: { borderRadius: RADIUS.pill, paddingHorizontal: 8, paddingVertical: 3, maxWidth: 180 },
    trackingChipText: { fontSize: FS.xs, fontFamily: FONT.medium },
    returnHeader: { flexDirection: 'row', alignItems: 'center', gap: SP.sm, marginBottom: SP.sm },
    returnEyebrow: { color: theme.muted, fontFamily: FONT.semibold, fontSize: FS.xs },
    returnTitle: { color: theme.text, fontFamily: FONT.bold, fontSize: FS.md, marginTop: 2 },
    returnDetail: { color: theme.muted, fontFamily: FONT.regular, fontSize: FS.sm, marginTop: 4 },
    sellerResponse: { backgroundColor: theme.card, borderWidth: 1, borderColor: theme.border, borderRadius: RADIUS.md, padding: SP.sm, marginTop: SP.sm },
    sellerResponseLabel: { fontFamily: FONT.semibold, fontSize: FS.xs, marginBottom: 4 },
    sellerResponseText: { color: theme.text, fontFamily: FONT.regular, fontSize: FS.sm, lineHeight: 18 },
    returnPendingText: { color: theme.muted, fontFamily: FONT.regular, fontSize: FS.sm, marginTop: SP.sm },
    returnUpdated: { color: theme.subtle, fontFamily: FONT.regular, fontSize: FS.xs, marginTop: SP.sm },

    // Item rows with thumbnail
    lineItemRow: { flexDirection: 'row', alignItems: 'center', gap: SP.sm },
    sellerLinkRow: {
      flexDirection: 'row', alignItems: 'center', gap: SP.sm, minHeight: 44,
      marginTop: SP.sm, borderTopWidth: 1, borderTopColor: theme.border, paddingTop: SP.sm,
    },
    sellerLinkText: { flex: 1, fontSize: FS.sm, fontFamily: FONT.semibold, color: theme.text },
    itemThumb: { width: 56, height: 70, borderRadius: RADIUS.sm, overflow: 'hidden', borderWidth: 1, borderColor: theme.border },
    itemThumbFallback: { alignItems: 'center', justifyContent: 'center', backgroundColor: theme.cardElevated },
    lineItemName: { fontSize: FS.sm, fontFamily: FONT.semibold, color: theme.text },
    lineItemVariant: { fontSize: FS.xs, fontFamily: FONT.regular, color: theme.muted, marginTop: 2 },
    lineItemPrice: { fontSize: FS.sm, fontFamily: FONT.bold, color: theme.text, fontVariant: ['tabular-nums'] },

    // Address
    addressLine: { fontSize: FS.sm, fontFamily: FONT.regular, color: theme.text, lineHeight: 18 },

    // Payment summary
    divider: { height: 1, backgroundColor: theme.border, marginVertical: SP.sm },
    totalRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
    totalLabel: { fontSize: FS.base, fontFamily: FONT.bold, color: theme.text },
    totalAmount: { fontSize: FS.base, fontFamily: FONT.bold, color: theme.text, fontVariant: ['tabular-nums'] },
    paymentNote: { fontSize: FS.xs, fontFamily: FONT.regular, color: theme.subtle, marginTop: SP.sm, textAlign: 'center' },

    // Tracking
    trackingNumberDisplay: { fontSize: FS.base, fontFamily: FONT.regular, color: theme.text },
    carrierChip: { backgroundColor: theme.cardElevated, borderWidth: 1, borderColor: theme.border, borderRadius: RADIUS.pill, paddingHorizontal: 10, paddingVertical: 4 },
    carrierChipText: { fontSize: FS.xs, fontFamily: FONT.bold, color: theme.text },
    estDeliveryRow: { flexDirection: 'row', alignItems: 'center', gap: SP.xs, marginTop: SP.sm },
    estDeliveryText: { fontSize: FS.sm, fontFamily: FONT.medium, color: theme.text },

    // Pre-order
    preOrderTitle: { fontSize: FS.base, fontFamily: FONT.semibold },
    preOrderDetail: { fontSize: FS.sm, fontFamily: FONT.regular, color: theme.muted },

    // Bottom action bar
    actionBar: { borderTopWidth: 1, borderTopColor: theme.border, backgroundColor: theme.background, paddingHorizontal: SP.md, paddingTop: SP.sm, gap: SP.sm },
    reviewCTA: {
      backgroundColor: theme.card, borderRadius: RADIUS.md, padding: SP.md,
      borderWidth: 1, borderColor: theme.border, flexDirection: 'row', alignItems: 'center', gap: SP.sm,
    },
    reviewCTATitle: { fontSize: FS.sm, fontFamily: FONT.semibold, color: theme.text },
    reviewCTASub: { fontSize: FS.xs, fontFamily: FONT.regular, color: theme.muted, marginTop: 2 },
    reviewDoneRow: {
      flexDirection: 'row', alignItems: 'center', gap: SP.sm,
      backgroundColor: `${theme.success}1F`, borderRadius: RADIUS.md, padding: SP.sm,
      borderWidth: 1, borderColor: `${theme.success}40`,
    },
    reviewDoneText: { fontSize: FS.sm, fontFamily: FONT.medium, color: theme.success },
  });
};

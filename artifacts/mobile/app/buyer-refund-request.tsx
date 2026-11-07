import { MEDIA } from '@/lib/theme';
/**
 * Brandthread Buyer Refund Request
 */
import React, { useState, useEffect } from 'react';
import { goBackOr } from '@/lib/navigation/goBackOr';
import {
  View, Text, ScrollView, TouchableOpacity, TextInput, StyleSheet,
  ActivityIndicator, Platform } from 'react-native';
import { CachedImage as Image } from '@/components/CachedImage';
import * as ImagePicker from 'expo-image-picker';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Icon } from '@/components/ui/Icon';
import { LinearGradient } from 'expo-linear-gradient';
import { haptics } from '@/lib/haptics';
import { useColors } from '@/hooks/useColors';
import { useAppTheme } from '@/contexts/AppThemeContext';
import { useApi } from '@/lib/api';
import {
  chooseRefundRoute, refundErrorMessage, submitRefundRequest, type EvidencePhoto,
} from '@/lib/refundRequestFlow';
import { getBuyerOrder } from '@/services/orderService';
import { BuyerOrderView } from '@/services/orderTypes';
import { formatCents } from '@/lib/money';
import { priorRefundedCents, remainingRefundableCents } from '@/lib/refundRemaining';
import { showAlert } from '@/lib/actionSheet';
import {
  CARD, CARD_ELEVATED, BORDER,
  FG, MUTED, SUBTLE,
  SUCCESS,
  RED, RED_DIM,
  FONT, FS, SP, RADIUS, COMP,
} from '@/lib/theme';
import { EmptyState, PrimaryButton } from '@/components/BrandthreadUI';
import { ScreenHeader } from '@/components/ScreenHeader';
import { UnavailableScreen, isMissingParam } from '@/components/ui/UnavailableScreen';

const REFUND_REASONS = [
  'Order not received',
  'Item damaged',
  'Item not as described',
  'Wrong item sent',
  'Seller cancelled order',
  'Pre-order not fulfilled',
  'Other',
];

export default function BuyerRefundRequestScreen() {
  const colors = useColors();
  const { theme } = useAppTheme();
  const PURPLE = colors.primary, PURPLE_LIGHT = theme.accentLight, PURPLE_DIM = colors.accent;
  const BORDER_ACTIVE = `${theme.accent}73`;
  const s = makeStyles(theme);
  const { orderId, reason: initialReason } = useLocalSearchParams<{ orderId: string; reason?: string }>();
  const router = useRouter();
  const insets = useSafeAreaInsets();

  const [order, setOrder] = useState<BuyerOrderView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [reason, setReason] = useState(initialReason === 'not_received' ? 'Order not received' : '');
  const [description, setDescription] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [createdReturnId, setCreatedReturnId] = useState<string | null>(null);
  const [evidencePhotos, setEvidencePhotos] = useState<EvidencePhoto[]>([]);
  const [cancelResult, setCancelResult] = useState<{ refunded: boolean } | null>(null);
  const api = useApi();
  // Not shipped yet: the buyer cancel endpoint refunds in full; /returns only
  // takes shipped or delivered orders (lib/refundRequestFlow.ts).
  const route = order ? chooseRefundRoute(order) : 'return';
  const awaitingDelivery = !!order && route === 'return' && order.status !== 'delivered';
  const selectedReason = awaitingDelivery ? 'Order not received' : reason;

  function patchPhoto(uri: string, patch: Partial<EvidencePhoto>) {
    setEvidencePhotos(prev => prev.map(p => (p.uri === uri ? { ...p, ...patch } : p)));
  }

  async function pickEvidence() {
    const slotsLeft = 5 - evidencePhotos.length;
    if (slotsLeft <= 0) return;
    try {
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) { showAlert('Allow photo access', 'Turn on photo access in Settings to add photos.'); return; }
    const result = await ImagePicker.launchImageLibraryAsync({
      // POST /api/returns/evidence takes JPEG, PNG or WebP photos only.
      mediaTypes: ImagePicker.MediaTypeOptions.Images,
      allowsMultipleSelection: true,
      selectionLimit: slotsLeft,
      quality: 0.9,
    });
    if (!result.canceled) {
      setEvidencePhotos(prev => [
        ...prev,
        ...result.assets
          .filter(a => !prev.some(p => p.uri === a.uri))
          .map((a): EvidencePhoto => ({ uri: a.uri, mimeType: a.mimeType ?? null })),
      ].slice(0, 5));
    }
    } catch {
      showAlert("Couldn't open your photos", "Couldn't open your photos. Try again.");
    }
  }

  useEffect(() => {
    if (isMissingParam(orderId)) { setLoading(false); return; }
    let active = true;
    setLoading(true);
    setLoadError(false);
    getBuyerOrder(orderId).then(o => {
      if (!active) return;
      setOrder(o ?? null);
      setLoading(false);
    }).catch(() => {
      if (!active) return;
      setLoadError(true);
      setLoading(false);
    });
    return () => { active = false; };
  }, [orderId, reloadKey]);

  // What's left after earlier (partial) refunds, never the full total again.
  const totalCents = order ? remainingRefundableCents(order) : 0;
  const alreadyRefundedCents = order ? priorRefundedCents(order) : 0;
  const fullyRefunded = !!order && alreadyRefundedCents > 0 && totalCents === 0;

  async function handleSubmit() {
    if (!order || route === 'closed' || fullyRefunded || submitting) return;
    if (route === 'return') {
      if (!selectedReason) { showAlert('Choose a reason', 'Pick why you’re asking for a refund.'); return; }
      if (!description.trim()) { showAlert('Add details', 'Describe why you’re asking for a refund.'); return; }
    }
    haptics.light();
    setSubmitting(true);
    try {
      const result = await submitRefundRequest(
        { order, reason: selectedReason, description: description.trim(), photos: evidencePhotos },
        {
          uploadEvidence: api.returns.uploadEvidence,
          createReturn: api.returns.create,
          cancelOrder: api.buyer.orders.cancel,
          onPhotoChange: patchPhoto,
        },
      );
      haptics.success();
      if (result.kind === 'cancel') setCancelResult({ refunded: result.refunded });
      else setCreatedReturnId(result.returnId);
      setSubmitted(true);
    } catch (error) {
      haptics.error();
      showAlert(
        route === 'cancel' ? "Couldn't cancel the order" : "Couldn't send your request",
        refundErrorMessage(error, 'Check your connection and try again.'),
      );
    }
    setSubmitting(false);
  }

  if (loading) {
    return (
      <View style={{ flex: 1, backgroundColor: 'transparent' }}>
        <ScreenHeader title="Request refund" />
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}><ActivityIndicator color={PURPLE} size="large" /></View>
      </View>
    );
  }

  // Without the order there is nothing to refund, so never show the form
  // (Submit used to return silently when the order hadn't loaded).
  if (!order) {
    return (
      <View style={{ flex: 1, backgroundColor: 'transparent' }}>
        <ScreenHeader title="Request refund" />
        {loadError ? (
          <EmptyState
            icon="wifi-off"
            title="Couldn't load this order"
            description="Check your connection and try again."
            action={{ label: 'Try again', onPress: () => setReloadKey(k => k + 1) }}
          />
        ) : (
          <EmptyState
            icon="alert-circle"
            title="Order not found"
            description="This link doesn't point to one of your orders."
            action={{ label: 'Go back', onPress: () => goBackOr(router) }}
          />
        )}
      </View>
    );
  }

  if (submitted && cancelResult) {
    return (
      <View style={{ flex: 1, backgroundColor: 'transparent' }}>
        <ScreenHeader title="Request refund" />
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: SP.xl }}>
          <View style={s.successIcon}><Icon name="check" size={32} color={theme.onAccent} /></View>
          <Text style={s.successTitle}>Order cancelled</Text>
          <Text style={s.successSub}>
            {cancelResult.refunded
              ? 'A full refund was issued to your original payment method. It can take 5–10 business days to show on your statement.'
              : 'Nothing was charged for this order.'}
          </Text>
          <PrimaryButton label="Back to order" onPress={() => goBackOr(router)} style={s.doneBtn} />
        </View>
      </View>
    );
  }

  if (submitted) {
    return (
      <View style={{ flex: 1, backgroundColor: 'transparent' }}>
        <ScreenHeader title="Request refund" />
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: SP.xl }}>
          <View style={s.successIcon}><Icon name="check" size={32} color={MEDIA.foreground} /></View>
          <Text style={s.successTitle}>Refund request submitted</Text>
          <Text style={s.successSub}>Your request is under review. Refunds are not automatic — the seller or payment provider must confirm.</Text>
          <Text style={s.successNote}>We'll notify you when there's an update on your order.</Text>
          {createdReturnId && <PrimaryButton label="View request status" onPress={() => router.replace(`/return-detail?returnId=${encodeURIComponent(createdReturnId)}` as never)} style={s.doneBtn} />}
          <PrimaryButton label="Back to order" onPress={() => goBackOr(router)} style={s.doneBtn} />
        </View>
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: 'transparent' }}>
      <ScreenHeader
        title="Request refund"
      />

      <ScrollView showsVerticalScrollIndicator={false} automaticallyAdjustKeyboardInsets keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: SP.md, paddingTop: SP.sm, paddingBottom: insets.bottom + 100 }}>
        {/* Max refund */}
        <View style={s.maxCard} testID="refund-max-card">
          <Text style={s.maxLabel}>{fullyRefunded ? 'Refunded' : route === 'cancel' ? 'Refund' : 'Maximum possible refund'}</Text>
          <Text style={s.maxAmount}>{formatCents(fullyRefunded ? alreadyRefundedCents : totalCents)}</Text>
          <Text style={s.maxNote}>
            {fullyRefunded
              ? 'This order has already been refunded in full, so there’s nothing left to refund.'
              : `${alreadyRefundedCents > 0 ? `${formatCents(alreadyRefundedCents)} was already refunded on this order. ` : ''}${route === 'cancel'
                ? "This order hasn't shipped yet, so it will be cancelled and refunded in full to your original payment method."
                : 'Actual refund amount is subject to seller and payment provider review. Refunds are not guaranteed until confirmed.'}`}
          </Text>
        </View>

        {/* Order */}
        {order && (
          <View style={s.card}>
            <Text style={s.sectionTitle}>Order items</Text>
            {order.lineItems.map((item, idx) => (
              <View key={idx} style={[s.itemRow, idx > 0 && s.itemBorder]}>
                <Icon name="package" size={14} color={MUTED} />
                <View style={{ flex: 1 }}>
                  <Text style={s.itemName}>{item.productName}</Text>
                  <Text style={s.itemVariant}>{item.variant} · ×{item.quantity}</Text>
                </View>
                <Text style={s.itemPrice}>{formatCents(item.unitPriceCents * item.quantity)}</Text>
              </View>
            ))}
          </View>
        )}

        {route === 'closed' && order && !fullyRefunded && (
          <Text style={s.disclaimer}>
            {order.status === 'disputed'
              ? 'A chargeback is open on this order, so the refund is handled through your card issuer.'
              : `This order is already ${order.status === 'cancelled' ? 'cancelled' : 'refunded'}.`}
          </Text>
        )}

        {route === 'return' && !fullyRefunded && (<>
        {/* Reason */}
        <View style={s.card}>
          <Text style={s.sectionTitle}>Refund reason</Text>
          {(awaitingDelivery ? ['Order not received'] : REFUND_REASONS).map(r => (
            <TouchableOpacity key={r} style={s.optionRow} onPress={() => { haptics.selection(); setReason(r); }} activeOpacity={0.7}>
              <View style={[s.radio, selectedReason === r && s.radioSelected]}>
                {selectedReason === r && <View style={s.radioDot} />}
              </View>
              <Text style={[s.optionLabel, selectedReason === r && { color: colors.foreground }]}>{r}</Text>
            </TouchableOpacity>
          ))}
          {awaitingDelivery && (
            <TouchableOpacity onPress={() => router.push((`/buyer-problem-report?orderId=${encodeURIComponent(order!.id)}`) as never)}>
              <Text style={s.maxNote}>For anything else, report a problem.</Text>
            </TouchableOpacity>
          )}
        </View>

        {/* Details */}
        <View style={s.card}>
          <Text style={s.sectionTitle}>Details</Text>
          <Text style={s.maxNote}>{description.length}/1,000</Text>
          <TextInput
            maxLength={1000}
            style={s.textarea}
            value={description}
            onChangeText={setDescription}
            placeholder="Provide as much detail as possible to support your request…"
            placeholderTextColor={SUBTLE}
            multiline
            numberOfLines={5}
            textAlignVertical="top"
            accessibilityLabel="Refund details"
          />
        </View>

        {/* Evidence photos */}
        <TouchableOpacity
          style={[s.evidenceNote, { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, borderStyle: 'dashed' }]}
          onPress={pickEvidence}
          activeOpacity={0.8}
          accessibilityRole="button"
          accessibilityLabel={`Add photo evidence, ${evidencePhotos.length} of 5 added`}
        >
          <Icon name="camera" size={16} color={PURPLE_LIGHT} />
          <Text style={[s.evidenceNoteText, { color: PURPLE_LIGHT }]}>
            Add photo evidence ({evidencePhotos.length}/5)
          </Text>
        </TouchableOpacity>
        {evidencePhotos.length > 0 && (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginTop: 8 }}>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              {evidencePhotos.map((photo, idx) => (
                <View key={photo.uri} style={{ width: 72, height: 72, borderRadius: 8, overflow: 'hidden', position: 'relative' }} testID={`refund-evidence-${idx}`}>
                  <Image source={{ uri: photo.uri }} style={{ width: 72, height: 72 }} contentFit="cover" />
                  {photo.state === 'uploading' || photo.state === 'failed' ? (
                    <View
                      style={s.photoState}
                      accessibilityLabel={photo.state === 'uploading' ? 'Uploading photo' : "Photo didn't upload"}
                    >
                      {photo.state === 'uploading'
                        ? <ActivityIndicator size="small" color={theme.onAccent} />
                        : <Icon name="alert-circle" size={14} color={RED} />}
                    </View>
                  ) : null}
                  <TouchableOpacity
                    style={{ position: 'absolute', top: 2, right: 2, backgroundColor: `${MEDIA.background}99`, borderRadius: 10, width: 18, height: 18, alignItems: 'center', justifyContent: 'center' }}
                    disabled={photo.state === 'uploading'}
                    onPress={() => setEvidencePhotos(prev => prev.filter((_, i) => i !== idx))}
                    hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
                    accessibilityRole="button"
                    accessibilityLabel={`Remove photo ${idx + 1}`}
                  >
                    <Icon name="x" size={10} color={MEDIA.foreground} />
                  </TouchableOpacity>
                </View>
              ))}
            </View>
          </ScrollView>
        )}

        <Text style={s.disclaimer}>
          Submitting a request doesn’t guarantee a refund. We’ll let you know once the seller or payment provider confirms it.
        </Text>
        </>)}
      </ScrollView>

      {fullyRefunded ? null : (
        <View style={[s.bottomBar, { paddingBottom: insets.bottom + SP.sm }]}>
          <PrimaryButton
            label={route === 'cancel' ? 'Cancel order and refund' : 'Submit refund request'}
            onPress={handleSubmit}
            loading={submitting}
            disabled={submitting || route === 'closed'}
          />
        </View>
      )}
    </View>
  );
}

const makeStyles = (theme: ReturnType<typeof useAppTheme>['theme']) => {
  const PURPLE = theme.accent, PURPLE_LIGHT = theme.accentLight, PURPLE_DIM = theme.accentDim, BORDER_ACTIVE = `${theme.accent}73`;
  return StyleSheet.create({
  card: { backgroundColor: theme.surface, borderRadius: RADIUS.lg, borderWidth: 1, borderColor: BORDER, padding: SP.md, marginBottom: SP.md },
  sectionTitle: { fontSize: FS.xs, fontFamily: FONT.semibold, color: MUTED, marginBottom: SP.sm },
  maxCard: { backgroundColor: PURPLE_DIM, borderRadius: RADIUS.md, borderWidth: 1, borderColor: BORDER_ACTIVE, padding: SP.md, marginBottom: SP.md },
  maxLabel: { fontSize: FS.xs, fontFamily: FONT.semibold, color: MUTED, marginBottom: 4 },
  maxAmount: { fontVariant: ['tabular-nums'],  fontSize: FS.xxl, fontFamily: FONT.bold, color: theme.text, marginBottom: 4 },
  maxNote: { fontSize: FS.xs, fontFamily: FONT.regular, color: SUBTLE, lineHeight: 14 },
  itemRow: { flexDirection: 'row', alignItems: 'center', gap: SP.sm, paddingVertical: 6 },
  itemBorder: { borderTopWidth: 1, borderTopColor: BORDER },
  itemName: { fontSize: FS.sm, fontFamily: FONT.medium, color: theme.text },
  itemVariant: { fontSize: FS.xs, fontFamily: FONT.regular, color: MUTED },
  itemPrice: { fontVariant: ['tabular-nums'],  fontSize: FS.sm, fontFamily: FONT.semibold, color: theme.text },
  optionRow: { flexDirection: 'row', alignItems: 'center', gap: SP.sm, paddingVertical: 8 },
  radio: { width: 18, height: 18, borderRadius: 9, borderWidth: 2, borderColor: BORDER, alignItems: 'center', justifyContent: 'center' },
  radioSelected: { borderColor: PURPLE },
  radioDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: PURPLE },
  optionLabel: { fontSize: FS.sm, fontFamily: FONT.regular, color: MUTED },
  textarea: { minHeight: 100, backgroundColor: theme.cardElevated, borderRadius: RADIUS.md, borderWidth: 1, borderColor: BORDER, padding: SP.md, fontSize: FS.sm, fontFamily: FONT.regular, color: theme.text, lineHeight: 18 },
  evidenceNote: { flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: theme.surface, borderRadius: RADIUS.sm, borderWidth: 1, borderColor: BORDER, padding: SP.sm, marginBottom: SP.md },
  evidenceNoteText: { fontSize: FS.xs, fontFamily: FONT.regular, color: MUTED, flex: 1 },
  photoState: { position: 'absolute', left: 4, bottom: 4, width: 22, height: 22, borderRadius: 11, backgroundColor: theme.background, alignItems: 'center', justifyContent: 'center' },
  disclaimer: { fontSize: FS.xs, fontFamily: FONT.regular, color: SUBTLE, textAlign: 'center', lineHeight: 14, marginBottom: SP.lg },
  bottomBar: { paddingHorizontal: SP.md, paddingTop: SP.md, backgroundColor: theme.background, borderTopWidth: 1, borderTopColor: BORDER },
  submitBtn: { borderRadius: RADIUS.lg, overflow: 'hidden' },
  submitGrad: { height: COMP.buttonH, alignItems: 'center', justifyContent: 'center' },
  submitText: { fontSize: FS.base, fontFamily: FONT.bold, color: theme.onAccent },
  successIcon: { width: 80, height: 80, borderRadius: 40, backgroundColor: SUCCESS, alignItems: 'center', justifyContent: 'center', marginBottom: SP.md },
  successTitle: { fontSize: FS.xl, fontFamily: FONT.bold, color: theme.text, marginBottom: SP.sm },
  successSub: { fontSize: FS.base, fontFamily: FONT.regular, color: MUTED, textAlign: 'center', lineHeight: 22, marginBottom: SP.sm },
  successNote: { fontSize: FS.xs, fontFamily: FONT.regular, color: SUBTLE, textAlign: 'center', marginBottom: SP.lg },
  doneBtn: { width: '100%', borderRadius: RADIUS.lg, overflow: 'hidden' },
  doneBtnGrad: { height: COMP.buttonH, alignItems: 'center', justifyContent: 'center' },
  doneBtnText: { fontSize: FS.base, fontFamily: FONT.bold, color: theme.onAccent },
  });
};

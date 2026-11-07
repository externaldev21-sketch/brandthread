/**
 * Brandthread Buyer Return Request
 *
 * Opened from the buyer order screen's "Request return" (delivered orders).
 * Shopee's "Request Return/Refund" flow is the model (Mobbin): the items,
 * a required reason, a description, optional photos, and the refund
 * summary; then a status screen. Etsy's help request is the model for the
 * radio lists.
 *
 * Real data path (item 108):
 *  - The order comes from GET /api/buyer/orders/:id. The buyer's existing
 *    returns come from GET /api/returns/buyer, and an open one sends them
 *    straight to its status instead of to a form the server would refuse
 *    (409).
 *  - Photos are uploaded (POST /api/returns/evidence) before
 *    POST /api/returns, so the seller can actually see them. Local device
 *    URIs are no longer sent.
 *  - The buyer picks how the refund is paid (items 113/114), copied from
 *    Etsy's help request "What's your ideal refund method?" radios
 *    (https://mobbin.com/screens/3643ba01-28c0-43f7-9226-a5c8a4206042):
 *    original payment, Thread Cash (only while it can be spent; from GET
 *    /api/returns/refund-options) or store credit at this seller. Approval
 *    pays it out exactly that way (api-server lib/money/refunds.ts).
 *  - Success opens /return-detail, the same status screen the return push
 *    and Activity rows open.
 *
 * Every state is inline: RN-web's Alert is a no-op, so errors, permission
 * denials and "already requested" are shown on the screen. Monochrome:
 * theme text / muted / border only.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { goBackOr } from '@/lib/navigation/goBackOr';
import {
  View, Text, ScrollView, TouchableOpacity, TextInput, StyleSheet, ActivityIndicator,
} from 'react-native';
import { CachedImage as Image } from '@/components/CachedImage';
import * as ImagePicker from 'expo-image-picker';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Icon } from '@/components/ui/Icon';
import { haptics } from '@/lib/haptics';
import { useAppTheme } from '@/contexts/AppThemeContext';
import type { AppThemePreset } from '@/contexts/AppThemeContext';
import { createReturnRequest } from '@/services/cartService';
import { RETURN_REASON_OPTIONS, BuyerReturnReason } from '@/services/cartTypes';
import { getBuyerOrder, mapApiBuyerOrder } from '@/services/orderService';
import { BuyerOrderView } from '@/services/orderTypes';
import { formatCents } from '@/lib/money';
import { FONT, FS, SP, RADIUS, ICON } from '@/lib/theme';
import { BrandthreadScreen, BrandthreadCard, EmptyState } from '@/components/BrandthreadUI';
import { ScreenHeader } from '@/components/ScreenHeader';
import { UnavailableScreen, isMissingParam } from '@/components/ui/UnavailableScreen';
import { Button } from '@/components/ui';
import { useApi } from '@/hooks/useApi';
import { activeReturnFor, remainingReturnQuantity, resolutionForRefundMethod, returnSubmitError, type RefundMethodKey } from '@/lib/returns';
import { classifyOrderLoadError, isInvalidOrderId, ORDER_LOAD_FALLBACK } from '@/lib/orderLoadError';
import { isBuyerDevPreview, isSellerDevPreview } from '@/lib/devPreview';
import { PhotoViewer } from '@/components/media/PhotoViewer';

const MAX_PHOTOS = 5;
const MAX_NOTES = 1000;

function fmtDate(iso: string) { return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }); }

function Section({ title, subtitle, children }: { title: string; subtitle?: string; children: React.ReactNode }) {
  const { theme } = useAppTheme();
  const s = useMemo(() => makeSectionStyles(theme), [theme]);
  return (
    <View style={s.root}>
      <Text style={s.title}>{title}</Text>
      {subtitle ? <Text style={s.subtitle}>{subtitle}</Text> : null}
      <BrandthreadCard style={{ marginTop: SP.sm }}>{children}</BrandthreadCard>
    </View>
  );
}

function makeSectionStyles(theme: AppThemePreset) {
  return StyleSheet.create({
    root: { marginBottom: SP.md },
    title: { fontSize: FS.sm, fontFamily: FONT.semibold, color: theme.muted },
    subtitle: { fontSize: FS.xs, fontFamily: FONT.regular, color: theme.subtle, marginTop: 2 },
  });
}

function RadioRow({ label, detail, selected, onPress, isLast, testID }: { label: string; detail?: string; selected: boolean; onPress: () => void; isLast?: boolean; testID?: string }) {
  const { theme } = useAppTheme();
  const s = useMemo(() => makeRadioStyles(theme), [theme]);
  return (
    <TouchableOpacity
      style={[s.row, !isLast && s.rowBorder]}
      onPress={onPress}
      activeOpacity={0.7}
      accessibilityRole="radio"
      accessibilityState={{ selected }}
      accessibilityLabel={detail ? `${label}. ${detail}` : label}
      testID={testID}
    >
      <View style={[s.radio, selected && s.radioSelected]}>
        {selected && <View style={s.radioDot} />}
      </View>
      {detail ? (
        <View style={{ flex: 1 }}>
          <Text style={[s.label, selected && s.labelSelected]}>{label}</Text>
          <Text style={s.detail}>{detail}</Text>
        </View>
      ) : (
        <Text style={[s.label, selected && s.labelSelected]}>{label}</Text>
      )}
    </TouchableOpacity>
  );
}

function makeRadioStyles(theme: AppThemePreset) {
  return StyleSheet.create({
    row: { flexDirection: 'row', alignItems: 'center', gap: SP.sm, minHeight: 44, paddingVertical: SP.xs },
    rowBorder: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.border },
    radio: { width: 20, height: 20, borderRadius: 10, borderWidth: 2, borderColor: theme.border, alignItems: 'center', justifyContent: 'center' },
    radioSelected: { borderColor: theme.text },
    radioDot: { width: 9, height: 9, borderRadius: 5, backgroundColor: theme.accent },
    label: { fontSize: FS.sm, fontFamily: FONT.medium, color: theme.muted, flex: 1 },
    labelSelected: { color: theme.text, fontFamily: FONT.semibold },
    detail: { fontSize: FS.meta, fontFamily: FONT.regular, color: theme.muted, marginTop: 2, lineHeight: 16 },
  });
}

type Phase = 'loading' | 'error' | 'not_found' | 'notfound' | 'ineligible' | 'existing' | 'form' | 'submitted';

export default function BuyerReturnRequestScreen() {
  const { theme } = useAppTheme();
  const s = useMemo(() => makeStyles(theme), [theme]);
  const { orderId } = useLocalSearchParams<{ orderId: string }>();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const api = useApi();

  const [phase, setPhase] = useState<Phase>('loading');
  const [loadErrorMessage, setLoadErrorMessage] = useState(ORDER_LOAD_FALLBACK);
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const [order, setOrder] = useState<BuyerOrderView | null>(null);
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [availableQuantities, setAvailableQuantities] = useState<Record<string, number>>({});
  const [existingReturnId, setExistingReturnId] = useState<string | null>(null);
  const [createdReturnId, setCreatedReturnId] = useState<string | null>(null);
  const [reason, setReason] = useState<BuyerReturnReason | ''>('');
  const [description, setDescription] = useState('');
  const [evidencePhotos, setEvidencePhotos] = useState<string[]>([]);
  const [photoNotice, setPhotoNotice] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [attempted, setAttempted] = useState(false);
  const [refundMethods, setRefundMethods] = useState<RefundMethodKey[]>(['original', 'store_credit']);
  const [refundMethod, setRefundMethod] = useState<RefundMethodKey>('original');

  const load = useCallback(async () => {
    // No order id (opened directly / incomplete link) is "not found" — never
    // the connection-error state, which is reserved for a request that
    // actually failed.
    if (isMissingParam(orderId)) { setPhase('notfound'); return; }
    setPhase('loading');
    setLoadErrorMessage(ORDER_LOAD_FALLBACK);
    try {
      const [loaded, existing, options] = await Promise.all([
        getBuyerOrder(orderId),
        api.returns.listBuyer().catch(error => {
          // Preview orders have no real buyer history. Real accounts must not
          // silently ignore a history failure and reoffer returned units.
          if (isBuyerDevPreview() || isSellerDevPreview()) return [];
          throw error;
        }),
        api.returns.refundOptions().catch(() => null),
      ]);
      if (options && Array.isArray(options.methods) && options.methods.includes('original')) setRefundMethods(options.methods);
      let resolved = loaded;
      if (!resolved) {
        // getBuyerOrder swallows request failures and returns undefined, so
        // ask the API once more to tell a bad link (no such order, 404) from
        // a request that actually failed (network → retryable error).
        const preview = isBuyerDevPreview() || isSellerDevPreview();
        if (isInvalidOrderId(orderId, preview)) { setPhase('notfound'); return; }
        if (preview) { setPhase('not_found'); return; }
        try {
          const row = await api.buyer.orders.get(orderId);
          if (row?.id) resolved = mapApiBuyerOrder(row);
        } catch (err) {
          const failure = classifyOrderLoadError(err);
          if (failure.kind === 'error') { setLoadErrorMessage(failure.message); setPhase('error'); }
          else setPhase('not_found');
          return;
        }
        if (!resolved) { setPhase('not_found'); return; }
      }
      setOrder(resolved);
      const history = Array.isArray(existing) ? existing : [];
      const active = activeReturnFor(history, orderId);
      if (active?.id) { setExistingReturnId(active.id); setPhase('existing'); return; }
      const available = Object.fromEntries(resolved.lineItems
        .filter(item => item.lineItemId)
        .map(item => [item.lineItemId!, remainingReturnQuantity(item, history, orderId)]));
      setAvailableQuantities(available);
      setQuantities(available);
      setPhase('form');
    } catch (err) {
      const failure = classifyOrderLoadError(err);
      if (failure.kind === 'error') { setLoadErrorMessage(failure.message); setPhase('error'); }
      else setPhase('not_found');
    }
  }, [api, orderId]);

  useEffect(() => { void load(); }, [load]);

  async function pickEvidence() {
    setPhotoNotice(null);
    try {
      const { status } = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (status !== 'granted') {
        setPhotoNotice('Allow photo access in Settings to add photos. You can still send the request without them.');
        return;
      }
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsMultipleSelection: true,
        quality: 0.9,
        selectionLimit: MAX_PHOTOS - evidencePhotos.length,
      });
      if (!result.canceled) {
        setEvidencePhotos(prev => [...prev, ...result.assets.map(a => a.uri)].slice(0, MAX_PHOTOS));
      }
    } catch {
      setPhotoNotice('Couldn’t open your photos. Try again.');
    }
  }

  // Item 122: three taps (reason → optional photos → send). Walmart's
  // "What is the issue? (Required)" / "Add a comment (Optional)" pattern:
  // only the reason is required; the server stores an empty note as null.
  const reasonMissing = !reason;

  async function handleSubmit() {
    setAttempted(true);
    if (!order || reasonMissing || submitting) return;
    const selectedItems = order.lineItems.filter(item => item.lineItemId && (quantities[item.lineItemId] ?? 0) > 0);
    if (!selectedItems.length) { setSubmitError('Choose at least one item to return.'); return; }
    setSubmitting(true);
    setSubmitError(null);
    try {
      const created = await createReturnRequest({
        orderId: order.id,
        orderNumber: order.orderNumber,
        sellerName: order.sellerName,
        items: selectedItems.map(item => ({
          lineItemId: item.lineItemId!,
          productName: item.productName,
          variantTitle: item.variant,
          quantity: quantities[item.lineItemId!],
          unitPriceCents: item.unitPriceCents,
          reason: reason as BuyerReturnReason,
        })),
        reason: reason as BuyerReturnReason,
        description: description.trim(),
        imageUris: evidencePhotos,
        preferredResolution: resolutionForRefundMethod(refundMethod),
      });
      haptics.success();
      setCreatedReturnId(created.id);
      setPhase('submitted');
    } catch (error) {
      const { message, alreadyExists } = returnSubmitError(error);
      if (alreadyExists) { void load(); return; }
      setSubmitError(message);
    } finally {
      setSubmitting(false);
    }
  }

  const header = (
    <ScreenHeader
      title="Request a return"
      onBack={() => goBackOr(router)}
    />
  );

  if (phase === 'loading') {
    return (
      <BrandthreadScreen noSafeTop>
        {header}
        <View style={s.centered}><ActivityIndicator color={theme.text} size="large" /></View>
      </BrandthreadScreen>
    );
  }

  // Missing or unknown order id — not a connectivity problem, so don't
  // blame the connection.
  if (phase === 'notfound') {
    return (
      <UnavailableScreen
        title="Request a return"
        heading="This return link isn’t valid"
        message="Open a return request from one of your orders."
        icon="package"
        fallback="/(buyer)/orders"
      />
    );
  }

  if (phase === 'error') {
    return (
      <BrandthreadScreen noSafeTop>
        {header}
        <EmptyState
          icon="wifi-off"
          title="Couldn’t load this order"
          description={loadErrorMessage}
          action={{ label: 'Try again', onPress: () => { void load(); } }}
        />
      </BrandthreadScreen>
    );
  }

  if (phase === 'not_found') {
    return (
      <BrandthreadScreen noSafeTop>
        {header}
        <EmptyState
          icon="package"
          title="We couldn’t find that order"
          description="It may have been removed, or it belongs to another account."
          action={{ label: 'Go back', onPress: () => goBackOr(router) }}
        />
      </BrandthreadScreen>
    );
  }

  if (phase === 'ineligible') {
    return (
      <BrandthreadScreen noSafeTop>
        {header}
        <EmptyState
          icon="package"
          title="Returns open after delivery"
          description="Once your order is delivered you can ask the seller for a return here."
          action={{ label: 'Back to order', onPress: () => goBackOr(router) }}
        />
      </BrandthreadScreen>
    );
  }

  if (phase === 'existing' && existingReturnId) {
    return (
      <BrandthreadScreen noSafeTop>
        {header}
        <EmptyState
          icon="rotate-ccw"
          title="You already requested a return"
          description="There’s an open return for this order. Follow its status there."
          action={{ label: 'View return', onPress: () => router.replace(`/return-detail?returnId=${encodeURIComponent(existingReturnId)}` as never) }}
          secondaryAction={{ label: 'Back to order', onPress: () => goBackOr(router) }}
        />
      </BrandthreadScreen>
    );
  }

  if (phase === 'submitted') {
    return (
      <BrandthreadScreen noSafeTop>
        {header}
        <View style={s.successWrap} testID="return-request-submitted">
          <View style={s.successIcon}>
            <Icon name="check" size={32} color="#FFFFFF" />
          </View>
          <Text style={s.successTitle}>Return requested</Text>
          <Text style={s.successSub}>
            {order?.sellerName ?? 'The seller'} usually replies within 1–3 business days. We’ll notify you as soon as they do. Don’t ship anything until your return is approved.
          </Text>
          {createdReturnId ? (
            <Button
              label="View return status"
              variant="primary"
              fullWidth
              style={{ marginTop: SP.md }}
              onPress={() => router.replace(`/return-detail?returnId=${encodeURIComponent(createdReturnId)}` as never)}
              testID="return-view-status"
            />
          ) : null}
          <Button label="Back to order" variant="secondary" fullWidth style={{ marginTop: SP.sm }} onPress={() => goBackOr(router)} />
        </View>
      </BrandthreadScreen>
    );
  }

  const items = (order?.lineItems ?? []).filter(item => (availableQuantities[item.lineItemId ?? ''] ?? 0) > 0);
  const itemsTotal = items.reduce((sum, item) => sum + item.unitPriceCents * (quantities[item.lineItemId ?? ''] ?? 0), 0);
  const returnWindow = order?.returnWindow;
  const unavailable = !items.length
    ? 'Everything in this order has already been returned.'
    : !returnWindow?.eligible
      ? returnWindow?.reason === 'RETURN_WINDOW_CLOSED' && returnWindow.deadline
        ? `The ${returnWindow.days}-day return window for this order closed on ${fmtDate(returnWindow.deadline)}.`
        : 'You can request a return once delivery is confirmed.'
      : null;
  if (unavailable) return (
    <BrandthreadScreen noSafeTop>
      {header}
      <View style={{ padding: SP.md }}>
        <Text style={{ color: theme.text }}>{unavailable}</Text>
        <Button label="Back to order" onPress={() => router.replace({ pathname: '/buyer-order-detail', params: { id: orderId } })} />
      </View>
    </BrandthreadScreen>
  );

  return (
    <BrandthreadScreen noSafeTop noSafeBottom>
      {header}
      <ScrollView
        showsVerticalScrollIndicator={false}
        bounces={false}
        overScrollMode="never"
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        contentContainerStyle={{ paddingHorizontal: SP.md, paddingTop: SP.sm, paddingBottom: insets.bottom + 120 }}
      >
        <Section title="Items">
          {items.map((item, idx) => (
            <View key={idx} style={[s.itemRow, idx > 0 && s.itemBorder]}>
              <View style={s.itemThumb}>
                {item.imageUri ? (
                  <Image cachePolicy="memory-disk" source={{ uri: item.imageUri }} style={StyleSheet.absoluteFill} contentFit="cover" />
                ) : (
                  <Icon name="package" size={16} color={theme.subtle} />
                )}
              </View>
              <View style={{ flex: 1 }}>
                <Text style={s.itemName}>{item.productName}</Text>
                <Text style={s.itemVariant}>{[item.variant, `×${item.quantity}`].filter(Boolean).join(', ')}</Text>
                <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: SP.xs }}>
                  <TouchableOpacity
                    accessibilityRole="button"
                    accessibilityLabel={`Return fewer ${item.productName}`}
                    testID={`return-quantity-minus-${idx}`}
                    disabled={!item.lineItemId || !(quantities[item.lineItemId] > 0)}
                    style={{ padding: SP.sm }}
                    onPress={() => {
                      if (!item.lineItemId) return;
                      haptics.selection();
                      setQuantities(prev => ({ ...prev, [item.lineItemId!]: Math.max(0, (prev[item.lineItemId!] ?? 0) - 1) }));
                    }}
                  >
                    <Icon name="minus" size={16} color={(quantities[item.lineItemId ?? ''] ?? 0) > 0 ? theme.text : theme.subtle} />
                  </TouchableOpacity>
                  <Text style={s.itemVariant} testID={`return-quantity-${idx}`}>Return {quantities[item.lineItemId ?? ''] ?? 0}</Text>
                  <TouchableOpacity
                    accessibilityRole="button"
                    accessibilityLabel={`Return more ${item.productName}`}
                    testID={`return-quantity-plus-${idx}`}
                    disabled={!item.lineItemId || (quantities[item.lineItemId] ?? 0) >= (availableQuantities[item.lineItemId] ?? 0)}
                    style={{ padding: SP.sm }}
                    onPress={() => {
                      if (!item.lineItemId) return;
                      haptics.selection();
                      setQuantities(prev => ({ ...prev, [item.lineItemId!]: Math.min(availableQuantities[item.lineItemId!] ?? 0, (prev[item.lineItemId!] ?? 0) + 1) }));
                    }}
                  >
                    <Icon name="plus" size={16} color={(quantities[item.lineItemId ?? ''] ?? 0) < (availableQuantities[item.lineItemId ?? ''] ?? 0) ? theme.text : theme.subtle} />
                  </TouchableOpacity>
                </View>
              </View>
              <Text style={s.itemPrice}>{formatCents(item.unitPriceCents * (quantities[item.lineItemId ?? ''] ?? 0))}</Text>
            </View>
          ))}
        </Section>

        <Section title="Why are you returning it?">
          {RETURN_REASON_OPTIONS.map((opt, idx) => (
            <RadioRow
              key={opt.key}
              label={opt.label}
              selected={reason === opt.key}
              onPress={() => { haptics.selection(); setReason(opt.key); }}
              isLast={idx === RETURN_REASON_OPTIONS.length - 1}
            />
          ))}
        </Section>
        {attempted && reasonMissing ? <Text style={s.fieldError}>Choose a reason.</Text> : null}

        <Section title="Tell the seller what happened" subtitle="Optional">
          <TextInput
            style={s.textarea}
            value={description}
            onChangeText={text => setDescription(text.slice(0, MAX_NOTES))}
            placeholder="What’s wrong with the item? Details help the seller decide faster."
            placeholderTextColor={theme.subtle}
            multiline
            numberOfLines={5}
            textAlignVertical="top"
            accessibilityLabel="Describe the problem"
            testID="return-description"
          />
          <Text style={s.counter}>{description.length}/{MAX_NOTES}</Text>
        </Section>

        <Section title="Photos" subtitle={`Optional, up to ${MAX_PHOTOS}. Show the problem and the label or tags.`}>
          <View style={s.photoGrid}>
            {evidencePhotos.map((uri, idx) => (
              <View key={`${uri}-${idx}`} style={s.photoCell}>
                <TouchableOpacity
                  onPress={() => setViewerIndex(idx)}
                  activeOpacity={0.85}
                  accessibilityRole="imagebutton"
                  accessibilityLabel={`Photo ${idx + 1}`}
                  accessibilityHint="Opens the photo full size"
                  testID={`return-photo-${idx}`}
                >
                  <Image cachePolicy="memory-disk" source={{ uri }} style={s.evidenceThumb} />
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={() => setEvidencePhotos(prev => prev.filter((_, i) => i !== idx))}
                  style={s.evidenceRemove}
                  accessibilityRole="button"
                  accessibilityLabel={`Remove photo ${idx + 1}`}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                >
                  <Icon name="x" size={12} color="#FFFFFF" />
                </TouchableOpacity>
              </View>
            ))}
            {evidencePhotos.length < MAX_PHOTOS ? (
              <TouchableOpacity style={s.addPhotoBtn} onPress={pickEvidence} activeOpacity={0.8} accessibilityRole="button" accessibilityLabel="Add photos">
                <Icon name="camera" size={18} color={theme.text} />
                <Text style={s.addPhotoText}>Add photo</Text>
              </TouchableOpacity>
            ) : null}
          </View>
          {photoNotice ? <Text style={s.photoNotice}>{photoNotice}</Text> : null}
        </Section>
        <PhotoViewer
          visible={viewerIndex !== null}
          images={evidencePhotos}
          initialIndex={viewerIndex ?? 0}
          onClose={() => setViewerIndex(null)}
        />

        <Section title="How do you want your refund?" subtitle={`Up to ${formatCents(itemsTotal)} for these items. The seller confirms the amount.`}>
          {refundMethods.map((method, idx) => (
            <RadioRow
              key={method}
              label={method === 'original' ? 'Original payment method' : method === 'thread_cash' ? 'Thread Cash' : `Store credit at ${order?.sellerName ?? 'this store'}`}
              detail={method === 'original'
                ? 'Back on your card 5–10 business days after the seller approves your return, or once it reaches them if they send a prepaid label.'
                : method === 'thread_cash'
                  ? 'In your Thread Cash after the seller approves your return, or once it reaches them if they send a prepaid label. Spend it at any store.'
                  : 'A gift card for this store after the seller approves your return, or once it reaches them if they send a prepaid label. Never expires.'}
              selected={refundMethod === method}
              onPress={() => { haptics.selection(); setRefundMethod(method); }}
              isLast={idx === refundMethods.length - 1}
              testID={`refund-method-${method}`}
            />
          ))}
          {returnWindow ? (
            <View style={[s.summaryRow, { marginTop: SP.sm }]} testID="return-window">
              <Icon name="calendar" size={ICON.sm} color={theme.muted} />
              <Text style={[s.summarySub, { flex: 1, marginTop: 0 }]}>{returnWindow.days}-day return window · request by {fmtDate(returnWindow.deadline!)}</Text>
            </View>
          ) : null}
        </Section>

        <Text style={s.disclaimer}>
          The seller reviews every request. Don’t ship anything until your return is approved.
        </Text>
      </ScrollView>

      <View style={[s.bottomBar, { paddingBottom: Math.max(insets.bottom, SP.sm) }]}>
        {submitError ? (
          <View style={s.submitError} accessibilityRole="alert" accessibilityLiveRegion="polite" testID="return-submit-error">
            <Icon name="alert-circle" size={14} color={theme.text} />
            <Text style={s.submitErrorText}>{submitError}</Text>
          </View>
        ) : null}
        <Button
          label={submitting ? (evidencePhotos.length > 0 ? 'Uploading photos…' : 'Sending…') : 'Send return request'}
          variant="primary"
          fullWidth
          loading={submitting}
          disabled={submitting}
          onPress={handleSubmit}
          testID="return-submit"
        />
      </View>
    </BrandthreadScreen>
  );
}

const makeStyles = (theme: AppThemePreset) => StyleSheet.create({
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center' },

  itemRow: { flexDirection: 'row', alignItems: 'center', gap: SP.sm, paddingVertical: 8 },
  itemBorder: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.border },
  itemThumb: {
    width: 44, height: 55, borderRadius: RADIUS.sm, overflow: 'hidden',
    backgroundColor: theme.cardElevated, alignItems: 'center', justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth, borderColor: theme.border,
  },
  itemName: { fontSize: FS.sm, fontFamily: FONT.semibold, color: theme.text },
  itemVariant: { fontSize: FS.xs, fontFamily: FONT.regular, color: theme.muted, marginTop: 2 },
  itemPrice: { fontSize: FS.sm, fontFamily: FONT.semibold, color: theme.text, fontVariant: ['tabular-nums'] },

  fieldError: { fontSize: FS.meta, fontFamily: FONT.medium, color: theme.text, marginTop: -SP.sm, marginBottom: SP.md },

  textarea: {
    minHeight: 110, backgroundColor: theme.cardElevated, borderRadius: RADIUS.md,
    borderWidth: 1, borderColor: theme.border, padding: SP.md,
    fontSize: FS.sm, fontFamily: FONT.regular, color: theme.text, lineHeight: 18,
  },
  counter: { fontSize: FS.xs, fontFamily: FONT.regular, color: theme.subtle, textAlign: 'right', marginTop: 6 },

  photoGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: SP.sm },
  photoCell: { width: 72, height: 72 },
  evidenceThumb: { width: 72, height: 72, borderRadius: RADIUS.sm, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.border },
  evidenceRemove: {
    position: 'absolute', top: 4, right: 4, backgroundColor: 'rgba(0,0,0,0.7)',
    borderRadius: 10, width: 20, height: 20, alignItems: 'center', justifyContent: 'center',
  },
  addPhotoBtn: {
    width: 72, height: 72, borderRadius: RADIUS.sm, borderWidth: 1, borderStyle: 'dashed', borderColor: theme.border,
    alignItems: 'center', justifyContent: 'center', gap: 4, backgroundColor: theme.cardElevated,
  },
  addPhotoText: { fontFamily: FONT.medium, fontSize: FS.xs, color: theme.text },
  photoNotice: { fontFamily: FONT.regular, fontSize: FS.meta, color: theme.muted, marginTop: SP.sm, lineHeight: 16 },

  summaryRow: { flexDirection: 'row', alignItems: 'flex-start', gap: SP.sm },
  summaryTitle: { fontSize: FS.sm, fontFamily: FONT.semibold, color: theme.text },
  summarySub: { fontSize: FS.meta, fontFamily: FONT.regular, color: theme.muted, marginTop: 2, lineHeight: 16 },

  disclaimer: { fontSize: FS.xs, fontFamily: FONT.regular, color: theme.subtle, textAlign: 'center', lineHeight: 14, marginBottom: SP.lg },

  bottomBar: { paddingHorizontal: SP.md, paddingTop: SP.sm, backgroundColor: theme.background, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.border, gap: SP.sm },
  submitError: { flexDirection: 'row', alignItems: 'flex-start', gap: 7 },
  submitErrorText: { flex: 1, fontFamily: FONT.medium, fontSize: FS.meta, color: theme.text, lineHeight: 16 },

  successWrap: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: SP.xl },
  successIcon: {
    width: 80, height: 80, borderRadius: 40, backgroundColor: theme.cardElevated,
    borderWidth: 1, borderColor: theme.border, alignItems: 'center', justifyContent: 'center', marginBottom: SP.md,
  },
  successTitle: { fontSize: FS.xl, fontFamily: FONT.bold, color: theme.text, marginBottom: SP.sm, textAlign: 'center' },
  successSub: { fontSize: FS.base, fontFamily: FONT.regular, color: theme.muted, textAlign: 'center', lineHeight: 22, marginBottom: SP.sm },
});

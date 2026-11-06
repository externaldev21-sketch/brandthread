/**
 * VariantPickerSheet — compact size/color/quantity picker bottom sheet.
 *
 * A lightweight, reusable version of the picker UX in ShopProductSheet.tsx
 * (that file is owned by another surface and is not edited here). Used by
 * both DiscoverPager's Add-to-Cart flow and BuyNowFlow's variant step.
 *
 * Chrome is the shared `<Sheet>` (title row + circular close, the "Add to
 * bag" CTA pinned above the home indicator) — Nike / SSENSE size picker:
 * product summary, size grid, one pinned add-to-bag action.
 *
 * Visual reference (Mobbin): UNIQLO "Select Size" sheet (grid of size chips,
 * sticky Apply CTA) and Vestiaire Collective's size sheet (44pt targets, one
 * clear disabled treatment) — https://mobbin.com/screens/76430e6c-342a-42be-8fce-148ab5d9651e
 * and https://mobbin.com/screens/b8b1facf-9643-45a8-80fa-55971049d670.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator, StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Animated from 'react-native-reanimated';
import { GestureDetector } from 'react-native-gesture-handler';
import { useSheetTransition } from '@/components/ui/BottomSheet';
import { Icon } from '@/components/ui/Icon';
import { haptics } from '@/lib/haptics';
import { useAppTheme } from '@/contexts/AppThemeContext';
import { Sheet } from '@/components/ui/BottomSheet';
import { CachedImage } from '@/components/CachedImage';
import { ProductPhoto } from '@/components/media/ProductPhoto';
import { productPhotoHeight } from '@/constants/media';
import { ErrorState } from '@/components/ui/ErrorState';
import { Chip } from '@/components/ui/Chip';
import { QuantityStepper } from '@/components/ui/QuantityStepper';
import { formatCents } from '@/lib/money';
import { FONT, FS, RADIUS, SP, COMP } from '@/lib/theme';
import { getBuyerProduct } from '@/services/cartService';
import { Snackbar } from '@/components/ui/Snackbar';
import { useSizeBadgeModel } from '@/components/SizeRecommendationBadge';
import { useAutoSelectSize } from '@/hooks/useAutoSelectSize';
import { useApi } from '@/hooks/useApi';
import { useSignInGate } from '@/hooks/useSignInGate';
import type { BuyerProduct, BuyerProductOption, BuyerProductVariant } from '@/services/cartTypes';

function findVariant(product: BuyerProduct, selections: Record<string, string>): BuyerProductVariant | null {
  const optionIds = product.options.map(o => o.id);
  if (Object.keys(selections).length < optionIds.length) return null;
  return product.variants.find(v =>
    optionIds.every(optId => v.optionValues.some(ov => ov.optionId === optId && ov.valueId === selections[optId])),
  ) ?? null;
}

// Same "is this combination reachable at all" check ShopProductSheet uses —
// a size chip greys out (and gets a diagonal strike) the moment picking it
// can only lead to an out-of-stock variant, instead of only failing on
// Add to cart.
function isVariantComboAvailable(
  product: BuyerProduct,
  optionId: string,
  valueId: string,
  otherSelections: Record<string, string>,
): boolean {
  const candidate = { ...otherSelections, [optionId]: valueId };
  const filledOptionIds = Object.keys(candidate);
  return product.variants.some(v =>
    v.isAvailable &&
    filledOptionIds.every(oid => v.optionValues.some(ov => ov.optionId === oid && ov.valueId === candidate[oid])),
  );
}

export function VariantPickerSheet({
  productId, initialProduct, initialVariantId, initialVariantTitle, initialQuantity, confirmVerb = 'Add to bag', onClose, onConfirm,
}: {
  productId: string;
  initialProduct?: BuyerProduct;
  initialVariantTitle?: string;
  /** Editing an existing line (the bag): start on its current variant… */
  initialVariantId?: string;
  /** …and quantity. */
  initialQuantity?: number;
  /** Verb on the confirm button ("Add to bag", "Update"). */
  confirmVerb?: string;
  onClose: () => void;
  onConfirm: (product: BuyerProduct, variant: BuyerProductVariant, quantity: number) => void | Promise<void>;
}) {
  const { theme } = useAppTheme();
  const s = useMemo(() => makeStyles(theme), [theme]);
  const [product, setProduct] = useState<BuyerProduct | null>(initialProduct ?? null);
  const [loading, setLoading] = useState(!initialProduct);
  const [error, setError] = useState('');
  const [selections, setSelections] = useState<Record<string, string>>({});
  const [quantity, setQuantity] = useState(Math.max(1, initialQuantity ?? 1));
  const [confirming, setConfirming] = useState(false);
  const [touched, setTouched] = useState(false);
  // Stock reminders (Zalando "Notify me" on a sold-out size), per variant id.
  const api = useApi();
  const { isSignedIn, goToSignIn } = useSignInGate();
  const [reminders, setReminders] = useState<Record<string, boolean>>({});
  const [reminderBusy, setReminderBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const sizeBadgeModel = useSizeBadgeModel(product);

  // Only the latest load may write state (a product switch or unmount
  // supersedes an in-flight one).
  const loadGenRef = useRef(0);
  useEffect(() => () => { loadGenRef.current += 1; }, []);
  const load = useCallback(async () => {
    const gen = ++loadGenRef.current;
    const isCurrent = () => loadGenRef.current === gen;
    setLoading(true);
    setError('');
    try {
      const p = await getBuyerProduct(productId);
      if (!isCurrent()) return;
      if (!p) { setError('Product not found.'); return; }
      setProduct(p);
      const current = initialVariantId ? p.variants.find(v => v.id === initialVariantId) : undefined;
      if (current) {
        setSelections(Object.fromEntries(current.optionValues.map(ov => [ov.optionId, ov.valueId])));
        return;
      }
      // Only auto-fill when there's exactly one variant — nothing to
      // actually choose. With more than one, the buyer must explicitly pick
      // a size/color before "Add to cart" is enabled; pre-selecting the
      // first available variant let Add to cart succeed with no picker
      // interaction at all.
      if (p.variants.length === 1 && p.variants[0].isAvailable) {
        const only = p.variants[0];
        setSelections(Object.fromEntries(only.optionValues.map(ov => [ov.optionId, ov.valueId])));
      }
    } catch {
      if (isCurrent()) setError("Couldn't load this product. Tap to retry.");
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [productId, initialVariantId]);

  useEffect(() => { if (!initialProduct) load(); }, [initialProduct, load]);
  useEffect(() => {
    if (!initialProduct) return;
    loadGenRef.current += 1; // a fetch still in flight must not replace it
    setProduct(initialProduct);
    setLoading(false);
    setError('');
    const current = initialProduct.variants.find(v => v.id === initialVariantId)
      ?? initialProduct.variants.find(v => !!initialVariantTitle && v.title === initialVariantTitle)
      ?? (initialProduct.variants.length === 1 ? initialProduct.variants[0] : undefined);
    setSelections(current ? Object.fromEntries(current.optionValues.map(ov => [ov.optionId, ov.valueId])) : {});
  }, [initialProduct, initialVariantId, initialVariantTitle]);

  // "Your size" preselected once (lib/autoSelectSize.ts), as on the product page.
  useAutoSelectSize({
    product,
    selections,
    badgeModel: sizeBadgeModel,
    onSelect: (optionId, valueId) => setSelections(prev => (prev[optionId] ? prev : { ...prev, [optionId]: valueId })),
  });

  // Which sold-out variants already have a reminder (signed-in only).
  useEffect(() => {
    if (!product || !isSignedIn || product.isPreOrder) return;
    let active = true;
    for (const v of product.variants) {
      if (v.isAvailable) continue;
      api.waitlist.check(v.id)
        .then(d => { if (active) setReminders(prev => ({ ...prev, [v.id]: !!d?.joined })); })
        .catch(() => {});
    }
    return () => { active = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [product?.id, isSignedIn]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2500);
    return () => clearTimeout(t);
  }, [toast]);

  async function toggleReminder(target: BuyerProductVariant) {
    if (!product || reminderBusy) return;
    if (!isSignedIn) { onClose(); goToSignIn(); return; }
    const joined = !!reminders[target.id];
    setReminderBusy(target.id);
    haptics.selection();
    try {
      if (joined) await api.waitlist.leave(product.id, target.id);
      else await api.waitlist.join(product.id, target.id);
      setReminders(prev => ({ ...prev, [target.id]: !joined }));
      setToast(joined ? 'Reminder removed' : 'Reminder set');
    } catch {
      setToast("Couldn't update the reminder");
    } finally {
      setReminderBusy(null);
    }
  }

  const variant = product ? findVariant(product, selections) : null;
  const allSelected = !product || product.options.length === 0 || Object.keys(selections).length === product.options.length;
  const price = variant?.priceCents ?? product?.priceCents ?? 0;
  const maxQty = product?.isPreOrder ? 99 : variant ? Math.max(1, variant.inventoryQuantity) : 10;
  const exceedsStock = !!variant && !product?.isPreOrder && quantity > variant.inventoryQuantity;
  const lowStock = !product?.isPreOrder && !!variant && variant.isAvailable && variant.inventoryQuantity > 0 && variant.inventoryQuantity <= 5;

  // Opens on the shared sheet curve; a drag down on the grabber dismisses.
  const sheetMotion = useSheetTransition(true, onClose);

  async function handleConfirm() {
    if (!product) return;
    if (!allSelected || !variant || !variant.isAvailable || exceedsStock) {
      setTouched(true);
      haptics.warning();
      return;
    }
    // The pinned SheetButton already plays the primary-action haptic.
    setConfirming(true);
    try {
      await onConfirm(product, variant, quantity);
    } finally {
      setConfirming(false);
    }
  }

  const confirmLabel = !product ? 'Choose options'
    : !allSelected ? missingOptionsLabel(product.options, selections)
    : !variant ? 'Unavailable combination'
    : !variant.isAvailable ? 'Out of stock'
    : exceedsStock ? 'Reduce quantity'
    : `${confirmVerb} · ${formatCents(price * quantity)}`;

  const ctaDisabled = allSelected && (!variant || !variant.isAvailable || exceedsStock);

  return (
    <Sheet
      visible
      onClose={onClose}
      title="Choose options"
      maxHeightRatio={0.86}
      contentContainerStyle={s.scrollContent}
      primaryAction={product && !loading && !error ? {
        label: confirmLabel,
        onPress: handleConfirm,
        disabled: ctaDisabled,
        loading: confirming,
        testID: 'variant-picker-confirm',
      } : undefined}
    >
      {loading ? (
        <View style={s.centerBox}><ActivityIndicator color={theme.accent} /></View>
      ) : error ? (
        <ErrorState message={error || undefined} onRetry={load} />
      ) : product ? (
        <>
          <View style={s.productRow}>
            <ProductPhoto uri={product.imageUris[0]} brand={product.sellerName} name={product.name} style={s.thumb} />
            <View style={{ flex: 1 }}>
              <Text style={s.productName} numberOfLines={2}>{product.name}</Text>
              <Text style={s.productPrice}>{formatCents(price)}</Text>
              {lowStock && (
                <View style={s.lowStockRow}>
                  <Icon name="alert-circle" size={11} color={theme.warning} />
                  <Text style={s.lowStockText}>Only {variant!.inventoryQuantity} left</Text>
                </View>
              )}
            </View>
          </View>

          {product.options.length === 0 && variant?.title && variant.title !== 'Default' && (
            <Text style={s.optionLabel}>Option: {variant.title}</Text>
          )}
          {product.options.map((option: BuyerProductOption) => {
            const isColor = option.name.toLowerCase() === 'color';
            const showRequired = touched && !selections[option.id];
            return (
              <View key={option.id} style={s.optionSection}>
                <View style={s.optionHeader}>
                  <Text style={s.optionLabel}>{option.name}</Text>
                  {selections[option.id] ? (
                    <Text style={s.optionSelected}>
                      {option.values.find(v => v.id === selections[option.id])?.label}
                    </Text>
                  ) : showRequired ? (
                    <Text style={s.optionRequired}>Required</Text>
                  ) : null}
                </View>
                <View style={s.chipsRow}>
                  {option.values.map(val => {
                    const selected = selections[option.id] === val.id;
                    const { [option.id]: _ignored, ...rest } = selections;
                    const available = isVariantComboAvailable(product, option.id, val.id, rest);
                    const candidate = { ...rest, [option.id]: val.id };
                    const reminderTarget = product.variants.find(v =>
                      !v.isAvailable && Object.keys(candidate).every(id =>
                        v.optionValues.some(ov => ov.optionId === id && ov.valueId === candidate[id])));
                    if (isColor && val.colorHex) {
                      return (
                        <TouchableOpacity
                          key={val.id}
                          onPress={() => {
                            if (available) { haptics.selection(); setSelections(prev => ({ ...prev, [option.id]: val.id })); }
                            else if (reminderTarget) void toggleReminder(reminderTarget);
                          }}
                          style={[s.colorSwatch, selected && s.colorSwatchSelected, !available && s.chipUnavail]}
                          accessibilityRole="radio"
                          accessibilityLabel={`${option.name}, ${val.label}${available ? '' : ', unavailable'}`}
                          accessibilityState={{ selected, disabled: !available }}
                        >
                          <View style={[s.colorDot, { backgroundColor: val.colorHex }]} />
                          {!available && <Icon name="slash" size={13} color={theme.subtle} style={s.colorSlash} />}
                        </TouchableOpacity>
                      );
                    }
                    // The shared Chip — same size chip + sold-out treatment
                    // (disabled, slash, struck label) as the product page.
                    return (
                      <Chip
                        key={val.id}
                        label={val.label}
                        selected={selected}
                        disabled={!available}
                        icon={available ? undefined : 'slash'}
                        iconColor={theme.subtle}
                        strikethrough={!available}
                        trailingLabel={reminderTarget ? (reminders[reminderTarget.id] ? 'Reminder set' : 'Notify me') : undefined}
                        pressableWhenDisabled={!!reminderTarget}
                        accessibilityRole="radio"
                        accessibilityLabel={`${option.name}, ${val.label}${available ? '' : ', sold out. ' + (reminderTarget && reminders[reminderTarget.id] ? 'Reminder set' : 'Notify me')}`}
                        accessibilityHint={reminderTarget ? (reminders[reminderTarget.id] ? 'Removes the restock reminder' : 'Sets a restock reminder') : undefined}
                        testID={`variant-chip-${val.id}`}
                        onPress={() => {
                          if (!available) {
                            if (reminderTarget) void toggleReminder(reminderTarget);
                            return;
                          }
                          setSelections(prev => {
                            const updated = { ...prev, [option.id]: val.id };
                            return updated;
                          });
                        }}
                      />
                    );
                  })}
                </View>
              </View>
            );
          })}

          <View style={s.qtyRow}>
            <Text style={s.optionLabel}>Quantity</Text>
            <View style={{ flex: 1 }} />
            <QuantityStepper value={quantity} onChange={setQuantity} min={1} max={maxQty} disabled={!variant} />
          </View>
          {exceedsStock && (
            <Text style={s.optionLabel} accessibilityRole="alert">
              Choose {variant!.inventoryQuantity} or fewer for this option.
            </Text>
          )}
        </>
      ) : null}
      <Snackbar visible={!!toast} message={toast ?? ''} topOffset={SP.md} />
    </Sheet>
  );
}

/**
 * The confirm button's copy while options are missing: names what's left to
 * pick ("Select size", "Select size and color") so the button says why it
 * won't confirm yet, instead of a generic "Select options".
 */
export function missingOptionsLabel(
  options: readonly Pick<BuyerProductOption, 'id' | 'name'>[],
  selections: Record<string, string>,
): string {
  const missing = options.filter(option => !selections[option.id]).map(option => option.name.trim().toLowerCase()).filter(Boolean);
  if (missing.length === 0) return 'Select options';
  if (missing.length === 1) return `Select ${missing[0]}`;
  if (missing.length === 2) return `Select ${missing[0]} and ${missing[1]}`;
  return 'Select options';
}

const makeStyles = (theme: ReturnType<typeof useAppTheme>['theme']) => StyleSheet.create({
  centerBox: { alignItems: 'center', justifyContent: 'center', paddingVertical: SP.xl },
  scrollContent: { paddingTop: SP.xs, paddingBottom: SP.sm },
  productRow: { flexDirection: 'row', gap: SP.sm, marginBottom: SP.lg, alignItems: 'center' },
  thumb: { width: 68, height: productPhotoHeight(68), borderRadius: RADIUS.md, backgroundColor: theme.cardElevated },
  thumbPlaceholder: { alignItems: 'center', justifyContent: 'center' },
  productName: { fontSize: FS.base, fontFamily: FONT.semibold, color: theme.text },
  productPrice: { fontSize: FS.md, fontFamily: FONT.bold, color: theme.accent, marginTop: 3, fontVariant: ['tabular-nums'] },
  lowStockRow: { flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 4 },
  lowStockText: { fontSize: FS.xs, fontFamily: FONT.semibold, color: theme.text },
  optionSection: { marginBottom: SP.lg },
  optionHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: SP.sm },
  optionLabel: { fontSize: FS.sm, fontFamily: FONT.semibold, color: theme.text, },
  optionSelected: { fontSize: FS.sm, fontFamily: FONT.medium, color: theme.accentLight },
  optionRequired: { fontSize: FS.xs, fontFamily: FONT.semibold, color: theme.text },
  chipsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: SP.sm },
  chipUnavail: { borderStyle: 'dashed', borderColor: theme.border, backgroundColor: 'transparent' },
  colorSwatch: {
    width: COMP.minTouchTarget, height: COMP.minTouchTarget, borderRadius: RADIUS.sm,
    borderWidth: 2, borderColor: theme.border, alignItems: 'center', justifyContent: 'center',
  },
  colorSwatchSelected: { borderColor: theme.accent },
  colorDot: { width: 26, height: 26, borderRadius: RADIUS.sm - 2 },
  colorSlash: { position: 'absolute' },
  qtyRow: { flexDirection: 'row', alignItems: 'center', marginBottom: SP.sm },
});

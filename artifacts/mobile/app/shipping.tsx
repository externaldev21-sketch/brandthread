import { friendlyError } from '@/lib/friendlyError';
import React, { useEffect, useState, useCallback } from 'react';
import { ScrollView, View, Text, TouchableOpacity, StyleSheet, Alert, TextInput, ActivityIndicator, Modal, KeyboardAvoidingView, Platform } from 'react-native';
import { useColors } from '@/hooks/useColors';
import { Icon } from '@/components/ui/Icon';
import { SkeletonBlock } from '@/components/ui/Skeleton';
import { RetryRow } from '@/components/ui/RetryRow';
import { Badge } from '@/components/Badge';
import { useLocalSearchParams, useRouter, useFocusEffect } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ScreenHeader } from '@/components/ScreenHeader';
import { useApi } from '@/lib/api';
import { formatCents } from '@/lib/money';
import { isSellerSetupOrigin, leaveSetupFlow } from '@/lib/setupNavigation';
import { completeSetupTaskAfter } from '@/lib/setupCompletion';
import { apiErrorMessage, quickApproveMessage, returnReasonLabel, statusLabel as returnStatusLabel, type ReturnStatusKey } from '@/lib/returns';
import { FS, SP, RADIUS, FONT, TEXT_DISABLED } from '@/lib/theme';
import { Button } from '@/components/ui';
import { Snackbar } from '@/components/ui/Snackbar';
import { hapticSuccess } from '@/lib/haptics';
import { dbStatusToOrderStatus } from '@/lib/orderStatusAdapter';
import { parseDecimalToCents } from '@/lib/money';
import { displayPriceInput, sanitizePriceInput } from '@/lib/priceInput';
import { HapticSwitch } from '@/components/BrandthreadUI';
import { goBackOr } from '@/lib/navigation/goBackOr';
import { radius } from '@/constants/radii';
import { useSellerTabBarInset } from '@/hooks/useSellerTabBarInset';
import { ErrorState } from '@/components/ui/ErrorState';

// ─── Types ──────────────────────────────────────────────────────────────────

type ZoneType = 'domestic' | 'country' | 'rest_of_world';
// 'calculated' (intl #108): live carrier rates, offered only while the server enables them.
type PricingModel = 'flat' | 'weight_tiered' | 'calculated';
type Duties = 'ddp' | 'dap';

interface WeightTier {
  id?: string;
  minWeightGrams: number;
  maxWeightGrams: number | null;
  rateCents: number;
}

interface ShippingZone {
  id: string;
  name: string;
  zoneType: ZoneType;
  countries: string[];
  pricingModel: PricingModel;
  flatRateCents: number;
  freeAboveCents: number | null;
  processingDays: number;
  carrierLabel: string | null;
  shipsInternationally: boolean;
  dutiesHandling: Duties;
  active: boolean;
  sortOrder: number;
  weightTiers: WeightTier[];
}

interface PackagePreset {
  id: string;
  name: string;
  weightOz: number;
  lengthIn: string;
  widthIn: string;
  heightIn: string;
}

const ZONE_TYPE_LABEL: Record<ZoneType, string> = {
  domestic: 'Domestic',
  country: 'Country',
  rest_of_world: 'Rest of world',
};

const CARRIER_SUGGESTIONS = [
  'USPS First Class', 'USPS Priority', 'USPS Priority Express',
  'UPS Ground', 'UPS 2nd Day Air', 'FedEx Ground', 'FedEx Express',
  'DHL Express', 'DHL eCommerce', 'Royal Mail', 'Canada Post',
];

function emptyZoneForm(zoneType: ZoneType) {
  return {
    id: null as string | null,
    name: zoneType === 'domestic' ? 'Domestic' : zoneType === 'rest_of_world' ? 'Rest of world' : '',
    zoneType,
    countriesText: '',
    pricingModel: 'flat' as PricingModel,
    flatRate: '',
    freeAbove: '',
    processingDays: '2',
    carrierLabel: '',
    shipsInternationally: zoneType !== 'domestic',
    dutiesHandling: 'dap' as Duties,
    weightTiers: [{ minWeightGrams: 0, maxWeightGrams: null as number | null, rateCents: 0 }] as WeightTier[],
  };
}
type ZoneForm = ReturnType<typeof emptyZoneForm>;

function shipmentProgress(status: string): number {
  // Order → Label → Pickup → Transit → Delivered, derived from the real
  // order status — never fabricated.
  switch (status) {
    case 'ready_to_ship': return 25;
    case 'shipped':       return 70;
    case 'delivered':     return 100;
    default:              return 10;
  }
}

function shipmentStatusLabel(status: string): string {
  switch (status) {
    case 'ready_to_ship': return 'Label created';
    case 'shipped':       return 'In transit';
    case 'delivered':     return 'Delivered';
    default:              return 'Processing';
  }
}

function capitalize(s: string) {
  if (!s) return '';
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

function zoneRateSummary(zone: ShippingZone): string {
  if (zone.pricingModel === 'weight_tiered') {
    const tiers = zone.weightTiers ?? [];
    if (tiers.length === 0) return 'No tiers configured';
    const cheapest = [...tiers].sort((a, b) => a.rateCents - b.rateCents)[0];
    return `From ${formatCents(cheapest.rateCents)} · ${tiers.length} tier${tiers.length === 1 ? '' : 's'}`;
  }
  if (zone.pricingModel === 'calculated') return `Live carrier rates · ${formatCents(zone.flatRateCents)} fallback`;
  return zone.flatRateCents === 0 ? 'Free' : formatCents(zone.flatRateCents);
}

export default function ShippingScreen() {
  const colors = useColors();
  const router = useRouter();
  const params = useLocalSearchParams();
  const launchedFromSellerSetup = isSellerSetupOrigin(params.from);
  const insets = useSafeAreaInsets();
  const tabBarInset = useSellerTabBarInset();
  const api = useApi();

  const [sellerReturns, setSellerReturns] = useState<any[]>([]);
  // One-tap approve on a pending return row (full refund).
  const [approvingReturnId, setApprovingReturnId] = useState<string | null>(null);
  const [returnRowError, setReturnRowError] = useState<{ id: string; message: string } | null>(null);
  const [returnToast, setReturnToast] = useState<string | null>(null);
  const [orders, setOrders] = useState<any[]>([]);
  // Stats read '—' until their source loads, never a fake 0 on a failed fetch.
  const [ordersLoaded, setOrdersLoaded] = useState(false);
  const [returnsLoaded, setReturnsLoaded] = useState(false);

  // Legacy flat-rate list — still supported server-side as a fallback, shown
  // read-only here once zones exist to avoid two competing editors.
  const [legacyRates, setLegacyRates] = useState<any[]>([]);

  const [zones, setZones] = useState<ShippingZone[]>([]);
  const [zonesLoading, setZonesLoading] = useState(true);
  const [setupLoadError, setSetupLoadError] = useState<string | null>(null);
  const zonesFailed = !!setupLoadError;
  const [shipFromCountry, setShipFromCountry] = useState('US');
  const [shipFromDraft, setShipFromDraft] = useState('US');
  // Intl #108/#109: server flags (absent = off) and the ship-from postal code live rates need.
  const [liveRatesAvailable, setLiveRatesAvailable] = useState(false);
  const [dutiesAtCheckout, setDutiesAtCheckout] = useState(false);
  const [shipFromPostal, setShipFromPostal] = useState('');
  const [shipFromPostalDraft, setShipFromPostalDraft] = useState('');
  const [shipFromEditing, setShipFromEditing] = useState(false);
  const [savingShipFrom, setSavingShipFrom] = useState(false);

  const [presets, setPresets] = useState<PackagePreset[]>([]);
  const [presetSheetVisible, setPresetSheetVisible] = useState(false);
  const [presetForm, setPresetForm] = useState({ id: null as string | null, name: '', weightOz: '', lengthIn: '', widthIn: '', heightIn: '' });
  const [presetSaving, setPresetSaving] = useState(false);
  // Real load failure for saved packages (shown instead of a fake "No saved packages yet").
  const [presetsError, setPresetsError] = useState<string | null>(null);

  const [zoneSheetVisible, setZoneSheetVisible] = useState(false);
  const [zoneForm, setZoneForm] = useState<ZoneForm>(emptyZoneForm('country'));
  /** The weight-tier rate being typed (index + raw text), so the field isn't
   *  re-formatted from cents on every keystroke. */
  const [tierRateDraft, setTierRateDraft] = useState<{ index: number; text: string } | null>(null);
  const [zoneSaving, setZoneSaving] = useState(false);

  function leaveSetupDestination() {
    // Pop to the exact screen underneath (dashboard / setup checklist / tab);
    // only a cold deep link with no history falls back to the `from` origin.
    leaveSetupFlow(router, params.from);
  }

  const loadShipping = useCallback(() => {
    setZonesLoading(true);
    setSetupLoadError(null);
    Promise.all([
      api.shippingZones.list(),
      api.shippingZones.getSettings(),
      api.packagePresets.list(),
      api.shippingRates.list(),
    ]).then(([zoneRows, settings, presetRes, rateRows]) => {
      setZones(Array.isArray(zoneRows) ? zoneRows : []);
      setShipFromCountry(settings?.shipFromCountry ?? 'US');
      setLiveRatesAvailable((settings as { liveRatesAvailable?: boolean })?.liveRatesAvailable === true);
      setDutiesAtCheckout((settings as { dutiesAtCheckout?: boolean })?.dutiesAtCheckout === true);
      setShipFromPostal((settings as { shipFromPostalCode?: string | null })?.shipFromPostalCode ?? '');
      setShipFromPostalDraft((settings as { shipFromPostalCode?: string | null })?.shipFromPostalCode ?? '');
      setShipFromDraft(settings?.shipFromCountry ?? 'US');
      setPresets(Array.isArray(presetRes?.presets) ? presetRes.presets : []);
      setLegacyRates(Array.isArray(rateRows) ? rateRows : []);
      setSetupLoadError(null);
    }).catch((e) => {
      // Never show a failed load as "no zones / no presets": that reads as
      // "your setup is gone" and pushes sellers to rebuild it. Keep whatever
      // was loaded before and show an error with retry instead.
      setSetupLoadError(apiErrorMessage(e, 'Check your connection and try again.'));
    }).finally(() => setZonesLoading(false));
  }, [api]);

  useEffect(() => {
    api.returns.listSeller().then(data => { setSellerReturns(Array.isArray(data) ? data : []); setReturnsLoaded(true); }).catch(() => {});
    api.orders.list().then(data => { setOrders(Array.isArray(data) ? data : []); setOrdersLoaded(true); }).catch(() => {});
  }, []);

  useFocusEffect(useCallback(() => { loadShipping(); }, [loadShipping]));

  const orderStatuses = orders.map(o => dbStatusToOrderStatus(o.status));
  const pendingCount = orderStatuses.filter(s => s === 'new' || s === 'processing').length;
  const inTransitCount = orderStatuses.filter(s => s === 'shipped').length;
  const deliveredCount = orderStatuses.filter(s => s === 'delivered').length;
  const activeShipments = orders
    .map(o => ({ row: o, status: dbStatusToOrderStatus(o.status) }))
    .filter(({ row, status }) => !!row.trackingNumber && (status === 'ready_to_ship' || status === 'shipped'))
    .slice(0, 10);

  function shipmentBadge(status: string) {
    if (status === 'Delivered') return 'success';
    if (status === 'In transit') return 'gold';
    return 'default';
  }

  // Monochrome (item 108): return states are neutral badges; the label carries the meaning.
  function returnBadge(_status: string) {
    return 'default';
  }

  async function approveReturnFromList(r: any) {
    setApprovingReturnId(r.id);
    setReturnRowError(null);
    try {
      const updated = await api.returns.updateStatus(r.id, { status: 'approved' });
      setSellerReturns(prev => prev.map(row => (row.id === r.id ? { ...row, ...updated } : row)));
      if (updated?.status === 'refunded') hapticSuccess();
      setReturnToast(quickApproveMessage(updated, formatCents));
    } catch (err) {
      setReturnRowError({ id: r.id, message: apiErrorMessage(err, 'Couldn’t approve this return. Check your connection and try again.') });
    } finally {
      setApprovingReturnId(null);
    }
  }

  useEffect(() => {
    if (!returnToast) return;
    const timer = setTimeout(() => setReturnToast(null), 2500);
    return () => clearTimeout(timer);
  }, [returnToast]);

  // ── Ship-from country ────────────────────────────────────────────────────

  async function saveShipFrom() {
    const code = shipFromDraft.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(code)) {
      Alert.alert('Invalid country', 'Enter a 2-letter country code, like US, GB, or CA.');
      return;
    }
    setSavingShipFrom(true);
    try {
      await api.shippingZones.updateSettings(code);
      setShipFromCountry(code);
      setShipFromEditing(false);
    } catch {
      Alert.alert('Couldn’t save', 'Check your connection and try again.');
    } finally {
      setSavingShipFrom(false);
    }
  }

  // ── Zone editor ───────────────────────────────────────────────────────────

  function openNewZone(zoneType: ZoneType = 'country') {
    setZoneForm(emptyZoneForm(zoneType));
    setZoneSheetVisible(true);
  }

  function openEditZone(zone: ShippingZone) {
    setZoneForm({
      id: zone.id,
      name: zone.name,
      zoneType: zone.zoneType,
      countriesText: (zone.countries ?? []).join(', '),
      pricingModel: zone.pricingModel,
      flatRate: (zone.flatRateCents / 100).toFixed(2),
      freeAbove: zone.freeAboveCents != null ? (zone.freeAboveCents / 100).toFixed(2) : '',
      processingDays: String(zone.processingDays ?? 2),
      carrierLabel: zone.carrierLabel ?? '',
      shipsInternationally: zone.shipsInternationally,
      dutiesHandling: zone.dutiesHandling,
      weightTiers: zone.weightTiers?.length
        ? zone.weightTiers.map(t => ({ ...t }))
        : [{ minWeightGrams: 0, maxWeightGrams: null, rateCents: 0 }],
    });
    setZoneSheetVisible(true);
  }

  function updateTier(index: number, patch: Partial<WeightTier>) {
    setZoneForm(f => ({
      ...f,
      weightTiers: f.weightTiers.map((t, i) => (i === index ? { ...t, ...patch } : t)),
    }));
  }

  function addTier() {
    setZoneForm(f => {
      const last = f.weightTiers[f.weightTiers.length - 1];
      const nextMin = last?.maxWeightGrams != null ? last.maxWeightGrams + 1 : (last?.minWeightGrams ?? 0) + 500;
      return { ...f, weightTiers: [...f.weightTiers, { minWeightGrams: nextMin, maxWeightGrams: null, rateCents: 0 }] };
    });
  }

  function removeTier(index: number) {
    setZoneForm(f => ({ ...f, weightTiers: f.weightTiers.filter((_, i) => i !== index) }));
  }

  async function handleSaveZone() {
    const name = zoneForm.name.trim();
    if (!name) return Alert.alert('Name required', 'Give this zone a name.');

    const countries = zoneForm.zoneType === 'country'
      ? zoneForm.countriesText.split(',').map(c => c.trim().toUpperCase()).filter(c => /^[A-Z]{2}$/.test(c))
      : [];
    if (zoneForm.zoneType === 'country' && countries.length === 0) {
      return Alert.alert('Countries required', 'Enter at least one 2-letter country code, separated by commas (e.g. CA, MX).');
    }

    // sanitizePriceInput keeps a trailing "." ("5."), which parseDecimalToCents rejects.
    const flatRateCents = parseDecimalToCents(zoneForm.flatRate.replace(/\.$/, '') || '0');
    if (flatRateCents == null) return Alert.alert('Invalid rate', 'Enter a valid flat rate, like 4.99.');

    const freeAboveCents = zoneForm.freeAbove.trim() ? parseDecimalToCents(zoneForm.freeAbove.replace(/\.$/, '')) : null;
    if (zoneForm.freeAbove.trim() && freeAboveCents == null) {
      return Alert.alert('Invalid threshold', 'Enter a valid free-shipping threshold, like 75.00.');
    }

    const processingDays = parseInt(zoneForm.processingDays, 10);
    if (!Number.isInteger(processingDays) || processingDays < 0) {
      return Alert.alert('Invalid processing time', 'Enter a whole number of business days.');
    }

    let tiersPayload: WeightTier[] = [];
    if (zoneForm.pricingModel === 'weight_tiered') {
      for (const t of zoneForm.weightTiers) {
        if (!Number.isInteger(t.minWeightGrams) || t.minWeightGrams < 0 || !Number.isInteger(t.rateCents) || t.rateCents < 0
          || (t.maxWeightGrams != null && t.maxWeightGrams < t.minWeightGrams)) {
          return Alert.alert('Invalid tier', 'Each weight tier needs a valid starting weight and rate.');
        }
      }
      tiersPayload = zoneForm.weightTiers;
    }

    setZoneSaving(true);
    try {
      const payload = {
        name,
        zoneType: zoneForm.zoneType,
        countries,
        pricingModel: zoneForm.pricingModel,
        flatRateCents,
        freeAboveCents,
        processingDays,
        carrierLabel: zoneForm.carrierLabel.trim() || null,
        shipsInternationally: zoneForm.zoneType === 'domestic' ? true : zoneForm.shipsInternationally,
        dutiesHandling: zoneForm.dutiesHandling,
      };
      let saved: ShippingZone;
      if (zoneForm.id) {
        saved = await completeSetupTaskAfter('shipping_rates', () => api.shippingZones.update(zoneForm.id!, payload));
      } else {
        saved = await completeSetupTaskAfter('shipping_rates', () => api.shippingZones.create(payload));
        // If a follow-up call below fails, a retry must update this zone, not create a duplicate.
        const createdId = saved.id;
        setZoneForm(f => ({ ...f, id: createdId }));
        setZones(prev => (prev.some(z => z.id === createdId) ? prev : [...prev, { ...saved, weightTiers: [] }]));
      }
      if (zoneForm.pricingModel === 'calculated' && shipFromPostalDraft.trim().toUpperCase() !== shipFromPostal) {
        const postalRes = await api.shippingZones.updateShipFromPostalCode(shipFromPostalDraft.trim());
        setShipFromPostal(postalRes?.shipFromPostalCode ?? '');
      }
      if (zoneForm.pricingModel === 'weight_tiered') {
        const tierRes = await api.shippingZones.setWeightTiers(saved.id, tiersPayload);
        saved = { ...saved, weightTiers: tierRes?.weightTiers ?? tiersPayload };
      } else {
        saved = { ...saved, weightTiers: [] };
      }
      setZones(prev => {
        const exists = prev.some(z => z.id === saved.id);
        return exists ? prev.map(z => (z.id === saved.id ? saved : z)) : [...prev, saved];
      });
      setZoneSheetVisible(false);
    } catch {
      Alert.alert('Couldn’t save this zone', 'Check your connection and try again.');
    } finally {
      setZoneSaving(false);
    }
  }

  function handleDeleteZone(zone: ShippingZone) {
    Alert.alert('Delete zone', `Remove "${zone.name}"? This can’t be undone.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete', style: 'destructive', onPress: async () => {
          try {
            await api.shippingZones.delete(zone.id);
            setZones(prev => prev.filter(z => z.id !== zone.id));
          } catch {
            Alert.alert('Couldn’t delete', 'Check your connection and try again.');
          }
        },
      },
    ]);
  }

  async function toggleZoneActive(zone: ShippingZone) {
    const next = !zone.active;
    setZones(prev => prev.map(z => (z.id === zone.id ? { ...z, active: next } : z)));
    try {
      await api.shippingZones.update(zone.id, { active: next });
    } catch {
      setZones(prev => prev.map(z => (z.id === zone.id ? { ...z, active: !next } : z)));
      Alert.alert('Couldn’t update', 'Check your connection and try again.');
    }
  }

  // ── Packaging presets ────────────────────────────────────────────────────

  function openNewPreset() {
    setPresetForm({ id: null, name: '', weightOz: '', lengthIn: '', widthIn: '', heightIn: '' });
    setPresetSheetVisible(true);
  }

  function openEditPreset(preset: PackagePreset) {
    setPresetForm({
      id: preset.id, name: preset.name, weightOz: String(preset.weightOz),
      lengthIn: preset.lengthIn, widthIn: preset.widthIn, heightIn: preset.heightIn,
    });
    setPresetSheetVisible(true);
  }

  async function handleSavePreset() {
    const name = presetForm.name.trim();
    if (!name) return Alert.alert('Name required', 'Give this package a name, like "Small box".');
    const weightOz = Number(presetForm.weightOz);
    const lengthIn = Number(presetForm.lengthIn);
    const widthIn = Number(presetForm.widthIn);
    const heightIn = Number(presetForm.heightIn);
    if (![weightOz, lengthIn, widthIn, heightIn].every(n => Number.isFinite(n) && n > 0)) {
      return Alert.alert('Invalid dimensions', 'Enter positive numbers for weight and all three dimensions.');
    }
    setPresetSaving(true);
    try {
      const body = { name, weightOz, lengthIn, widthIn, heightIn };
      const res = presetForm.id
        ? await api.packagePresets.update(presetForm.id, body)
        : await api.packagePresets.create(body);
      const preset: PackagePreset | undefined = res?.preset;
      if (!preset?.id) throw new Error('The server did not return the saved package.');
      setPresets(prev => {
        const exists = prev.some(p => p.id === preset.id);
        return exists ? prev.map(p => (p.id === preset.id ? preset : p)) : [...prev, preset];
      });
      setPresetSheetVisible(false);
    } catch (err: any) {
      Alert.alert('Couldn’t save this package', friendlyError(err, 'Check your connection and try again.'));
    } finally {
      setPresetSaving(false);
    }
  }

  function handleDeletePreset(preset: PackagePreset) {
    Alert.alert('Delete package', `Remove "${preset.name}"?`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete', style: 'destructive', onPress: async () => {
          try {
            await api.packagePresets.remove(preset.id);
            setPresets(prev => prev.filter(p => p.id !== preset.id));
          } catch (err: any) {
            Alert.alert('Couldn’t delete', friendlyError(err, 'Check your connection and try again.'));
          }
        },
      },
    ]);
  }

  const activeZones = [...zones].filter(z => z.active).sort((a, b) => {
    const rank = (t: ZoneType) => (t === 'domestic' ? 0 : t === 'country' ? 1 : 2);
    return rank(a.zoneType) - rank(b.zoneType) || a.sortOrder - b.sortOrder;
  });

  return (
    <View style={[styles.container, { backgroundColor: 'transparent' }]}>
      <ScreenHeader title="Shipping & fulfillment" onBack={leaveSetupDestination} />
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingTop: 16, paddingBottom: tabBarInset + SP.md, paddingHorizontal: 20 }}
        showsVerticalScrollIndicator={false}
      >

      {/* Stats */}
      <View style={styles.statsRow}>
        {[
          // Monochrome values (black/white/silver palette) — the label, not a
          // per-tile accent colour, says what each count is.
          { label: 'Pending', value: ordersLoaded ? String(pendingCount) : '—', color: colors.foreground },
          { label: 'In transit', value: ordersLoaded ? String(inTransitCount) : '—', color: colors.foreground },
          { label: 'Delivered', value: ordersLoaded ? String(deliveredCount) : '—', color: colors.foreground },
          { label: 'Returns', value: returnsLoaded ? String(sellerReturns.length) : '—', color: colors.foreground },
        ].map((s) => (
          <View key={s.label} style={[styles.stat, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.statVal, { color: colors.foreground }]}>{s.value}</Text>
            <Text style={[styles.statLabel, { color: colors.mutedForeground }]}>{s.label}</Text>
          </View>
        ))}
      </View>

      {/* Shipments */}
      <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Active shipments</Text>
      {activeShipments.length === 0 ? (
        <View style={[styles.section, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <View style={styles.emptySection}>
            <Icon name="truck" size={20} color={colors.mutedForeground} />
            <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>No active shipments</Text>
            <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>Buy a label on an order to start tracking.</Text>
          </View>
        </View>
      ) : activeShipments.map(({ row, status }) => (
        <View key={row.id} style={[styles.shipCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <View style={styles.shipHeader}>
            <View>
              <Text style={[styles.shipId, { color: colors.primary }]}>{row.orderNumber ?? row.id}</Text>
              <Text style={[styles.shipCustomer, { color: colors.foreground }]}>{row.customerName ?? 'Customer'}</Text>
              <Text style={[styles.shipCarrier, { color: colors.mutedForeground }]}>
                {row.carrier ?? 'Carrier'}{row.trackingNumber ? ` · ${row.trackingNumber}` : ''}
              </Text>
            </View>
            <Badge label={shipmentStatusLabel(status)} variant={shipmentBadge(shipmentStatusLabel(status)) as any} />
          </View>
          <View style={[styles.progressBar, { backgroundColor: colors.secondary }]}>
            <View style={[styles.progressFill, {
              width: `${shipmentProgress(status)}%`,
              backgroundColor: shipmentProgress(status) === 100 ? colors.success : colors.primary,
            }]} />
          </View>
          <View style={styles.shipSteps}>
            {['Order', 'Label', 'Pickup', 'Transit', 'Delivered'].map((step, i) => {
              const stepPct = (i / 4) * 100;
              const active = shipmentProgress(status) >= stepPct;
              return (
                <View key={step} style={styles.stepItem}>
                  <View style={[styles.stepDot, { backgroundColor: active ? colors.primary : colors.secondary }]} />
                  <Text style={[styles.stepLabel, { color: active ? colors.primary : colors.mutedForeground }]}>{step}</Text>
                </View>
              );
            })}
          </View>
        </View>
      ))}

      {/* Returns */}
      <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Returns & exchanges</Text>
      <View style={[styles.section, { backgroundColor: colors.card, borderColor: colors.border }]}>
        {sellerReturns.length === 0 ? (
          <View style={styles.emptySection}>
            <Icon name="rotate-ccw" size={20} color={colors.mutedForeground} />
            <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>No return requests</Text>
          </View>
        ) : (
          sellerReturns.map((r, i) => (
            <View key={r.id} style={i > 0 && { borderTopWidth: 1, borderTopColor: colors.border }}>
            {/* Item 108: rows read the API's camelCase fields (they read
                r.buyer_id, so every row said "Buyer —") and open the return. */}
            <TouchableOpacity
              style={styles.returnRow}
              onPress={() => router.push(`/return-detail?returnId=${encodeURIComponent(r.id)}` as never)}
              activeOpacity={0.8}
              accessibilityRole="button"
              accessibilityLabel={`Return for order ${r.orderNumber ?? ''} from ${r.buyerName ?? 'buyer'}. Open to review`}
            >
              <View style={styles.returnInfo}>
                <Text style={[styles.returnId, { color: colors.mutedForeground }]}>
                  #{r.orderNumber ?? '—'} · {r.buyerName ?? 'Buyer'}
                </Text>
                <Text style={[styles.returnItem, { color: colors.foreground }]}>{returnReasonLabel(String(r.reason ?? 'other'))}</Text>
                {r.notes ? <Text style={[styles.returnReason, { color: colors.mutedForeground }]} numberOfLines={2}>{r.notes}</Text> : null}
              </View>
              <Badge label={returnStatusLabel(r.status as ReturnStatusKey)} variant={returnBadge(r.status) as any} />
              <Icon name="chevron-right" size={16} color={colors.mutedForeground} />
            </TouchableOpacity>
            {r.status === 'pending' ? (
              // One-tap decision (Shopify returns): Approve refunds in full; Decline asks for the reason.
              <View style={styles.returnActions}>
                {returnRowError?.id === r.id ? (
                  <Text style={[styles.returnReason, { color: colors.foreground }]} accessibilityRole="alert">{returnRowError?.message}</Text>
                ) : null}
                <View style={styles.returnActionRow}>
                  <View style={styles.returnActionCell}>
                  <Button
                    label="Decline"
                    variant="secondary"
                    size="small"
                    fullWidth
                    disabled={approvingReturnId !== null}
                    onPress={() => router.push(`/return-detail?returnId=${encodeURIComponent(r.id)}&decline=1` as never)}
                    accessibilityLabel={`Decline return for order ${r.orderNumber ?? ''}`}
                    testID={`return-row-decline-${r.id}`}
                  />
                  </View>
                  <View style={styles.returnActionCell}>
                  <Button
                    label="Approve"
                    variant="primary"
                    size="small"
                    fullWidth
                    loading={approvingReturnId === r.id}
                    disabled={approvingReturnId !== null}
                    onPress={() => { void approveReturnFromList(r); }}
                    accessibilityLabel={`Approve and refund the return for order ${r.orderNumber ?? ''}`}
                    testID={`return-row-approve-${r.id}`}
                  />
                  </View>
                </View>
              </View>
            ) : null}
            </View>
          ))
        )}
      </View>

      {setupLoadError && !zonesLoading ? (
        <View style={[styles.section, { backgroundColor: colors.card, borderColor: colors.border, marginBottom: 24 }]}>
          <ErrorState
            message="Couldn't load your shipping setup"
            onRetry={loadShipping}
          />
          <Text style={[styles.emptyText, { color: colors.mutedForeground, textAlign: 'center', paddingHorizontal: 16, paddingBottom: 16 }]}>
            {setupLoadError} Your zones, rates and packages have not been changed.
          </Text>
        </View>
      ) : (<>
      {/* Ship-from country */}
      <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Ship from</Text>
      <View style={[styles.section, { backgroundColor: colors.card, borderColor: colors.border, padding: 14 }]}>
        <View style={styles.shipFromRow}>
          <View style={{ flex: 1 }}>
            <Text style={[styles.rowLabelStrong, { color: colors.foreground }]}>Home country</Text>
            <Text style={[styles.rateSub, { color: colors.mutedForeground }]}>
              Used to decide which zone is "Domestic" for your buyers.
            </Text>
          </View>
          {shipFromEditing ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <TextInput returnKeyType="done"
                value={shipFromDraft}
                onChangeText={t => setShipFromDraft(t.toUpperCase())}
                autoCapitalize="characters"
                maxLength={2}
                placeholder="US"
                placeholderTextColor={colors.mutedForeground}
                style={[styles.countryInput, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]}
              />
              <TouchableOpacity
                accessibilityRole="button"
                accessibilityLabel="Cancel"
                onPress={() => { setShipFromDraft(shipFromCountry); setShipFromEditing(false); }}
                disabled={savingShipFrom}
                hitSlop={8}
                style={[styles.smallBtn, { borderWidth: 1, borderColor: colors.border }]}
              >
                <Icon name="x" size={14} color={colors.foreground} />
              </TouchableOpacity>
              <TouchableOpacity accessibilityRole="button" accessibilityLabel="Save" onPress={saveShipFrom} disabled={savingShipFrom} style={[styles.smallBtn, { backgroundColor: colors.primary }]}>
                {savingShipFrom ? <ActivityIndicator size="small" color={colors.primaryForeground} /> : <Icon name="check" size={14} color={colors.primaryForeground} />}
              </TouchableOpacity>
            </View>
          ) : (
            <TouchableOpacity
              onPress={() => { setShipFromDraft(shipFromCountry); setShipFromEditing(true); }}
              style={[styles.countryPill, { borderColor: colors.border }]}
              accessibilityRole="button"
              accessibilityLabel={`Home country ${shipFromCountry}. Edit`}
            >
              <Text style={[styles.countryPillText, { color: colors.foreground }]}>{shipFromCountry}</Text>
              <Icon name="edit-2" size={12} color={colors.mutedForeground} />
            </TouchableOpacity>
          )}
        </View>
      </View>

      {/* Shipping Zones */}
      <View style={styles.sectionTitleRow}>
        <Text style={[styles.sectionTitle, { color: colors.foreground, marginBottom: 0 }]}>Shipping zones</Text>
        <TouchableOpacity
          onPress={() => openNewZone('country')}
          activeOpacity={0.75}
          style={[styles.addRateBtn, { backgroundColor: colors.primary + '18', borderColor: colors.primary }]}
        >
          <Icon name="plus" size={14} color={colors.primary} />
          <Text style={[styles.addRateBtnText, { color: colors.primary }]}>Add zone</Text>
        </TouchableOpacity>
      </View>
      <Text style={[styles.sectionSubtitle, { color: colors.mutedForeground }]}>
        Domestic, individual countries, and a rest-of-world catch-all — each with its own rate, free-shipping threshold, and processing time.
      </Text>

      {zonesLoading ? (
        <SkeletonBlock width="100%" height={136} radius={14} style={{ marginBottom: 24 }} />
      ) : zonesFailed && zones.length === 0 ? (
        <RetryRow label="Couldn’t load your shipping zones" onRetry={loadShipping} style={{ marginBottom: 24 }} />
      ) : zones.length === 0 ? (
        <View style={[styles.section, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <View style={styles.emptySection}>
            <Icon name="globe" size={20} color={colors.mutedForeground} />
            <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>No shipping zones yet</Text>
            <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>Add a domestic zone to start, then a rest-of-world zone for everywhere else.</Text>
          </View>
        </View>
      ) : (
        zones.slice().sort((a, b) => a.sortOrder - b.sortOrder).map((zone) => (
          <View key={zone.id} style={[styles.zoneCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <View style={styles.zoneHeader}>
              <View style={{ flex: 1 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <Text style={[styles.zoneName, { color: zone.active ? colors.foreground : TEXT_DISABLED }]}>{zone.name}</Text>
                  <Badge label={ZONE_TYPE_LABEL[zone.zoneType]} variant="default" />
                  {!zone.active && <Badge label="Inactive" variant="default" />}
                </View>
                {zone.zoneType === 'country' && zone.countries.length > 0 && (
                  <Text style={[styles.rateSub, { color: zone.active ? colors.mutedForeground : TEXT_DISABLED, marginTop: 4 }]}>
                    {zone.countries.join(', ')}
                  </Text>
                )}
              </View>
              <Text style={[styles.rateAmount, { color: zone.active ? colors.foreground : TEXT_DISABLED }]}>{zoneRateSummary(zone)}</Text>
            </View>

            <View style={styles.zoneMetaRow}>
              {zone.freeAboveCents != null && (
                <Text style={[styles.zoneMetaText, { color: zone.active ? colors.mutedForeground : TEXT_DISABLED }]}>
                  Free above {formatCents(zone.freeAboveCents)}
                </Text>
              )}
              <Text style={[styles.zoneMetaText, { color: zone.active ? colors.mutedForeground : TEXT_DISABLED }]}>
                {zone.processingDays} business day{zone.processingDays === 1 ? '' : 's'} to ship
              </Text>
              {zone.carrierLabel && (
                <Text style={[styles.zoneMetaText, { color: zone.active ? colors.mutedForeground : TEXT_DISABLED }]}>{zone.carrierLabel}</Text>
              )}
            </View>

            {zone.zoneType !== 'domestic' && (
              <Text style={[styles.zoneMetaText, { color: zone.active ? colors.mutedForeground : TEXT_DISABLED, marginTop: 2 }]}>
                {zone.shipsInternationally
                  ? `Ships internationally · ${zone.dutiesHandling === 'ddp' ? 'Duties prepaid (DDP)' : 'Buyer pays duties on delivery (DAP)'}`
                  : 'Does not ship to this zone'}
              </Text>
            )}

            <View style={styles.zoneActions}>
              <TouchableOpacity onPress={() => toggleZoneActive(zone)} style={[styles.zoneActionBtn, { borderColor: colors.border }]}>
                <Icon name={zone.active ? 'eye-off' : 'eye'} size={13} color={colors.foreground} />
                <Text style={[styles.zoneActionText, { color: colors.foreground }]}>{zone.active ? 'Deactivate' : 'Activate'}</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => openEditZone(zone)} style={[styles.zoneActionBtn, { borderColor: colors.border }]}>
                <Icon name="edit-2" size={13} color={colors.foreground} />
                <Text style={[styles.zoneActionText, { color: colors.foreground }]}>Edit</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => handleDeleteZone(zone)} style={[styles.zoneActionBtn, { borderColor: colors.border }]}>
                <Icon name="trash-2" size={13} color={colors.destructive} />
                <Text style={[styles.zoneActionText, { color: colors.destructive }]}>Delete</Text>
              </TouchableOpacity>
            </View>
          </View>
        ))
      )}

      {/* Rendered rates summary table */}
      {activeZones.length > 0 && (
        <>
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Rates summary</Text>
          <View style={[styles.section, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <View style={[styles.tableRow, styles.tableHeaderRow, { borderBottomColor: colors.border }]}>
              <Text style={[styles.tableHeaderText, { color: colors.mutedForeground, flex: 1.3 }]}>Zone</Text>
              <Text style={[styles.tableHeaderText, { color: colors.mutedForeground, flex: 1 }]}>Rate</Text>
              <Text style={[styles.tableHeaderText, { color: colors.mutedForeground, flex: 1 }]}>Free above</Text>
              <Text style={[styles.tableHeaderText, { color: colors.mutedForeground, flex: 0.9 }]}>Ships in</Text>
            </View>
            {activeZones.map((zone, i) => (
              <View key={zone.id} style={[styles.tableRow, i > 0 && { borderTopWidth: 1, borderTopColor: colors.border }]}>
                <Text style={[styles.tableCellText, { color: colors.foreground, flex: 1.3 }]} numberOfLines={1}>{zone.name}</Text>
                <Text style={[styles.tableCellText, { color: colors.foreground, flex: 1 }]}>{zoneRateSummary(zone)}</Text>
                <Text style={[styles.tableCellText, { color: colors.mutedForeground, flex: 1 }]}>
                  {zone.freeAboveCents != null ? formatCents(zone.freeAboveCents) : '—'}
                </Text>
                <Text style={[styles.tableCellText, { color: colors.mutedForeground, flex: 0.9 }]}>{zone.processingDays}d</Text>
              </View>
            ))}
          </View>
        </>
      )}

      {/* Legacy flat rate, shown read-only once zones exist */}
      {zones.length > 0 && legacyRates.length > 0 && (
        <>
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Legacy flat rate</Text>
          <View style={[styles.section, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <View style={styles.emptySection}>
              <Icon name="info" size={16} color={colors.mutedForeground} />
              <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>
                Your shipping zones above are now used at checkout instead of this old flat rate.
              </Text>
            </View>
          </View>
        </>
      )}

      {/* Packaging presets */}
      <View style={styles.sectionTitleRow}>
        <Text style={[styles.sectionTitle, { color: colors.foreground, marginBottom: 0 }]}>Packaging presets</Text>
        <TouchableOpacity
          onPress={openNewPreset}
          activeOpacity={0.75}
          style={[styles.addRateBtn, { backgroundColor: colors.primary + '18', borderColor: colors.primary }]}
        >
          <Icon name="plus" size={14} color={colors.primary} />
          <Text style={[styles.addRateBtnText, { color: colors.primary }]}>Add package</Text>
        </TouchableOpacity>
      </View>
      <Text style={[styles.sectionSubtitle, { color: colors.mutedForeground }]}>
        Saved box sizes you can reuse when buying a label or setting a product's default package.
      </Text>
      <View style={[styles.section, { backgroundColor: colors.card, borderColor: colors.border, marginBottom: 24 }]}>
        {presets.length === 0 ? (
          <View style={styles.emptySection}>
            <Icon name={presetsError ? 'alert-circle' : 'package'} size={20} color={presetsError ? colors.destructive : colors.mutedForeground} />
            <Text style={[styles.emptyText, { color: presetsError ? colors.destructive : colors.mutedForeground }]}>
              {presetsError ? `Couldn’t load saved packages. ${presetsError}` : 'No saved packages yet'}
            </Text>
          </View>
        ) : (
          presets.map((preset, i) => (
            <View key={preset.id} style={[styles.presetRow, i > 0 && { borderTopWidth: 1, borderTopColor: colors.border }]}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.rateName, { color: colors.foreground }]}>{preset.name}</Text>
                <Text style={[styles.rateSub, { color: colors.mutedForeground }]}>
                  {preset.lengthIn}″ × {preset.widthIn}″ × {preset.heightIn}″ · {preset.weightOz} oz
                </Text>
              </View>
              <TouchableOpacity accessibilityRole="button" accessibilityLabel="Edit package" onPress={() => openEditPreset(preset)} style={styles.presetIconBtn}>
                <Icon name="edit-2" size={14} color={colors.mutedForeground} />
              </TouchableOpacity>
              <TouchableOpacity accessibilityRole="button" accessibilityLabel="Delete package" onPress={() => handleDeletePreset(preset)} style={styles.presetIconBtn}>
                <Icon name="trash-2" size={14} color={colors.destructive} />
              </TouchableOpacity>
            </View>
          ))
        )}
      </View>
      </>)}
    </ScrollView>

    <Snackbar visible={!!returnToast} message={returnToast ?? ''} onDismiss={() => setReturnToast(null)} />

    {/* ── Zone editor sheet ────────────────────────────────────────────────── */}
    {/* A real Modal, so the scrim covers the floating tab bar too and it
        can't be tapped while the sheet is open. */}
    <Modal visible={zoneSheetVisible} transparent animationType="fade" statusBarTranslucent onRequestClose={() => setZoneSheetVisible(false)}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.sheetBackdrop}>
        <TouchableOpacity accessibilityRole="button" accessibilityLabel="Close" style={StyleSheet.absoluteFill} activeOpacity={1} onPress={() => setZoneSheetVisible(false)} />
        <ScrollView
          style={[styles.sheetScroll, { backgroundColor: colors.card, borderColor: colors.border }]}
          contentContainerStyle={{ padding: SP.md, paddingBottom: insets.bottom + 20 }}
          keyboardShouldPersistTaps="handled"
        >
          <Text style={[styles.sheetTitle, { color: colors.foreground }]}>{zoneForm.id ? 'Edit zone' : 'Add shipping zone'}</Text>

          <Text style={[styles.sheetLabel, { color: colors.mutedForeground }]}>Zone type</Text>
          <View style={styles.segmentRow}>
            {(['domestic', 'country', 'rest_of_world'] as ZoneType[]).map(t => (
              <TouchableOpacity
                key={t}
                onPress={() => setZoneForm(f => ({ ...f, zoneType: t, shipsInternationally: t !== 'domestic', pricingModel: t === 'domestic' && f.pricingModel === 'calculated' ? 'flat' : f.pricingModel }))}
                style={[styles.segment, { borderColor: colors.border }, zoneForm.zoneType === t && { backgroundColor: colors.primary, borderColor: colors.primary }]}
              >
                <Text style={[styles.segmentText, { color: zoneForm.zoneType === t ? colors.primaryForeground : colors.foreground }]}>
                  {ZONE_TYPE_LABEL[t]}
                </Text>
              </TouchableOpacity>
            ))}
          </View>

          <Text style={[styles.sheetLabel, { color: colors.mutedForeground }]}>Name</Text>
          <TextInput returnKeyType="done"
            value={zoneForm.name}
            onChangeText={t => setZoneForm(f => ({ ...f, name: t }))}
            placeholder="e.g. Canada, EU, Domestic"
            placeholderTextColor={colors.mutedForeground}
            style={[styles.sheetInput, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]}
          />

          {zoneForm.zoneType === 'country' && (
            <>
              <Text style={[styles.sheetLabel, { color: colors.mutedForeground }]}>Countries (comma-separated ISO codes)</Text>
              <TextInput returnKeyType="done"
                value={zoneForm.countriesText}
                onChangeText={t => setZoneForm(f => ({ ...f, countriesText: t }))}
                placeholder="CA, MX"
                autoCapitalize="characters"
                placeholderTextColor={colors.mutedForeground}
                style={[styles.sheetInput, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]}
              />
            </>
          )}

          <Text style={[styles.sheetLabel, { color: colors.mutedForeground }]}>Pricing</Text>
          <View style={styles.segmentRow}>
            {([
              'flat', 'weight_tiered',
              ...(liveRatesAvailable && zoneForm.zoneType !== 'domestic' ? ['calculated'] : []),
            ] as PricingModel[]).map(m => (
              <TouchableOpacity
                key={m}
                onPress={() => setZoneForm(f => ({ ...f, pricingModel: m }))}
                style={[styles.segment, { borderColor: colors.border }, zoneForm.pricingModel === m && { backgroundColor: colors.primary, borderColor: colors.primary }]}
              >
                <Text style={[styles.segmentText, { color: zoneForm.pricingModel === m ? colors.primaryForeground : colors.foreground }]}>
                  {m === 'flat' ? 'Flat rate' : m === 'calculated' ? 'Calculated' : 'Weight-based'}
                </Text>
              </TouchableOpacity>
            ))}
          </View>

          {zoneForm.pricingModel !== 'weight_tiered' ? (
            <>
              {zoneForm.pricingModel === 'calculated' && (
                <>
                  <Text style={[styles.rateSub, { color: colors.mutedForeground, marginTop: 4 }]}>
                    Buyers pay the carrier’s live rate to their address. The fallback rate applies when a live rate isn’t available.
                  </Text>
                  <Text style={[styles.sheetLabel, { color: colors.mutedForeground }]}>Ship-from ZIP / postal code</Text>
                  <TextInput
                    value={shipFromPostalDraft}
                    onChangeText={setShipFromPostalDraft}
                    placeholder="10001"
                    autoCapitalize="characters"
                    placeholderTextColor={colors.mutedForeground}
                    style={[styles.sheetInput, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]}
                    testID="zone-ship-from-postal"
                  />
                </>
              )}
              <Text style={[styles.sheetLabel, { color: colors.mutedForeground }]}>{zoneForm.pricingModel === 'calculated' ? 'Fallback flat rate' : 'Flat rate'}</Text>
              <TextInput
                returnKeyType="done"
                value={displayPriceInput(zoneForm.flatRate)}
                onChangeText={t => setZoneForm(f => ({ ...f, flatRate: sanitizePriceInput(t) }))}
                placeholder="$5.99"
                keyboardType="decimal-pad"
                placeholderTextColor={colors.mutedForeground}
                style={[styles.sheetInput, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]}
              />
            </>
          ) : (
            <View style={{ marginTop: 4 }}>
              {zoneForm.weightTiers.map((tier, i) => (
                <View key={i} style={[styles.tierRow, { borderColor: colors.border }]}>
                  <View style={styles.tierField}>
                    <Text style={[styles.tierLabel, { color: colors.mutedForeground }]}>Min (g)</Text>
                    <TextInput returnKeyType="done"
                      value={String(tier.minWeightGrams)}
                      onChangeText={t => updateTier(i, { minWeightGrams: parseInt(t, 10) || 0 })}
                      keyboardType="number-pad"
                      style={[styles.tierInput, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]}
                    />
                  </View>
                  <View style={styles.tierField}>
                    <Text style={[styles.tierLabel, { color: colors.mutedForeground }]}>Max (g)</Text>
                    <TextInput returnKeyType="done"
                      value={tier.maxWeightGrams != null ? String(tier.maxWeightGrams) : ''}
                      onChangeText={t => updateTier(i, { maxWeightGrams: t.trim() ? (parseInt(t, 10) || 0) : null })}
                      placeholder="∞"
                      placeholderTextColor={colors.mutedForeground}
                      keyboardType="number-pad"
                      style={[styles.tierInput, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]}
                    />
                  </View>
                  <View style={styles.tierField}>
                    <Text style={[styles.tierLabel, { color: colors.mutedForeground }]}>Rate</Text>
                    <TextInput returnKeyType="done"
                      // What you type stays as typed while this field has focus
                      // ("5" used to snap to "5.00" on the first keystroke);
                      // it shows as cents again once you leave it.
                      value={tierRateDraft?.index === i ? displayPriceInput(tierRateDraft.text) : (tier.rateCents ? (tier.rateCents / 100).toFixed(2) : '')}
                      onChangeText={t => {
                        const raw = sanitizePriceInput(t);
                        setTierRateDraft({ index: i, text: raw });
                        updateTier(i, { rateCents: parseDecimalToCents(raw.replace(/\.$/, '') || '0') ?? 0 });
                      }}
                      onBlur={() => setTierRateDraft(null)}
                      placeholder="$0.00"
                      placeholderTextColor={colors.mutedForeground}
                      keyboardType="decimal-pad"
                      style={[styles.tierInput, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]}
                    />
                  </View>
                  <TouchableOpacity accessibilityRole="button" accessibilityLabel="Remove tier" onPress={() => removeTier(i)} disabled={zoneForm.weightTiers.length <= 1} style={styles.tierRemoveBtn}>
                    <Icon name="x" size={16} color={zoneForm.weightTiers.length <= 1 ? colors.border : colors.destructive} />
                  </TouchableOpacity>
                </View>
              ))}
              <TouchableOpacity onPress={addTier} style={[styles.addTierBtn, { borderColor: colors.border }]}>
                <Icon name="plus" size={13} color={colors.foreground} />
                <Text style={[styles.zoneActionText, { color: colors.foreground }]}>Add tier</Text>
              </TouchableOpacity>
            </View>
          )}

          <Text style={[styles.sheetLabel, { color: colors.mutedForeground }]}>Free shipping above (optional)</Text>
          <TextInput returnKeyType="done"
            value={displayPriceInput(zoneForm.freeAbove)}
            onChangeText={t => setZoneForm(f => ({ ...f, freeAbove: sanitizePriceInput(t) }))}
            placeholder="$75.00"
            keyboardType="decimal-pad"
            placeholderTextColor={colors.mutedForeground}
            style={[styles.sheetInput, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]}
          />

          <Text style={[styles.sheetLabel, { color: colors.mutedForeground }]}>Processing time (business days)</Text>
          <TextInput returnKeyType="done"
            value={zoneForm.processingDays}
            onChangeText={t => setZoneForm(f => ({ ...f, processingDays: t.replace(/[^0-9]/g, '') }))}
            placeholder="2"
            keyboardType="number-pad"
            placeholderTextColor={colors.mutedForeground}
            style={[styles.sheetInput, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]}
          />

          <Text style={[styles.sheetLabel, { color: colors.mutedForeground }]}>Carrier / service (label only)</Text>
          <TextInput returnKeyType="done"
            value={zoneForm.carrierLabel}
            onChangeText={t => setZoneForm(f => ({ ...f, carrierLabel: t }))}
            placeholder="e.g. USPS Priority"
            placeholderTextColor={colors.mutedForeground}
            style={[styles.sheetInput, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]}
          />
          <View style={styles.chipRow}>
            {CARRIER_SUGGESTIONS.map(c => (
              <TouchableOpacity
                key={c}
                onPress={() => setZoneForm(f => ({ ...f, carrierLabel: c }))}
                style={[styles.suggestionChip, { borderColor: colors.border }]}
              >
                <Text style={[styles.suggestionChipText, { color: colors.foreground }]}>{c}</Text>
              </TouchableOpacity>
            ))}
          </View>

          {zoneForm.zoneType !== 'domestic' && (
            <>
              <View style={styles.switchRow}>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.rowLabelStrong, { color: colors.foreground }]}>Ships internationally</Text>
                  <Text style={[styles.rateSub, { color: colors.mutedForeground }]}>Turn off if you don’t ship to this zone at all.</Text>
                </View>
                <HapticSwitch
                  value={zoneForm.shipsInternationally}
                  onValueChange={v => setZoneForm(f => ({ ...f, shipsInternationally: v }))}
                />
              </View>

              {zoneForm.shipsInternationally && (
                <>
                  <Text style={[styles.sheetLabel, { color: colors.mutedForeground }]}>Duties & customs</Text>
                  <View style={styles.segmentRow}>
                    {(['dap', 'ddp'] as Duties[]).map(d => (
                      <TouchableOpacity
                        key={d}
                        onPress={() => setZoneForm(f => ({ ...f, dutiesHandling: d }))}
                        style={[styles.segment, { borderColor: colors.border }, zoneForm.dutiesHandling === d && { backgroundColor: colors.primary, borderColor: colors.primary }]}
                      >
                        <Text style={[styles.segmentText, { color: zoneForm.dutiesHandling === d ? colors.primaryForeground : colors.foreground }]}>
                          {d === 'dap' ? 'Buyer pays (DAP)' : 'Prepaid (DDP)'}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                  <Text style={[styles.rateSub, { color: colors.mutedForeground, marginTop: 4 }]}>
                    {dutiesAtCheckout
                      ? 'DAP: the buyer pays duties/customs on delivery. DDP: duties and import taxes are calculated and charged at checkout, then added to your payout.'
                      : 'DAP: the buyer pays duties/customs on delivery. DDP: duties are prepaid at checkout. Informational only — no live customs calculation.'}
                  </Text>
                </>
              )}
            </>
          )}

          <View style={styles.sheetActions}>
            <TouchableOpacity onPress={() => setZoneSheetVisible(false)} style={[styles.sheetBtn, { borderColor: colors.border }]}>
              <Text style={[styles.sheetBtnText, { color: colors.foreground }]}>Cancel</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={handleSaveZone}
              disabled={zoneSaving}
              style={[styles.sheetBtn, { backgroundColor: colors.primary, borderColor: colors.primary }]}
            >
              <Text style={[styles.sheetBtnText, { color: colors.primaryForeground }]}>{zoneSaving ? 'Saving…' : 'Save zone'}</Text>
            </TouchableOpacity>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </Modal>

    {/* ── Packaging preset sheet ───────────────────────────────────────────── */}
    <Modal visible={presetSheetVisible} transparent animationType="fade" statusBarTranslucent onRequestClose={() => setPresetSheetVisible(false)}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.sheetBackdrop}>
        <TouchableOpacity accessibilityRole="button" accessibilityLabel="Close" style={StyleSheet.absoluteFill} activeOpacity={1} onPress={() => setPresetSheetVisible(false)} />
        <View style={[styles.sheet, { backgroundColor: colors.card, borderColor: colors.border, paddingBottom: insets.bottom + 20 }]}>
          <Text style={[styles.sheetTitle, { color: colors.foreground }]}>{presetForm.id ? 'Edit package' : 'Add package preset'}</Text>
          <Text style={[styles.sheetLabel, { color: colors.mutedForeground }]}>Name</Text>
          <TextInput returnKeyType="done"
            value={presetForm.name}
            onChangeText={t => setPresetForm(f => ({ ...f, name: t }))}
            placeholder="Small box"
            placeholderTextColor={colors.mutedForeground}
            style={[styles.sheetInput, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]}
          />
          <View style={styles.dimsRow}>
            {(['lengthIn', 'widthIn', 'heightIn'] as const).map((key, i) => (
              <View key={key} style={{ flex: 1 }}>
                <Text style={[styles.sheetLabel, { color: colors.mutedForeground }]}>{['L', 'W', 'H'][i]} (in)</Text>
                <TextInput returnKeyType="done"
                  value={presetForm[key]}
                  onChangeText={t => setPresetForm(f => ({ ...f, [key]: t }))}
                  placeholder="0"
                  keyboardType="decimal-pad"
                  placeholderTextColor={colors.mutedForeground}
                  style={[styles.sheetInput, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]}
                />
              </View>
            ))}
          </View>
          <Text style={[styles.sheetLabel, { color: colors.mutedForeground }]}>Weight (oz)</Text>
          <TextInput returnKeyType="done"
            value={presetForm.weightOz}
            onChangeText={t => setPresetForm(f => ({ ...f, weightOz: t }))}
            placeholder="8"
            keyboardType="decimal-pad"
            placeholderTextColor={colors.mutedForeground}
            style={[styles.sheetInput, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]}
          />
          <View style={styles.sheetActions}>
            <TouchableOpacity onPress={() => setPresetSheetVisible(false)} style={[styles.sheetBtn, { borderColor: colors.border }]}>
              <Text style={[styles.sheetBtnText, { color: colors.foreground }]}>Cancel</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={handleSavePreset}
              disabled={presetSaving}
              style={[styles.sheetBtn, { backgroundColor: colors.primary, borderColor: colors.primary }]}
            >
              <Text style={[styles.sheetBtnText, { color: colors.primaryForeground }]}>{presetSaving ? 'Saving…' : 'Save package'}</Text>
            </TouchableOpacity>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  sheetBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.5)', // theme-exempt: modal scrim over the whole screen
    justifyContent: 'flex-end',
  },
  sheet: {
    borderTopLeftRadius: RADIUS.xl,
    borderTopRightRadius: RADIUS.xl,
    borderWidth: 1,
    padding: SP.md,
    gap: SP.xs,
  },
  sheetScroll: {
    maxHeight: '86%',
    borderTopLeftRadius: RADIUS.xl,
    borderTopRightRadius: RADIUS.xl,
    borderWidth: 1,
  },
  sheetTitle: { fontSize: FS.lg, fontFamily: FONT.bold, marginBottom: SP.sm },
  sheetLabel: { fontSize: FS.xs, fontFamily: FONT.medium, marginTop: SP.sm },
  sheetInput: {
    borderWidth: 1,
    borderRadius: RADIUS.md,
    paddingHorizontal: SP.sm,
    paddingVertical: 12,
    fontSize: FS.md,
    marginTop: 4,
  },
  sheetActions: { flexDirection: 'row', gap: SP.sm, marginTop: SP.md },
  sheetBtn: {
    flex: 1,
    borderWidth: 1,
    borderRadius: RADIUS.md,
    paddingVertical: 14,
    alignItems: 'center',
  },
  sheetBtnText: { fontSize: FS.md, fontFamily: FONT.semibold },
  back: { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 20 },
  backText: { fontSize: 15, fontFamily: FONT.medium },
  pageTitle: { fontSize: 28, fontFamily: FONT.bold, marginBottom: 4 },
  pageSubtitle: { fontSize: 13, fontFamily: FONT.regular, marginBottom: 20 },
  statsRow: { flexDirection: 'row', gap: 6, marginBottom: 16 },
  stat: { flex: 1, borderRadius: 12, padding: 12, borderWidth: 1, alignItems: 'center', gap: 3 },
  statVal: { fontSize: 17, fontFamily: FONT.bold },
  statLabel: { fontSize: FS.xs, fontFamily: FONT.regular },
  actionsRow: { flexDirection: 'row', gap: 8, marginBottom: 24 },
  action: { flex: 1, borderRadius: 12, padding: 12, borderWidth: 1, alignItems: 'center', gap: 6 },
  actionLabel: { fontSize: FS.xs, fontFamily: FONT.medium },
  sectionTitle: { fontSize: 17, fontFamily: FONT.semibold, marginBottom: 12 },
  // Follows a sectionTitleRow (heading + "Add" pill, centred on one row);
  // the row's own marginBottom gives the description clear space below the
  // pill instead of the old negative margin that pulled it up under it.
  sectionSubtitle: { fontSize: 12, fontFamily: FONT.regular, marginBottom: 12, lineHeight: 16 },
  sectionTitleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: SP.sm, minHeight: 32, marginBottom: SP.sm },
  addRateBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, borderRadius: 8, borderWidth: 1, paddingHorizontal: 10, paddingVertical: 5 },
  addRateBtnText: { fontSize: 12, fontFamily: FONT.semibold },
  section: { borderRadius: 12, borderWidth: 1, marginBottom: 24 },
  emptySection: { flexDirection: 'row', alignItems: 'center', gap: 8, padding: 16, flexWrap: 'wrap' },
  emptyText: { fontSize: 13, fontFamily: FONT.regular },
  shipCard: { borderRadius: 12, borderWidth: 1, padding: 16, marginBottom: 10 },
  shipHeader: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 12 },
  shipId: { fontSize: 12, fontFamily: FONT.bold },
  shipCustomer: { fontSize: 15, fontFamily: FONT.semibold, marginTop: 2 },
  shipCarrier: { fontSize: 12, fontFamily: FONT.regular, marginTop: 2 },
  progressBar: { height: 4, borderRadius: 2, overflow: 'hidden', marginBottom: 10 },
  progressFill: { height: '100%', borderRadius: 2 },
  shipSteps: { flexDirection: 'row', justifyContent: 'space-between' },
  stepItem: { alignItems: 'center', gap: 4 },
  stepDot: { width: 8, height: 8, borderRadius: 4 },
  stepLabel: { fontSize: FS.xs, fontFamily: FONT.medium },
  returnRow: { flexDirection: 'row', alignItems: 'center', padding: 14, gap: 12 },
  returnActions: { paddingHorizontal: 14, paddingBottom: 14, gap: 8 },
  returnActionRow: { flexDirection: 'row', gap: 8 },
  returnActionCell: { flex: 1 },
  returnInfo: { flex: 1, gap: 2 },
  returnId: { fontSize: 11, fontFamily: FONT.bold },
  returnItem: { fontSize: 13, fontFamily: FONT.medium },
  returnReason: { fontSize: 11, fontFamily: FONT.regular },
  rateName: { fontSize: 13, fontFamily: FONT.semibold },
  rateSub: { fontSize: 11, fontFamily: FONT.regular },
  rateAmount: { fontVariant: ['tabular-nums'],  fontSize: 15, fontFamily: FONT.bold },
  shipFromRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  rowLabelStrong: { fontSize: 13, fontFamily: FONT.semibold },
  countryPill: { flexDirection: 'row', alignItems: 'center', gap: 6, borderWidth: 1, borderRadius: radius.sm, paddingHorizontal: 12, paddingVertical: 8 },
  countryPillText: { fontSize: 13, fontFamily: FONT.bold },
  countryInput: { borderWidth: 1, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8, width: 60, fontSize: 13, fontFamily: FONT.bold, textAlign: 'center' },
  smallBtn: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  zoneCard: { borderRadius: 12, borderWidth: 1, padding: 14, marginBottom: 10 },
  zoneHeader: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 },
  zoneName: { fontSize: 15, fontFamily: FONT.semibold },
  zoneMetaRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: 8 },
  zoneMetaText: { fontSize: 11, fontFamily: FONT.regular },
  zoneActions: { flexDirection: 'row', gap: 8, marginTop: 12 },
  zoneActionBtn: { flexDirection: 'row', alignItems: 'center', gap: 5, borderWidth: 1, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 7 },
  zoneActionText: { fontSize: 12, fontFamily: FONT.semibold },
  tableRow: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, paddingVertical: 12 },
  tableHeaderRow: { borderBottomWidth: 1 },
  tableHeaderText: { fontSize: 11, fontFamily: FONT.semibold },
  tableCellText: { fontSize: 12, fontFamily: FONT.medium },
  presetRow: { flexDirection: 'row', alignItems: 'center', padding: 14, gap: 8 },
  presetIconBtn: { padding: 6 },
  segmentRow: { flexDirection: 'row', gap: 6, marginTop: 6, flexWrap: 'wrap' },
  segment: { borderWidth: 1, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8 },
  segmentText: { fontSize: 12, fontFamily: FONT.semibold },
  tierRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 6, marginTop: 8, borderBottomWidth: 1, paddingBottom: 8 },
  tierField: { flex: 1 },
  tierLabel: { fontSize: 11, fontFamily: FONT.medium, marginBottom: 4 },
  tierInput: { borderWidth: 1, borderRadius: 8, paddingHorizontal: 8, paddingVertical: 8, fontSize: 12 },
  tierRemoveBtn: { padding: 8 },
  addTierBtn: { flexDirection: 'row', alignItems: 'center', gap: 5, borderWidth: 1, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8, marginTop: 8, alignSelf: 'flex-start' },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 8 },
  suggestionChip: { borderWidth: 1, borderRadius: radius.sm, paddingHorizontal: 10, paddingVertical: 5 },
  suggestionChipText: { fontSize: 11, fontFamily: FONT.medium },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: SP.sm },
  dimsRow: { flexDirection: 'row', gap: 8 },
  warehouseCard: { borderRadius: 12, borderWidth: 1, padding: 16, marginBottom: 10 },
  warehouseHeader: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 12 },
  warehouseName: { fontSize: 15, fontFamily: FONT.semibold },
  warehouseLoc: { fontSize: 12, fontFamily: FONT.regular, marginTop: 2 },
  warehouseStock: { fontSize: 15, fontFamily: FONT.semibold },
  capacityBar: { height: 6, borderRadius: 3, overflow: 'hidden', marginBottom: 6 },
  capacityFill: { height: '100%', borderRadius: 3 },
  capacityLabel: { fontSize: 11, fontFamily: FONT.regular },
});

/**
 * Brandthread Orders Service — AsyncStorage-backed local persistence.
 * All writes persist across restarts. Seller and buyer orders both start
 * empty; no demo/sample data is ever seeded for a real account.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { serviceRequest } from '@/lib/serviceConfig';
import { centsAtPercent, formatCents } from '@/lib/money';
import { escapeCsvCell } from '@/lib/csvExport';
import { isSellerDevPreview, isBuyerDevPreview, isPreviewDemoMode } from '@/lib/devPreview';
import { mapDelivery } from '@/lib/deliveryGuarantee';
import {
  Order, OrderLineItem, OrderCustomer, OrderAddress, PaymentSummary,
  HeldFundsRecord, PayoutMilestone, Fulfillment, FulfillmentGroup,
  Shipment, ShippingLabel, TrackingEvent, OrderTimelineEvent, OrderNote,
  Cancellation, ReturnRequest, ReturnItem, ReturnInspection,
  Dispute, DisputeEvidence, RiskFlag, BuyerOrderView,
  OrderStatus, PaymentStatus, FulfillmentStatus, FulfillmentType,
  ReturnStatus, ReturnReason, DisputeStatus, DisputeType,
  TrackingStatus, CancellationReason, OrderFilterKey, OrderSortKey,
  ShippingRate, PAYOUT_MILESTONES,
} from './orderTypes';

// ─── Storage keys (scoped by user ID so two accounts never share storage) ─────

/** Legacy, unscoped keys from before per-account scoping. Migrated once into
 *  the first user to initialize the service on a given device, then removed
 *  so they can never leak into a different account afterward. */
const LEGACY_ORDERS_KEY = 'orders:v1';
const LEGACY_BUYER_ORDERS_KEY = 'buyer_orders:v1';

/** Set by initOrderService() after sign-in. Falls back to 'anon' so the
 *  service is safe to call before the user ID is available. */
let _orderUserId = 'anon';

/** Call once after Clerk resolves the current user ID (and again on sign-out
 *  with null, or when the signed-in user changes) so a different account
 *  never reads/writes the previous account's cached orders. */
export function initOrderService(userId: string | null): void {
  const newUserId = userId ?? 'anon';
  if (newUserId === _orderUserId) return;
  _orderUserId = newUserId;
  _initialized = false;
  _orders = [];
  _buyerOrders = [];
}

function orderKeys(uid = _orderUserId) {
  return {
    orders:   `orders:${uid}:v1`,
    migrated: `orders:migration_v2_scoped:${uid}`,
  };
}

// ─── Utilities ────────────────────────────────────────────────────────────────

function uid(): string { return Math.random().toString(36).slice(2, 11); }
function now(): string { return new Date().toISOString(); }
function daysFromNow(n: number): string {
  const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString();
}
function daysAgo(n: number): string {
  const d = new Date(); d.setDate(d.getDate() - n); return d.toISOString();
}

function fmtDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

// ─── Demo data ────────────────────────────────────────────────────────────────

function makeMilestones(completedKeys: string[]): PayoutMilestone[] {
  return PAYOUT_MILESTONES.map(m => ({
    key: m.key,
    label: m.label,
    isRequired: m.isRequired,
    completedAt: completedKeys.includes(m.key) ? daysAgo(1) : undefined,
  }));
}

function makeAddress(name: string): OrderAddress {
  return { name, line1: '123 Main St', city: 'Los Angeles', state: 'CA', zip: '90001', country: 'US', phone: '+13105550001' };
}

function makeCustomer(id: string, name: string, email: string, orders: number, lifetimeValueCents: number): OrderCustomer {
  const initials = name.split(' ').map(w => w[0]).join('').toUpperCase().slice(0, 2);
  return {
    id, name, email, phone: '+13105550001', initials,
    totalOrders: orders, lifetimeValueCents, tags: [],
    shippingAddress: makeAddress(name),
    billingAddress: makeAddress(name),
  };
}

function makePayment(totalCents: number, held = true): PaymentSummary {
  const subtotalCents = centsAtPercent(totalCents, 90);
  const shippingTotalCents = totalCents - subtotalCents;
  const platformFeeCents = centsAtPercent(totalCents, 3);
  const amountHeldCents = held ? centsAtPercent(totalCents, 20) : 0;
  const sellerAllocationCents = totalCents - platformFeeCents - amountHeldCents;
  return {
    subtotalCents, discountTotalCents: 0, shippingTotalCents, taxTotalCents: 0,
    totalCents, amountPaidCents: totalCents, amountRefundedCents: 0,
    amountHeldCents,
    amountPendingCents: held ? sellerAllocationCents : 0,
    sellerAllocationCents, manufacturerAllocationCents: 0,
    shippingLabelAllocationCents: shippingTotalCents, platformFeeCents,
    payoutStatus: held ? 'held' : 'available',
  };
}

function makeHeld(orderId: string, totalReceivedCents: number, completedKeys: string[]): HeldFundsRecord {
  const currentlyHeldCents = centsAtPercent(totalReceivedCents, 20);
  return {
    id: 'hf_' + uid(), orderId,
    status: completedKeys.includes('delivered') ? 'partially_released' : 'held',
    totalReceivedCents,
    currentlyHeldCents,
    manufacturerReservedCents: 0,
    shippingReservedCents: centsAtPercent(totalReceivedCents, 5),
    platformFeeCents: centsAtPercent(totalReceivedCents, 3),
    sellerPendingCents: centsAtPercent(totalReceivedCents, 72),
    sellerReleasedCents: completedKeys.includes('delivered') ? centsAtPercent(totalReceivedCents, 50) : 0,
    milestones: makeMilestones(completedKeys),
    expectedReleaseDate: daysFromNow(7),
    createdAt: daysAgo(3), updatedAt: now(),
  };
}

// ─── In-memory store ──────────────────────────────────────────────────────────

let _initialized = false;
let _orders: Order[] = [];
let _buyerOrders: BuyerOrderView[] = [];

/** Move data written before per-account scoping existed into the first
 *  account that initializes on this device, then delete the legacy keys so
 *  they can never be picked up by a second account later. */
async function migrateLegacyOrders(uid: string, k: ReturnType<typeof orderKeys>): Promise<void> {
  const already = await AsyncStorage.getItem(k.migrated).catch(() => null);
  if (already) return;
  try {
    const [existingScoped, legacyOrders, legacyBuyerOrders] = await Promise.all([
      AsyncStorage.getItem(k.orders),
      AsyncStorage.getItem(LEGACY_ORDERS_KEY),
      AsyncStorage.getItem(LEGACY_BUYER_ORDERS_KEY),
    ]);
    if (!existingScoped && legacyOrders) {
      await AsyncStorage.setItem(k.orders, legacyOrders);
    }
    if (legacyBuyerOrders) {
      const existingScopedBuyer = await AsyncStorage.getItem(buyerOrdersCacheKey(uid));
      if (!existingScopedBuyer) await AsyncStorage.setItem(buyerOrdersCacheKey(uid), legacyBuyerOrders);
    }
    await AsyncStorage.multiRemove([LEGACY_ORDERS_KEY, LEGACY_BUYER_ORDERS_KEY]);
  } catch { /* non-fatal — worst case the legacy data is left in place */ }
  await AsyncStorage.setItem(k.migrated, '1').catch(() => {});
}

async function ensureInitialized() {
  if (_initialized) return;
  const uid = _orderUserId;
  const k = orderKeys(uid);
  await migrateLegacyOrders(uid, k);
  // An init() call (account switch) may have landed while the migration was
  // in flight. Never hydrate a different account's data into the active one.
  if (_orderUserId !== uid) return;
  try {
    const [[, raw], [, rawBuyer]] = await AsyncStorage.multiGet([k.orders, buyerOrdersCacheKey(uid)]);
    _orders = raw ? JSON.parse(raw) : [];
    _buyerOrders = rawBuyer ? JSON.parse(rawBuyer) : [];
    if (!raw) await AsyncStorage.setItem(k.orders, JSON.stringify([]));
  } catch {
    _orders = [];
    _buyerOrders = [];
  }
  if (_orderUserId === uid) _initialized = true;
}

async function persistOrders() {
  await AsyncStorage.setItem(orderKeys().orders, JSON.stringify(_orders));
}

function addTimeline(order: Order, type: OrderTimelineEvent['type'], message: string, customerVisible = false) {
  order.timeline.push({ id: 'tl_' + uid(), type, message, isCustomerVisible: customerVisible, isSystemEvent: true, isSellerNote: false, createdAt: now() });
}

// ─── Public API — Seller ──────────────────────────────────────────────────────

export async function getOrders(): Promise<Order[]> {
  await ensureInitialized();
  return [..._orders];
}

export async function getOrder(id: string): Promise<Order | undefined> {
  await ensureInitialized();
  return _orders.find(o => o.id === id);
}

export async function searchOrders(query: string): Promise<Order[]> {
  await ensureInitialized();
  const q = query.toLowerCase().trim();
  if (!q) return [..._orders];
  return _orders.filter(o =>
    o.orderNumber.toLowerCase().includes(q) ||
    o.customer.name.toLowerCase().includes(q) ||
    o.customer.email.toLowerCase().includes(q) ||
    o.lineItems.some(li => li.productName.toLowerCase().includes(q) || (li.sku ?? '').toLowerCase().includes(q)) ||
    o.shipments.some(s => (s.trackingNumber ?? '').toLowerCase().includes(q))
  );
}

export function filterOrders(orders: Order[], filter: OrderFilterKey): Order[] {
  switch (filter) {
    case 'all': return orders;
    case 'new': return orders.filter(o => o.status === 'new');
    case 'unfulfilled': return orders.filter(o => o.fulfillmentStatus === 'unfulfilled');
    case 'partially_fulfilled': return orders.filter(o => o.fulfillmentStatus === 'partially_fulfilled');
    case 'processing': return orders.filter(o => o.status === 'processing');
    case 'ready_to_ship': return orders.filter(o => o.status === 'ready_to_ship');
    case 'shipped': return orders.filter(o => o.status === 'shipped');
    case 'delivered': return orders.filter(o => o.status === 'delivered');
    case 'cancelled': return orders.filter(o => o.status === 'cancelled');
    case 'refunded': return orders.filter(o => o.status === 'refunded');
    case 'returned': return orders.filter(o => o.returns.length > 0);
    case 'pre_order': return orders.filter(o => o.isPreOrder);
    case 'manufacturer_fulfilled': return orders.filter(o => o.fulfillmentType === 'manufacturer');
    case 'seller_fulfilled': return orders.filter(o => o.fulfillmentType === 'seller');
    case 'high_risk': return orders.filter(o => o.riskLevel === 'high');
    case 'disputed': return orders.filter(o => o.status === 'disputed');
    default: return orders;
  }
}

export function sortOrders(orders: Order[], sort: OrderSortKey): Order[] {
  const arr = [...orders];
  switch (sort) {
    case 'newest': return arr.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    case 'oldest': return arr.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    case 'highest_value': return arr.sort((a, b) => b.payment.totalCents - a.payment.totalCents);
    case 'lowest_value': return arr.sort((a, b) => a.payment.totalCents - b.payment.totalCents);
    case 'customer_name': return arr.sort((a, b) => a.customer.name.localeCompare(b.customer.name));
    case 'fulfillment_status': return arr.sort((a, b) => a.fulfillmentStatus.localeCompare(b.fulfillmentStatus));
    case 'payment_status': return arr.sort((a, b) => a.paymentStatus.localeCompare(b.paymentStatus));
    default: return arr;
  }
}

export async function markProcessing(orderId: string): Promise<Order | undefined> {
  await ensureInitialized();
  const o = _orders.find(x => x.id === orderId);
  if (!o) return undefined;
  o.status = 'processing';
  addTimeline(o, 'processing_started', 'Order marked as processing');
  o.updatedAt = now();
  await persistOrders();
  return o;
}

export async function markReadyToShip(orderId: string): Promise<Order | undefined> {
  await ensureInitialized();
  const o = _orders.find(x => x.id === orderId);
  if (!o) return undefined;
  o.status = 'ready_to_ship';
  o.fulfillment.isPicked = true;
  o.fulfillment.isPacked = true;
  addTimeline(o, 'status_changed', 'Order marked ready to ship');
  o.updatedAt = now();
  await persistOrders();
  return o;
}

export async function addTracking(orderId: string, carrier: string, trackingNumber: string): Promise<unknown> {
  // Try real API first, fall back to local demo
  try {
    const { api } = await import('@/lib/api');
    return await api.orders.addTracking(orderId, { trackingNumber, carrier });
  } catch (err) {
    // Real orders surface the failure (fulfill-order alerts); only demo writes a local shipment.
    if (!isPreviewDemoMode()) throw err;
    await ensureInitialized();
    const o = _orders.find(x => x.id === orderId);
    if (!o) return undefined;
    const shipment: Shipment = {
      id: 'shp_' + uid(), orderId,
      fulfillmentGroupId: o.fulfillment.groups[0]?.id ?? '',
      carrier, trackingNumber, trackingStatus: 'label_created',
      trackingEvents: [{ id: 'te_' + uid(), status: 'label_created', description: 'Tracking added manually', timestamp: now() }],
      isDemo: true,
    };
    o.shipments.push(shipment);
    addTimeline(o, 'tracking_added', `Tracking added: ${carrier} ${trackingNumber}`, true);
    o.updatedAt = now();
    await persistOrders();
    return o;
  }
}

export async function markShipped(orderId: string): Promise<Order | undefined> {
  await ensureInitialized();
  const o = _orders.find(x => x.id === orderId);
  if (!o) return undefined;
  o.status = 'shipped';
  o.fulfillmentStatus = 'fulfilled';
  o.fulfillment.groups.forEach(g => { g.status = 'fulfilled'; g.updatedAt = now(); });
  if (o.shipments[0]) { o.shipments[0].shippedAt = now(); o.shipments[0].trackingStatus = 'in_transit'; }
  if (o.heldFunds) {
    const m = o.heldFunds.milestones.find(x => x.key === 'product_shipped');
    if (m && !m.completedAt) m.completedAt = now();
  }
  addTimeline(o, 'shipped', 'Order marked as shipped', true);
  o.updatedAt = now();
  await persistOrders();
  return o;
}

export async function markDelivered(orderId: string): Promise<Order | undefined> {
  await ensureInitialized();
  const o = _orders.find(x => x.id === orderId);
  if (!o) return undefined;
  o.status = 'delivered';
  if (o.shipments[0]) { o.shipments[0].deliveredAt = now(); o.shipments[0].trackingStatus = 'delivered'; }
  if (o.heldFunds) {
    ['tracking_verified', 'delivered'].forEach(k => {
      const m = o.heldFunds!.milestones.find(x => x.key === k);
      if (m && !m.completedAt) m.completedAt = now();
    });
  }
  addTimeline(o, 'delivered', 'Order delivered', true);
  o.updatedAt = now();
  await persistOrders();
  return o;
}

export type ParcelSuggestion = { weightLb: number; weightOz: number; weightKnown: boolean; unweightedUnits: number };

/** Total weight of an order's items, from the weights sellers set on products. */
export async function getParcelSuggestion(orderId: string): Promise<ParcelSuggestion> {
  return await serviceRequest(`/api/shipping-labels/${encodeURIComponent(orderId)}/parcel-suggestion`) as ParcelSuggestion;
}

/** Label row returned by the /api/shipping-labels purchase and void endpoints. */
interface ShippingLabelApiRow {
  id: string;
  carrier?: string | null;
  service?: string | null;
  trackingNumber?: string | null;
  labelUrl?: string | null;
  priceCents: number;
  status: ShippingLabel['status'];
  createdAt: string;
}

/** snake_case columns of a raw shipping_labels row (the void endpoint's duplicate replies). */
interface ShippingLabelRawRow {
  tracking_number?: string | null;
  label_url?: string | null;
  price_cents?: number;
  created_at?: string;
}

/** The server refused to quote because the seller has no usable ship-from address. */
export function isShipFromError(err: unknown): err is { code: 'SHIP_FROM_REQUIRED' | 'SHIP_FROM_IS_BUYER' } {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'SHIP_FROM_REQUIRED' || code === 'SHIP_FROM_IS_BUYER';
}

/** Newest active outbound label file for an order, or null when there is none. */
export async function getPrintableLabelUrl(orderId: string): Promise<string | null> {
  const result = await serviceRequest(`/api/shipping-labels/${encodeURIComponent(orderId)}/printable`) as {
    label: { labelUrl: string | null } | null;
  };
  return result?.label?.labelUrl ?? null;
}

export async function getShippingRates(orderId: string, parcel: {
  itemIds?: string[];
  /** Omit to ship from the seller's primary location (Settings → Locations). */
  fromAddress?: OrderAddress;
  weight: string;
  length: string;
  width: string;
  height: string;
}): Promise<ShippingRate[]> {
  const result = await serviceRequest(`/api/shipping-labels/${encodeURIComponent(orderId)}/rates`, {
    method: 'POST',
    body: JSON.stringify(parcel),
  }) as { rates: ShippingRate[] };
  return result.rates;
}

export async function purchaseShippingLabel(
  orderId: string,
  rate: ShippingRate,
  idempotencyKey: string,
  itemIds?: string[],
): Promise<ShippingLabel> {
  const result = await serviceRequest(`/api/shipping-labels/${encodeURIComponent(orderId)}/purchase`, {
    method: 'POST',
    body: JSON.stringify({ rateId: rate.id, priceCents: rate.priceCents, idempotencyKey, ...(itemIds?.length ? { itemIds } : {}) }),
  }) as { label: ShippingLabelApiRow; fundingSource: 'pending_order_funds'; purchasePending?: boolean };
  if (result.purchasePending) {
    throw Object.assign(new Error('The carrier is still processing this label. Try again shortly.'), {
      code: 'LABEL_PURCHASE_PENDING',
    });
  }
  return {
    id: result.label.id,
    orderId,
    carrier: result.label.carrier ?? rate.carrier,
    service: result.label.service ?? rate.service,
    trackingNumber: result.label.trackingNumber ?? '',
    labelUrl: result.label.labelUrl ?? undefined,
    priceCents: result.label.priceCents,
    status: result.label.status,
    isDemo: false,
    fundingSource: result.fundingSource,
    purchasedAt: result.label.createdAt,
  };
}

// ─── Fulfillment wizard: checklist & package presets ───────────────────────────

export interface PackagePreset {
  id: string;
  name: string;
  weightOz: number;
  lengthIn: string;
  widthIn: string;
  heightIn: string;
}

/** Persist the seller's pick/pack checklist state for one order. */
export async function updateFulfillmentChecklist(
  orderId: string,
  body: { isPicked?: boolean; isPacked?: boolean },
): Promise<void> {
  await serviceRequest(`/api/orders/${encodeURIComponent(orderId)}/fulfillment-checklist`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
}

export async function getPackagePresets(): Promise<PackagePreset[]> {
  const result = await serviceRequest('/api/package-presets') as { presets: PackagePreset[] };
  return result.presets ?? [];
}

export async function createPackagePreset(preset: {
  name: string; weightOz: number; lengthIn: number; widthIn: number; heightIn: number;
}): Promise<PackagePreset> {
  const result = await serviceRequest('/api/package-presets', {
    method: 'POST',
    body: JSON.stringify(preset),
  }) as { preset: PackagePreset };
  return result.preset;
}

export async function deletePackagePreset(id: string): Promise<void> {
  await serviceRequest(`/api/package-presets/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function voidShippingLabel(orderId: string, labelId: string): Promise<ShippingLabel> {
  const result = await serviceRequest(
    `/api/shipping-labels/${encodeURIComponent(orderId)}/${encodeURIComponent(labelId)}/void`,
    { method: 'POST', body: JSON.stringify({}) },
  ) as { label: ShippingLabelApiRow & ShippingLabelRawRow; refundPending?: boolean };
  // A repeated void (label already voided / refund already pending) answers
  // with the raw SQL row, whose columns are snake_case.
  const label = result.label;
  return {
    id: label.id,
    orderId,
    carrier: label.carrier ?? '',
    service: label.service ?? '',
    trackingNumber: label.trackingNumber ?? label.tracking_number ?? '',
    labelUrl: label.labelUrl ?? label.label_url ?? undefined,
    priceCents: label.priceCents ?? label.price_cents ?? 0,
    status: label.status,
    isDemo: false,
    fundingSource: 'pending_order_funds',
    refundPending: result.refundPending === true,
    purchasedAt: label.createdAt ?? label.created_at ?? '',
  };
}

export async function voidLabel(orderId: string, labelId: string): Promise<void> {
  await ensureInitialized();
  const o = _orders.find(x => x.id === orderId);
  const label = o?.labels.find(l => l.id === labelId);
  if (label) { label.status = 'voided'; }
  if (o) o.updatedAt = now();
  await persistOrders();
}

export async function cancelOrder(orderId: string, reason: CancellationReason, notes?: string): Promise<Order | undefined> {
  await ensureInitialized();
  const o = _orders.find(x => x.id === orderId);
  if (!o) return undefined;
  const refundAmountCents = o.payment.amountPaidCents - o.payment.amountRefundedCents;
  o.cancellation = { id: 'can_' + uid(), orderId, reason, notes, refundAmountCents, notifyCustomer: true, cancelledAt: now() };
  o.status = 'cancelled';
  addTimeline(o, 'cancelled', `Order cancelled — ${reason.replace(/_/g, ' ')}`, true);
  o.updatedAt = now();
  await persistOrders();
  return o;
}

export async function addOrderNote(orderId: string, content: string, type: OrderNote['type'] = 'internal', isPinned = false): Promise<OrderNote | undefined> {
  await ensureInitialized();
  const o = _orders.find(x => x.id === orderId);
  if (!o) return undefined;
  const note: OrderNote = {
    id: 'note_' + uid(), orderId, type, content, isPinned,
    fileIds: [], authorName: 'Seller', createdAt: now(),
  };
  o.notes.push(note);
  addTimeline(o, 'note_added', `Note added: ${content.slice(0, 60)}`, false);
  o.updatedAt = now();
  await persistOrders();
  return note;
}

// ─── Returns ──────────────────────────────────────────────────────────────────

export async function createReturn(orderId: string, data: {
  items: ReturnItem[];
  customerExplanation: string;
  requestedResolution: ReturnRequest['requestedResolution'];
}): Promise<ReturnRequest | undefined> {
  await ensureInitialized();
  const o = _orders.find(x => x.id === orderId);
  if (!o) return undefined;
  const ret: ReturnRequest = {
    id: 'ret_' + uid(), orderId, orderNumber: o.orderNumber,
    customerId: o.customer.id, customerName: o.customer.name,
    status: 'requested', items: data.items,
    customerExplanation: data.customerExplanation,
    imageUris: [], requestedResolution: data.requestedResolution,
    returnDeadline: daysFromNow(30),
    createdAt: now(), updatedAt: now(),
  };
  o.returns.push(ret);
  addTimeline(o, 'return_requested', `Return requested by ${o.customer.name}`, true);
  o.updatedAt = now();
  await persistOrders();
  return ret;
}

export async function updateReturnStatus(orderId: string, returnId: string, status: ReturnStatus, reason?: string): Promise<void> {
  await ensureInitialized();
  const o = _orders.find(x => x.id === orderId);
  const ret = o?.returns.find(r => r.id === returnId);
  if (!ret) return;
  ret.status = status;
  if (reason) ret.deniedReason = reason;
  ret.updatedAt = now();
  if (o) o.updatedAt = now();
  await persistOrders();
}

// ─── Disputes ─────────────────────────────────────────────────────────────────

export async function createDispute(orderId: string, data: {
  type: DisputeType;
  customerClaim: string;
  amountCents: number;
}): Promise<Dispute | undefined> {
  await ensureInitialized();
  const o = _orders.find(x => x.id === orderId);
  if (!o) return undefined;
  const dispute: Dispute = {
    id: 'disp_' + uid(), orderId, type: data.type,
    status: 'evidence_needed', customerClaim: data.customerClaim,
    amountCents: data.amountCents, evidenceDeadline: daysFromNow(7),
    evidence: [], internalNotes: [], potentialHoldCents: data.amountCents,
    createdAt: now(), updatedAt: now(),
  };
  o.disputes.push(dispute);
  o.status = 'disputed';
  addTimeline(o, 'dispute_opened', `Dispute opened — ${data.type.replace(/_/g, ' ')}`, true);
  o.updatedAt = now();
  await persistOrders();
  return dispute;
}

export async function addDisputeEvidence(orderId: string, disputeId: string, evidence: Omit<DisputeEvidence, 'id' | 'disputeId' | 'submittedAt'>): Promise<void> {
  await ensureInitialized();
  const o = _orders.find(x => x.id === orderId);
  const d = o?.disputes.find(x => x.id === disputeId);
  if (!d) return;
  d.evidence.push({ id: 'ev_' + uid(), disputeId, ...evidence, submittedAt: now() });
  d.status = 'evidence_submitted';
  d.updatedAt = now();
  if (o) o.updatedAt = now();
  await persistOrders();
}

// ─── Pre-order ────────────────────────────────────────────────────────────────

export async function updatePreOrder(orderId: string, update: Partial<Order['preOrder']>): Promise<Order | undefined> {
  await ensureInitialized();
  const o = _orders.find(x => x.id === orderId);
  if (!o || !o.preOrder) return undefined;
  Object.assign(o.preOrder, update);
  const estDate = (update as NonNullable<Order['preOrder']>).estimatedShipDate;
  if (estDate) {
    addTimeline(o, 'production_update', `Estimated ship date updated to ${fmtDate(estDate)}`, false);
  }
  o.updatedAt = now();
  await persistOrders();
  return o;
}

// ─── Stats (for seller home integration) ─────────────────────────────────────

export async function getOrderStats(): Promise<{
  newOrders: number;
  toProcess: number;
  readyToShip: number;
  preOrderUpdates: number;
  returnRequests: number;
  disputes: number;
  total: number;
}> {
  await ensureInitialized();
  const orders = _orders;
  return {
    newOrders: orders.filter(o => o.status === 'new').length,
    toProcess: orders.filter(o => o.status === 'processing').length,
    readyToShip: orders.filter(o => o.status === 'ready_to_ship').length,
    preOrderUpdates: orders.filter(o => o.isPreOrder && o.preOrder?.productionStatus !== 'complete').length,
    returnRequests: orders.flatMap(o => o.returns).filter(r => r.status === 'requested' || r.status === 'under_review').length,
    disputes: orders.filter(o => o.status === 'disputed').length,
    total: orders.length,
  };
}

// ─── Public API — Buyer ───────────────────────────────────────────────────────

// Map DB order status → UI OrderStatus (UI uses a broader set of values).
// `fulfilled` (packed) and `label_purchasing` are pre-shipment states the
// server really uses; they read as ready to ship, never as a new order.
export function mapBuyerOrderStatus(dbStatus: string): OrderStatus {
  switch (dbStatus) {
    case 'pending':       return 'new';
    case 'processing':    return 'processing';
    case 'fulfilled':
    case 'label_purchasing':
    case 'ready_to_ship': return 'ready_to_ship';
    case 'shipped':       return 'shipped';
    case 'delivered':     return 'delivered';
    case 'cancelled':     return 'cancelled';
    case 'refund_pending':
    case 'refunded':      return 'refunded';
    case 'disputed':      return 'disputed';
    default:              return 'new';
  }
}

function mapBuyerFulfillmentStatus(dbStatus: string): FulfillmentStatus {
  switch (dbStatus) {
    case 'shipped':
    case 'delivered': return 'fulfilled';
    case 'cancelled': return 'cancelled';
    default:          return 'unfulfilled';
  }
}

/** Line item of a GET /api/buyer/orders row (only the fields read here). */
export interface BuyerOrderItemApiRow {
  id?: string;
  productId?: unknown;
  productName?: string | null;
  name?: string | null;
  variantLabel?: string | null;
  quantity?: number | null;
  priceCents?: number | null;
  imageUri?: string | null;
  imageUrl?: string | null;
}

/** GET /api/buyer/orders(/:id) row (only the fields read here). */
export interface BuyerOrderApiRow {
  returnWindow?: BuyerOrderView['returnWindow'];
  isGift?: boolean;
  gift?: { to?: string | null; from?: string | null; message?: string | null } | null;
  buyerCancelDeadline?: string | null;
  id: string;
  orderNumber: string;
  ownerId?: string | null;
  sellerDisplayName?: string | null;
  sellerName?: string | null;
  sellerHandle?: string | null;
  sellerLogoUrl?: string | null;
  status?: string | null;
  stripePaymentIntentId?: string | null;
  items?: BuyerOrderItemApiRow[] | null;
  shippingAddress?: {
    name?: string | null;
    line1?: string | null;
    street?: string | null;
    line2?: string | null;
    city?: string | null;
    state?: string | null;
    zip?: string | null;
    country?: string | null;
    phone?: string | null;
  } | null;
  subtotalCents?: number | null;
  shippingCents?: number | null;
  totalCents?: number | null;
  trackingNumber?: string | null;
  carrier?: string | null;
  trackingStatus?: TrackingStatus | null;
  estimatedDelivery?: string | null;
  shippedAt?: string | null;
  paidAt?: string | null;
  cancellationReason?: string | null;
  delivery?: unknown;
  createdAt?: string | null;
  // Read by the buyer order detail screen (app/buyer-order-detail.tsx).
  taxCents?: number | null;
  dutiesCents?: number | null;
  discountAmountCents?: number | null;
  threadCashAppliedCents?: number | null;
  cancellationNotes?: string | null;
  isCustomerVisible?: boolean | null;
  /** orders.refunded_cents (part of the delivery columns every buyer order projection selects). */
  refundedCents?: number | null;
}

/**
 * Accepts the API row, or an untyped record of the same shape (the
 * dev-preview fixtures in lib/previewOrders.ts).
 */
export function mapApiBuyerOrder(raw: BuyerOrderApiRow | Record<string, unknown>): BuyerOrderView {
  const o = raw as BuyerOrderApiRow;
  const address = o.shippingAddress;
  const delivery = mapDelivery(o.delivery);
  return {
    id:                o.id,
    orderNumber:       o.orderNumber,
    returnWindow:      o.returnWindow,
    sellerId:          o.ownerId          ?? '',
    sellerName:        o.sellerDisplayName ?? o.sellerName ?? 'Seller',
    sellerHandle:      o.sellerHandle     ?? `@seller`,
    sellerLogoUri:     o.sellerLogoUrl    ?? undefined,
    status:            mapBuyerOrderStatus(o.status ?? 'pending'),
    paymentStatus:     o.stripePaymentIntentId ? 'paid' : 'pending',
    fulfillmentStatus: mapBuyerFulfillmentStatus(o.status ?? 'pending'),
    lineItems:         (o.items ?? []).map((item: BuyerOrderItemApiRow) => ({
      lineItemId: item.id,
      productName: item.productName ?? item.name ?? '',
      variant:     item.variantLabel ?? '',
      quantity:    item.quantity     ?? 1,
      unitPriceCents: item.priceCents ?? 0,
      imageUri:    item.imageUri ?? item.imageUrl ?? undefined, // order_items rows carry imageUrl (same fallback as buyer-order-detail)
    })),
    shippingAddress: address
      ? {
          name: address.name ?? '',
          line1: address.line1 ?? address.street ?? '',
          line2: address.line2 ?? '',
          city: address.city ?? '',
          state: address.state ?? '',
          zip: address.zip ?? '',
          country: address.country ?? 'US',
          phone: address.phone ?? '',
        }
      : { name: '', line1: '', city: '', state: '', zip: '', country: 'US' },
    payment: {
      subtotalCents: o.subtotalCents ?? 0,
      shippingTotalCents: o.shippingCents ?? 0,
      taxTotalCents: 0,
      totalCents: o.totalCents ?? 0,
    },
    trackingNumber:    o.trackingNumber    ?? undefined,
    trackingCarrier:   o.carrier           ?? undefined,
    trackingStatus:    o.trackingStatus    ?? undefined,
    estimatedDelivery: o.estimatedDelivery ?? undefined,
    shippedAt:         o.shippedAt         ?? undefined,
    paidAt:            o.paidAt            ?? undefined,
    isPreOrder:        delivery?.isPreorder ?? false,
    preOrderEstShipDate: delivery?.promisedShipDate ?? undefined,
    hasReturnRequest: false,
    cancellationReason: o.cancellationReason ?? null,
    delivery,
    ...(typeof o.refundedCents === 'number' && Number.isSafeInteger(o.refundedCents) ? { refundedCents: o.refundedCents } : {}),
    createdAt:          o.createdAt ?? now(),
  };
}

export async function getBuyerOrders(): Promise<BuyerOrderView[]> {
  const result = await getBuyerOrdersWithStatus(null);
  return result.orders;
}

export interface BuyerOrdersLoadResult {
  orders: BuyerOrderView[];
  fromCache: boolean;
  error?: unknown;
}

function buyerOrdersCacheKey(userId: string): string {
  return `buyer_orders:${userId}:v2`;
}

/**
 * Load buyer orders while preserving the last known list when the API is
 * unavailable. Consumers that need to distinguish an empty account from a
 * failed refresh can inspect `error` and `fromCache`.
 */
export async function getBuyerOrdersWithStatus(
  userId: string | null | undefined,
): Promise<BuyerOrdersLoadResult> {
  try {
    const apiOrders = await serviceRequest('/api/buyer/orders') as unknown;
    if (!Array.isArray(apiOrders)) {
      throw new Error('Unexpected buyer orders response');
    }
    const mapped = apiOrders.map(mapApiBuyerOrder);
    if (userId) {
      try {
        await AsyncStorage.setItem(buyerOrdersCacheKey(userId), JSON.stringify(mapped));
      } catch {
        // A persistence failure must not hide a successful server response.
      }
    }
    return {
      orders: [...mapped].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      fromCache: false,
    };
  } catch (error) {
    let cached: BuyerOrderView[] = [];
    if (userId) {
      try {
        const raw = await AsyncStorage.getItem(buyerOrdersCacheKey(userId));
        const parsed = raw ? JSON.parse(raw) : [];
        cached = Array.isArray(parsed) ? parsed : [];
      } catch {
        cached = [];
      }
    }
    return {
      orders: [...cached].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      fromCache: true,
      error,
    };
  }
}

export async function getBuyerOrder(id: string): Promise<BuyerOrderView | undefined> {
  // Try real API first for a single order fetch (skipped in dev-preview,
  // where a made-up preview order id has nothing real to fetch and would
  // only ever 404).
  if (!isSellerDevPreview() && !isBuyerDevPreview()) {
    try {
      const apiOrder = await serviceRequest(`/api/buyer/orders/${encodeURIComponent(id)}`) as BuyerOrderApiRow | null;
      if (apiOrder?.id) {
        const mapped = mapApiBuyerOrder(apiOrder);
        // Update in-memory cache
        const idx = _buyerOrders.findIndex(o => o.id === id);
        if (idx >= 0) _buyerOrders[idx] = mapped; else _buyerOrders.push(mapped);
        return mapped;
      }
    } catch {
      // Fall through to local cache
    }
  }
  await ensureInitialized();
  return _buyerOrders.find(o => o.id === id);
}

export async function exportOrdersCsv(orders: Order[]): Promise<string> {
  const header = 'Order #,Customer,Date,Total,Payment,Fulfillment';
  // Quote every field: "$1,234.00" and names like "Lee, Ana" contain commas.
  const cell = escapeCsvCell;
  const rows = orders.map(o =>
    [o.orderNumber, o.customer.name, o.createdAt.slice(0, 10), formatCents(o.payment.totalCents), o.paymentStatus, o.fulfillmentStatus].map(cell).join(',')
  );
  return [header, ...rows].join('\n');
}

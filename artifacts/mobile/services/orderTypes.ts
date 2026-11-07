/**
 * Brandthread Orders, Fulfillment, Returns, Refunds, Held Funds & Payouts
 * Comprehensive typed models.
 */

// ─── Core enums ───────────────────────────────────────────────────────────────

export type OrderStatus =
  | 'new' | 'processing' | 'ready_to_ship' | 'shipped'
  | 'delivered' | 'cancelled' | 'refunded' | 'disputed';

export type PaymentStatus =
  | 'pending' | 'authorized' | 'paid' | 'partially_refunded'
  | 'refunded' | 'voided' | 'failed';

export type FulfillmentStatus =
  | 'unfulfilled' | 'partially_fulfilled' | 'fulfilled'
  | 'manufacturer_pending' | 'returned' | 'cancelled';

export type FulfillmentType = 'seller' | 'manufacturer' | 'mixed' | 'digital';

export type RiskLevel = 'low' | 'medium' | 'high';

export type ReturnStatus =
  | 'requested' | 'under_review' | 'approved' | 'denied'
  | 'label_issued' | 'in_transit' | 'received' | 'inspected'
  | 'refund_pending' | 'refunded' | 'exchange_completed' | 'closed';

export type ReturnReason =
  | 'wrong_size' | 'wrong_item' | 'damaged' | 'defective'
  | 'not_as_described' | 'changed_mind' | 'late_delivery'
  | 'missing_item' | 'other';

export type RefundStatus = 'processing' | 'completed' | 'failed' | 'cancelled';
export type RefundType = 'full' | 'partial' | 'shipping' | 'item' | 'store_credit';

export type DisputeStatus =
  | 'open' | 'evidence_needed' | 'evidence_submitted'
  | 'under_review' | 'won' | 'lost' | 'closed';

export type DisputeType =
  | 'not_received' | 'not_as_described' | 'unauthorized'
  | 'duplicate_charge' | 'refund_not_received' | 'damaged' | 'other';

export type TrackingStatus =
  | 'label_created' | 'accepted' | 'in_transit'
  | 'out_for_delivery' | 'delivered' | 'exception' | 'returned_to_sender';

export type TimelineEventType =
  | 'order_created' | 'payment_confirmed' | 'risk_review'
  | 'processing_started' | 'manufacturer_assigned' | 'production_update'
  | 'label_purchased' | 'tracking_added' | 'shipped' | 'delivered'
  | 'return_requested' | 'refund_issued' | 'dispute_opened'
  | 'payout_released' | 'note_added' | 'status_changed' | 'cancelled';

export type PayoutMilestoneKey =
  | 'payment_confirmed' | 'manufacturer_deposit' | 'production_started'
  | 'product_shipped' | 'tracking_verified' | 'delivered'
  | 'return_window_complete' | 'dispute_resolved';

export type HeldFundsStatus = 'held' | 'partially_released' | 'released' | 'disputed';

export type CancellationReason =
  | 'customer_request' | 'out_of_stock' | 'production_issue'
  | 'fraud_risk' | 'shipping_restriction' | 'duplicate_order'
  | 'seller_decision' | 'other';

// ─── Address ──────────────────────────────────────────────────────────────────

export interface OrderAddress {
  name: string;
  line1: string;
  line2?: string;
  city: string;
  state: string;
  zip: string;
  country: string;
  phone?: string;
}

// ─── Customer ─────────────────────────────────────────────────────────────────

export interface OrderCustomer {
  id: string;
  /** Buyer's account id (Clerk), when the order came from a signed-in buyer — links to their profile. */
  buyerUserId?: string | null;
  name: string;
  email: string;
  phone?: string;
  initials: string;
  totalOrders: number;
  lifetimeValueCents: number;
  tags: string[];
  shippingAddress: OrderAddress;
  billingAddress: OrderAddress;
}

// ─── Line items ───────────────────────────────────────────────────────────────

export interface OrderLineItem {
  id: string;
  productId: string;
  productName: string;
  variant: string;
  sku?: string;
  imageUri?: string;
  quantity: number;
  unitPriceCents: number;
  discountAmountCents: number;
  taxAmountCents: number;
  totalCents: number;
  fulfillmentSource: FulfillmentType;
  fulfillmentGroupId?: string;
  productionStatus?: string;
  contentTagSource?: string;
  isPreOrder: boolean;
  /** Delivery guarantee (seller detail): this item's own deadline, ISO. */
  deliverBy?: string | null;
  deliveredAt?: string | null;
  trackingNumber?: string | null;
  carrier?: string | null;
  refundedAt?: string | null;
  /** Name of the bundle this line was sold in (seller order detail). */
  bundleName?: string | null;
}

// ─── Shipping ─────────────────────────────────────────────────────────────────

export interface ShippingRate {
  id: string;
  carrier: string;
  service: string;
  priceCents: number;
  estimatedDays: number;
  estimatedDelivery: string;
  trackingIncluded: boolean;
  insuranceIncluded: boolean;
  isRecommended: boolean;
  /** 'shippo' | 'easypost' — the label is bought where the rate came from. */
  provider?: string;
  /** The carrier's retail price, only when the provider published one. */
  retailPriceCents?: number | null;
  /** retailPriceCents − priceCents; null/absent when there is no real retail figure. */
  savingsCents?: number | null;
}

export interface TrackingEvent {
  id: string;
  status: TrackingStatus;
  location?: string;
  description: string;
  timestamp: string;
}

export interface ShippingLabel {
  id: string;
  orderId: string;
  fulfillmentGroupId?: string;
  carrier: string;
  service: string;
  trackingNumber: string;
  labelUrl?: string;
  priceCents: number;
  status: 'purchasing' | 'active' | 'failed' | 'void_pending' | 'voided';
  isDemo: boolean;
  fundingSource?: 'pending_order_funds';
  refundPending?: boolean;
  purchasedAt: string;
}

export interface Shipment {
  id: string;
  orderId: string;
  fulfillmentGroupId: string;
  carrier?: string;
  trackingNumber?: string;
  trackingStatus?: TrackingStatus;
  trackingEvents: TrackingEvent[];
  /** Carrier tracking page (server `trackingUrl`, or built from carrier + number). */
  trackingUrl?: string;
  labelId?: string;
  shippedAt?: string;
  estimatedDelivery?: string;
  deliveredAt?: string;
  isDemo: boolean;
}

// ─── Fulfillment ──────────────────────────────────────────────────────────────

export interface FulfillmentGroup {
  id: string;
  orderId: string;
  type: FulfillmentType;
  status: FulfillmentStatus;
  lineItemIds: string[];
  manufacturerId?: string;
  manufacturerName?: string;
  shipmentId?: string;
  labelId?: string;
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Fulfillment {
  id: string;
  orderId: string;
  groups: FulfillmentGroup[];
  type: FulfillmentType;
  status: FulfillmentStatus;
  // Seller fulfillment checklist state
  isPicked: boolean;
  isPacked: boolean;
  fromAddress?: OrderAddress;
}

// ─── Payment & Held Funds ─────────────────────────────────────────────────────

export interface PayoutMilestone {
  key: PayoutMilestoneKey;
  label: string;
  completedAt?: string;
  isRequired: boolean;
}

export interface HeldFundsRecord {
  id: string;
  orderId: string;
  status: HeldFundsStatus;
  totalReceivedCents: number;
  currentlyHeldCents: number;
  manufacturerReservedCents: number;
  shippingReservedCents: number;
  platformFeeCents: number;
  sellerPendingCents: number;
  sellerReleasedCents: number;
  milestones: PayoutMilestone[];
  holdReason?: string;
  expectedReleaseDate?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentSummary {
  subtotalCents: number;
  discountTotalCents: number;
  /** Bundles applied at checkout; their savings are inside discountTotalCents. */
  bundleLines?: Array<{ bundleId: string; name: string; sets: number; discountCents: number }>;
  shippingTotalCents: number;
  taxTotalCents: number;
  /** Intl #109: DDP duties & import taxes collected at checkout. */
  dutiesCents?: number;
  totalCents: number;
  amountPaidCents: number;
  amountRefundedCents: number;
  amountHeldCents: number;
  amountPendingCents: number;
  sellerAllocationCents: number;
  manufacturerAllocationCents: number;
  shippingLabelAllocationCents: number;
  platformFeeCents: number;
  /** Stripe processing charged to the seller on this order (0 when not recorded). */
  processingFeeCents?: number;
  /** Stored money columns behind the Payment tab's fee breakdown (lib/orderFeeBreakdown). */
  fees?: import('@/lib/orderFeeBreakdown').OrderFeeColumns;
  payoutStatus: 'available' | 'pending' | 'held' | 'paid';
}

// ─── Risk ─────────────────────────────────────────────────────────────────────

export interface RiskFlag {
  id: string;
  type: string;
  label: string;
  severity: 'low' | 'medium' | 'high';
  detail?: string;
}

// ─── Timeline & Notes ─────────────────────────────────────────────────────────

export interface OrderTimelineEvent {
  id: string;
  type: TimelineEventType;
  message: string;
  isCustomerVisible: boolean;
  isSystemEvent: boolean;
  isSellerNote: boolean;
  authorName?: string;
  createdAt: string;
}

export interface OrderNote {
  id: string;
  orderId: string;
  type: 'internal' | 'customer' | 'manufacturer';
  content: string;
  isPinned: boolean;
  fileIds: string[];
  authorName: string;
  createdAt: string;
}

// ─── Cancellation ─────────────────────────────────────────────────────────────

export interface Cancellation {
  id: string;
  orderId: string;
  reason: CancellationReason;
  notes?: string;
  refundAmountCents: number;
  notifyCustomer: boolean;
  cancelledAt: string;
}

// ─── Returns ─────────────────────────────────────────────────────────────────

export interface ReturnItem {
  lineItemId: string;
  productName: string;
  variant: string;
  quantity: number;
  unitPriceCents: number;
  reason: ReturnReason;
}

export interface ReturnInspection {
  id: string;
  returnId: string;
  result: 'pass' | 'fail' | 'partial';
  notes: string;
  imageUris: string[];
  inspectedAt: string;
}

export interface ReturnRequest {
  id: string;
  orderId: string;
  orderNumber: string;
  customerId: string;
  customerName: string;
  status: ReturnStatus;
  items: ReturnItem[];
  customerExplanation: string;
  imageUris: string[];
  requestedResolution: 'refund' | 'exchange' | 'store_credit';
  returnDeadline: string;
  labelId?: string;
  labelPaidBy?: 'seller' | 'customer' | 'manufacturer';
  shipmentId?: string;
  inspection?: ReturnInspection;
  deniedReason?: string;
  refundId?: string;
  createdAt: string;
  updatedAt: string;
}

// ─── Refunds ──────────────────────────────────────────────────────────────────

export interface RefundLineItem {
  lineItemId: string;
  productName: string;
  variant: string;
  quantity: number;
  amountCents: number;
}

export interface Refund {
  id: string;
  orderId: string;
  returnId?: string;
  type: RefundType;
  status: RefundStatus;
  lineItems: RefundLineItem[];
  shippingAmountCents: number;
  taxAmountCents: number;
  totalAmountCents: number;
  reason?: string;
  restockInventory: boolean;
  notifyCustomer: boolean;
  processedAt?: string;
  failedReason?: string;
  createdAt: string;
}

// ─── Disputes ─────────────────────────────────────────────────────────────────

export interface DisputeEvidence {
  id: string;
  disputeId: string;
  type: 'tracking' | 'photo' | 'policy' | 'written_response' | 'other';
  description: string;
  fileUri?: string;
  submittedAt: string;
}

export interface Dispute {
  id: string;
  orderId: string;
  type: DisputeType;
  status: DisputeStatus;
  customerClaim: string;
  amountCents: number;
  evidenceDeadline?: string;
  evidence: DisputeEvidence[];
  internalNotes: string[];
  potentialHoldCents: number;
  createdAt: string;
  updatedAt: string;
}

// ─── Pre-order ────────────────────────────────────────────────────────────────

export interface PreOrderInfo {
  manufacturerId?: string;
  manufacturerName?: string;
  fundingGoalCents?: number;
  unitsOrdered: number;
  estimatedProductionDate?: string;
  estimatedShipDate?: string;
  productionStatus: 'pending' | 'started' | 'delayed' | 'complete';
  customerNotified: boolean;
  delayNoticeCount: number;
}

// ─── Main Order ───────────────────────────────────────────────────────────────

export interface Order {
  id: string;
  orderNumber: string;
  sellerId: string;
  sellerName: string;
  sellerHandle: string;
  source: string;
  salesChannel: string;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  fulfillmentStatus: FulfillmentStatus;
  fulfillmentType: FulfillmentType;
  riskLevel: RiskLevel;
  riskFlags: RiskFlag[];
  /**
   * "Gift this" (checkout): null/absent when the order is not a gift. A gift
   * order's packing slip prints as a gift receipt with prices hidden.
   */
  gift?: { to: string | null; from: string | null; message: string | null } | null;
  /** Seller-only Stripe Radar summary from GET /api/orders/:id (`risk`). */
  sellerRisk?: { level: 'normal' | 'elevated' | 'highest'; score?: number | null; reviewed?: boolean; flags: { code: string; label: string; severity: 'info' | 'medium' | 'high' }[] } | null;
  customer: OrderCustomer;
  lineItems: OrderLineItem[];
  fulfillment: Fulfillment;
  payment: PaymentSummary;
  /**
   * Item 109: how a Thread Cash order pays out to the seller (card +
   * Brandthread's Thread Cash top-up − fees). Absent for orders without
   * Thread Cash. See sellerThreadCashPayout in lib/threadCashCheckout.ts.
   */
  threadCashPayout?: { lines: Array<{ key: string; label: string; cents: number; note?: string }>; payoutCents: number } | null;
  /** Seller money receipt from the recorded fee split (lib/orderReceipt.ts). Absent on rows without it. */
  receipt?: import('@/lib/orderReceipt').OrderReceipt;
  /** Payment timestamp from the order row (drives the "Late" tag, lib/orderLate.ts). */
  paidAt?: string | null;
  heldFunds?: HeldFundsRecord;
  shipments: Shipment[];
  trackingStatus?: TrackingStatus;
  estimatedDelivery?: string;
  labels: ShippingLabel[];
  returns: ReturnRequest[];
  refunds: Refund[];
  disputes: Dispute[];
  timeline: OrderTimelineEvent[];
  notes: OrderNote[];
  cancellation?: Cancellation;
  preOrder?: PreOrderInfo;
  hasUnreadMessage: boolean;
  isPreOrder: boolean;
  isManufacturerFulfilled: boolean;
  currency: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  /**
   * Delivery guarantee (docs/payments/delivery-guarantee.md), seller side.
   * All ISO instants or null; null `deliverBy` = an order from before the
   * guarantee existed (no countdown, no auto-refund).
   */
  deliverBy?: string | null;
  promisedShipDate?: string | null;
  deliveredAt?: string | null;
  autoRefundedAt?: string | null;
  disputePausedAt?: string | null;
  /** Who confirmed delivery; 'seller' only for shipments no carrier can report on. */
  deliveryConfirmedBy?: 'carrier' | 'buyer' | 'seller' | null;
  /** GET /api/orders/:id: shipped with a carrier that can't report delivery, so the seller may mark it delivered. */
  sellerCanMarkDelivered?: boolean;
  /** Present only when this order contains a product linked to the seller's Shopify store (fulfillment via Shopify). */
  shopifyFulfillment?: {
    sentToShopify: boolean;
    shopifyOrderName: string | null;
    fulfilledByPartner: boolean;
  } | null;
}

// ─── Delivery guarantee (buyer) ───────────────────────────────────────────────

export type DeliveryStepKey = 'ordered' | 'preparing' | 'shipped' | 'out_for_delivery' | 'delivered';

export interface DeliveryStep {
  key: DeliveryStepKey;
  label: string;
  state: 'done' | 'current' | 'upcoming';
  at: string | null;
}

export interface DeliveryEvent {
  status: string;
  description: string;
  location: string | null;
  at: string;
}

/** `delivery` on GET /api/buyer/orders[/:id]. */
export interface BuyerDelivery {
  /** ISO instant the order must be delivered by, or null for pre-guarantee orders. */
  deliverBy: string | null;
  isPreorder: boolean;
  promisedShipDate: string | null;
  estimatedDelivery: string | null;
  deliveredAt: string | null;
  deliveryConfirmedBy: 'carrier' | 'buyer' | 'seller' | null;
  steps: DeliveryStep[];
  /** Newest first. */
  events: DeliveryEvent[];
  carrier: string | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
  canConfirmReceipt: boolean;
  disputePaused: boolean;
  autoRefund: null | { refundedCents: number; refundedAt: string; partial: boolean; label: string };
  shipments: { trackingNumber: string; carrier: string | null; trackingStatus: string | null; deliveredAt: string | null; itemIds: string[] }[];
}

// ─── Buyer view ───────────────────────────────────────────────────────────────

export interface BuyerOrderView {
  returnWindow?: { days: number; deadline: string | null; eligible: boolean; reason: string | null };
  /** "Gift this" (checkout): null/absent when the order is not a gift. */
  gift?: { to: string | null; from: string | null; message: string | null } | null;
  id: string;
  orderNumber: string;
  sellerId: string;
  sellerName: string;
  sellerHandle: string;
  /** The seller's brand mark (GET /api/buyer/orders sellerLogoUrl); order cards fall back to it when an item has no photo. */
  sellerLogoUri?: string;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  fulfillmentStatus: FulfillmentStatus;
  lineItems: {
    /** Authoritative order_items id used for return selection. */
    lineItemId?: string;
    /** Product the purchased variant belongs to (null when it was since deleted). */
    productId?: string | null;
    productName: string;
    variant: string;
    quantity: number;
    unitPriceCents: number;
    imageUri?: string;
  }[];
  shippingAddress: OrderAddress;
  payment: Pick<PaymentSummary, 'subtotalCents' | 'shippingTotalCents' | 'taxTotalCents' | 'totalCents'> & {
    /** Item 109 (additive): promo/reward discount on the charge, not counting Thread Cash. */
    discountCents?: number;
    /** Item 109 (additive): Thread Cash that paid part of the order; totalCents is the card charge. */
    threadCashCents?: number;
    /** Intl #109 (additive): DDP duties & import taxes charged at checkout. */
    dutiesCents?: number;
  };
  trackingNumber?: string;
  trackingCarrier?: string;
  trackingStatus?: TrackingStatus;
  estimatedDelivery?: string;
  /** When the order was actually marked shipped (server timestamp), if known. */
  shippedAt?: string;
  /** When payment was captured (orders.paid_at), if known — the "Confirmed" step. */
  paidAt?: string;
  isPreOrder: boolean;
  preOrderEstShipDate?: string;
  hasReturnRequest: boolean;
  cancellationReason?: string | null;
  cancellationNotes?: string | null;
  isCustomerVisible?: boolean;
  /** Delivery guarantee block; absent on responses from before the guarantee shipped. */
  delivery?: BuyerDelivery;
  /** When the buyer's self-cancel closes (seller-set window, item 129); absent on older responses. */
  buyerCancelDeadline?: string | null;
  /** Already refunded on this order (orders.refunded_cents, GET /api/buyer/orders/:id); absent on older responses. */
  refundedCents?: number;
  createdAt: string;
}

// ─── Filter & Sort ────────────────────────────────────────────────────────────

export type OrderFilterKey =
  | 'all' | 'new' | 'unfulfilled' | 'partially_fulfilled' | 'processing'
  | 'ready_to_ship' | 'shipped' | 'delivered' | 'cancelled' | 'refunded'
  | 'returned' | 'pre_order' | 'manufacturer_fulfilled' | 'seller_fulfilled'
  | 'high_risk' | 'disputed';

export type OrderSortKey =
  | 'newest' | 'oldest' | 'highest_value' | 'lowest_value'
  | 'customer_name' | 'fulfillment_status' | 'payment_status';

// ─── Constants ────────────────────────────────────────────────────────────────

export const PAYOUT_MILESTONES: { key: PayoutMilestoneKey; label: string; isRequired: boolean }[] = [
  { key: 'payment_confirmed',      label: 'Payment confirmed',        isRequired: true },
  { key: 'manufacturer_deposit',   label: 'Manufacturer deposit approved', isRequired: false },
  { key: 'production_started',     label: 'Production started',       isRequired: false },
  { key: 'product_shipped',        label: 'Product shipped',          isRequired: true },
  { key: 'tracking_verified',      label: 'Tracking verified',        isRequired: true },
  { key: 'delivered',              label: 'Delivered',                isRequired: true },
  { key: 'return_window_complete', label: 'Return window complete',   isRequired: true },
  { key: 'dispute_resolved',       label: 'Dispute resolved',         isRequired: false },
];

export const RETURN_REASONS: { key: ReturnReason; label: string }[] = [
  { key: 'wrong_size',       label: 'Wrong size' },
  { key: 'wrong_item',       label: 'Wrong item sent' },
  { key: 'damaged',          label: 'Damaged on arrival' },
  { key: 'defective',        label: 'Defective product' },
  { key: 'not_as_described', label: 'Not as described' },
  { key: 'changed_mind',     label: 'Changed mind' },
  { key: 'late_delivery',    label: 'Late delivery' },
  { key: 'missing_item',     label: 'Missing item' },
  { key: 'other',            label: 'Other' },
];

export const CANCELLATION_REASONS: { key: CancellationReason; label: string }[] = [
  { key: 'customer_request',    label: 'Customer request' },
  { key: 'out_of_stock',        label: 'Out of stock' },
  { key: 'production_issue',    label: 'Production issue' },
  { key: 'fraud_risk',          label: 'Fraud risk' },
  { key: 'shipping_restriction', label: 'Shipping restriction' },
  { key: 'duplicate_order',     label: 'Duplicate order' },
  { key: 'seller_decision',     label: 'Seller decision' },
  { key: 'other',               label: 'Other' },
];

export function cancellationReasonLabel(reason: string | null | undefined): string {
  if (!reason) return 'No reason provided';
  // buyer_requested is the server's legacy value for a buyer-initiated
  // cancellation; the shared list contains the seller-facing equivalent.
  if (reason === 'buyer_requested') return 'You requested the cancellation';
  // Set by the delivery-guarantee auto-refund job.
  if (reason === 'not_delivered_in_time') return 'Not delivered in time';
  return CANCELLATION_REASONS.find(item => item.key === reason)?.label
    ?? reason.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

export const DISPUTE_TYPES: { key: DisputeType; label: string }[] = [
  { key: 'not_received',       label: 'Product not received' },
  { key: 'not_as_described',   label: 'Not as described' },
  { key: 'unauthorized',       label: 'Unauthorized payment' },
  { key: 'duplicate_charge',   label: 'Duplicate charge' },
  { key: 'refund_not_received', label: 'Refund not received' },
  { key: 'damaged',            label: 'Damaged product' },
  { key: 'other',              label: 'Other' },
];


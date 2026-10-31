/**
 * Stripe webhook handler — raw body required for signature verification.
 * Mounted at /api/webhooks (before express.json() middleware).
 */
import { assignEditionNumbers } from "../lib/editions";
import { Router, type Request, type Response } from "express";
import crypto from "crypto";
import { generateOrderNumberIn } from "../lib/orderNumber";
import type Stripe from "stripe";
import {
  db, checkoutSessions, orders, orderItems, productVariants, products, users, notificationsFeed,
  dropWallets, dropWalletTransactions, freelancers, freelancerJobs,
  revenueCatWebhookEvents, manufacturers, sampleOrders, manufacturerActivityEvents,
  stripeTrialWarningEvents, disputes,
} from "@workspace/db";
import {
  activateAdCampaignFromCheckoutSession,
  markAdCampaignCheckoutFailed,
  activateAdCampaignFromPaymentIntent,
  markAdCampaignPaymentFailed,
} from "./ad-campaigns";
import {
  activateBoostFromCheckoutSession,
  markBoostCheckoutFailed,
} from "./boosts";
import { fulfilCreditCheckoutSession, grantRevenueCatCreditPurchase } from "../lib/aiCredits/purchases";
import { activateFeaturedSlotFromCheckoutSession, markFeaturedSlotCheckoutFailed } from "./featured-slots";
import { eq, and, ne, sql, inArray } from "drizzle-orm";
import { stripe, STRIPE_WEBHOOK_SECRET } from "../lib/stripe";
import { refundJobPayment } from "../lib/freelancerEscrow";
import { logger } from "../lib/logger";
import { reconcileRevenueCatEntitlement } from "../lib/nativeEntitlements";
import { grantPromotionPurchase, iapPromotionsEnabled, isUndelivered, promotionPurchaseFromWebhookEvent, promotionRefundFromWebhookEvent } from "../lib/iapPromotions";
import { refundPromotionPurchase } from "../lib/iapPromotionRefunds";
import { checkStripeTrial, recordNativeTrialClaim } from "../lib/sellerTrial";
import { syncProductsToPlanSoon } from "../lib/planProductSync";
import { revenueCatSubscriptionEvent, stripeSubscriptionEndedEvent, stripeSubscriptionEvents } from "../lib/subscriptionAnalytics";
import { drizzlePromoStore } from "../lib/iapPromotionsStore";
import {
  awardLoyaltyPointsOnce,
  consumeLoyaltyRedemption,
  releaseLoyaltyRedemption,
} from "./loyalty";
import {
  consumeThreadCashRedemption,
  releaseThreadCashRedemption,
} from "../lib/threadCash/wallet";
import { applyThreadCashSellerTopup } from "../lib/threadCash/checkoutTopup";
import { qualifyReferralForOrderSafe } from "../lib/referrals/rewards";
import { GIFT_CARD_PURCHASE_KIND, handleGiftCardPaymentSucceeded } from "../lib/giftCards/purchase";
import { finalizeGiftCardsForGroup } from "../lib/giftCards/checkout";
import { finalizeFirstOrderDiscountForGroup } from "../lib/firstOrderDiscount";
import { giftCentsForCheckouts } from "../lib/giftCards/service";
import { settleTransferOrder } from "../lib/money/cartTransfers";
import { stampDeliveryDeadlines } from "../lib/delivery/deliveryState";
import { applyDisputePause, applyDisputePauseByDisputeId, ordersForDisputedPayment } from "../lib/delivery/disputePause";
import { notifySellerDisputeClosed, notifySellerDisputeOpened } from "../lib/sellerMoneyNotifications";
import { mapDisputeStatus } from "../lib/disputes/webhook";
import { recordLostChargeback, reinstateLostChargeback } from "../lib/money/sellerRecovery";
import { recordDisputeReinstatement } from "../lib/money/disputes";
import { commitStockReservation, releaseStockReservation } from "../lib/money/stockReservation";
import { CART_CHECKOUT_KIND } from "../lib/money/cartCheckout";
import { releaseCartRewards } from "../lib/money/cartRewards";
import { finalizePopupSale, isPopupIntent, releasePopupSale } from "../lib/popup/popupSale";
import { awardDayOne } from "../lib/dayOne";
import {
  isOrderConfirmationEligibleStatus,
  sendOrderConfirmationEmail,
  sendPayoutEmail,
} from "../lib/brandthreadEmail";
import { isChannelEnabledForUser } from "../lib/notificationChannels";
import { salePingPushFields } from "../lib/salePing";
import { publishNotification } from "./notifications-feed";
import { shouldNotifyRestricted } from "../lib/connectOnboarding";
import { processDisputeEvent } from "../lib/disputes/webhook";
import { markB2bAsyncPaymentFailed, markB2bPaymentProcessing, settleB2bCardPayment } from "../lib/b2b/payments";
import { processB2bDisputeEvent } from "../lib/b2b/disputes";
import { buildDisputeDeps } from "../lib/disputes/store";
import { productThumbnail } from "../lib/activityEvents";
import { loadReceiptExtras } from "../lib/orderReceipt";
import { notifyBuyerOrderCancelled, notifyBuyerOrderConfirmed, notifySellerOrderOversold, newOrderCopy } from "../lib/orderNotifications";
import { ORDER_SOUND_FILE, sendPushToUser, stableNotificationId } from "../lib/push";
import { nextOrderNumber } from "../lib/orderNumber";
import { notifyStockLevelChanged } from "../lib/stockNotifications";
import { profilesById } from "../lib/safety";
import { NEW_ORDER_PUSH_SOUND } from "../lib/newOrderPushSound";
import { connectReadiness } from "./manufacturer-connect";
import { recordPaidPhysicalOrder } from "../lib/sellerTaxLedger";
import { loyaltyAppliedCents as loyaltyShareCents, sellerFundedDiscountCents } from "../lib/money/loyaltyFunding";
import { applyLoyaltySellerTopup } from "../lib/money/loyaltyTopup";
import {
  claimStripeWebhookEvent,
  completeStripeWebhookEvent,
  failStripeWebhookEvent,
  renewStripeWebhookLease,
  STRIPE_WEBHOOK_HEARTBEAT_MS,
  waitForStripeWebhookOutcome,
  type StripeWebhookClaim,
} from "../lib/stripeWebhookLedger";
import { sellerPlanFromStripeLookupKey } from "../lib/stripePlanMapping";
import { dunningAwareStatus } from "../lib/billing/dunning";
import {
  applyDunningOnInvoicePaid, applyDunningOnPaymentFailed, applyDunningOnPaymentMethodUpdated, invoiceSubscriptionId as subscriptionIdOfInvoice,
} from "../lib/billing/dunningWebhooks";
import { attributeOrder as attributeAffiliateOrder } from "../lib/affiliate/service";
import { recordDiscountCodeUse, releaseCheckoutDiscount } from "../lib/discounts";
import { splitOrder, formatMoney } from "../lib/money/fees";
import { fetchChargeDetails, type ChargeDetails } from "../lib/money/stripeMoney";
import {
  lockDrop, recordBulkPaidFromHeld, recordBulkReversalToHeld, recordOrderPaid,
} from "../lib/money/escrow";
import { announceFailedDropShortfall, moveFailedDropShortfall } from "../lib/money/dropShortfall";
import { postLedgerTransaction } from "../lib/money/ledger";
import { recordExternalRefunds, recordRefundFailedLater, refundOrder } from "../lib/money/refunds";
import { forwardOrderToShopifyIfLinked } from "../lib/shopify/orderForwarding";
import { reserveStockForOrder } from "../lib/stockReservation";
import { recordPurchaseSignals } from "../lib/ranking/signals";
import { promotePendingRequestsOnOrder } from "../lib/conversationRouting";
import { applyEarlyFraudWarningToOrders, applyReviewToOrders, enrichOrderRisk } from "../lib/risk/orderRiskStore";
import { markAuctionPaid } from "../lib/liveAuctions";
import { dbEnrichDeps, dbReviewDeps } from "../lib/risk/orderRiskDb";
import { amountBucket, captureServerEvent } from "../lib/analytics";
import { sendPurchaseConversions } from "../lib/conversionTracking";
import { announceLivePurchase, resolveLiveAttribution } from "../lib/liveAttribution";
import { recordSellerPayoutEvent } from "../lib/money/sellerPayouts";
import { refreshManufacturerVerification } from "../lib/manufacturerTrust";
import { emailManufacturerOrderPaid, inBackground } from "../lib/manufacturerNotifications";
import { applyMysteryBoxPicks } from "../lib/mysteryBox";
import { newOrderPushDelivery } from "../lib/saleAlerts";
import { broadcastOrderCity } from "../lib/liveMap/broadcastOrderCity";

/**
 * Which Stripe mode the configured secret key belongs to. An event from the
 * other mode (e.g. a test-mode event reaching production) is rejected even
 * with a valid signature, so test payments can never create live orders.
 */
export function expectedLivemode(secretKey = process.env.STRIPE_SECRET_KEY ?? ""): boolean | null {
  if (/^(sk|rk)_live_/.test(secretKey)) return true;
  if (/^(sk|rk)_test_/.test(secretKey)) return false;
  return null;
}

const router = Router();

function stripeReferenceId(reference: string | { id: string } | null | undefined): string | null {
  return typeof reference === "string" ? reference : reference?.id ?? null;
}

function authorizationMatches(actual: string | undefined, expected: string): boolean {
  const candidates = [expected, `Bearer ${expected}`];
  return candidates.some((candidate) => {
    const left = Buffer.from(actual ?? "");
    const right = Buffer.from(candidate);
    return left.length === right.length && crypto.timingSafeEqual(left, right);
  });
}

async function sendOrderConfirmationForOrder(orderId: string): Promise<boolean> {
  const [order] = await db
    .select({
      id: orders.id,
      ownerId: orders.ownerId,
      orderNumber: orders.orderNumber,
      guestEmail: orders.guestEmail,
      buyerEmail: users.email,
      subtotalCents: orders.subtotalCents,
      shippingCents: orders.shippingCents,
      taxCents: orders.taxCents,
      discountAmountCents: orders.discountAmountCents,
      threadCashAppliedCents: orders.threadCashAppliedCents,
      totalCents: orders.totalCents,
      shippingAddress: orders.shippingAddress,
      stripeCheckoutSessionId: orders.stripeCheckoutSessionId,
      status: orders.status,
      isPreorder: orders.isPreorder,
      promisedShipDate: orders.promisedShipDate,
      deliverBy: orders.deliverBy,
      estimatedDelivery: orders.estimatedDelivery,
    })
    .from(orders)
    .leftJoin(users, eq(users.clerkId, orders.buyerId))
    .where(eq(orders.id, orderId))
    .limit(1);

  const recipient = order?.buyerEmail ?? order?.guestEmail;
  if (!order || !recipient) {
    logger.warn({ orderId }, "Order confirmation email skipped because recipient is missing");
    return false;
  }
  if (!isOrderConfirmationEligibleStatus(order.status)) {
    logger.info(
      { orderId, status: order.status },
      "Order confirmation email skipped because order is not fulfillment eligible",
    );
    return false;
  }

  const items = await db
    .select({
      variantId: orderItems.variantId,
      productName: orderItems.productName,
      variantLabel: orderItems.variantLabel,
      quantity: orderItems.quantity,
      priceCents: orderItems.priceCents,
    })
    .from(orderItems)
    .where(eq(orderItems.orderId, orderId));

  // Seller branding, thumbnails and gift card are cosmetic: a lookup failure
  // still sends the receipt (Brandthread mark, no thumbnails).
  let extras: Awaited<ReturnType<typeof loadReceiptExtras>> | null = null;
  try {
    extras = await loadReceiptExtras({
      ownerId: order.ownerId,
      variantIds: items.map((item) => item.variantId),
      stripeCheckoutSessionId: order.stripeCheckoutSessionId,
    });
  } catch (err) {
    logger.warn({ err, orderId }, "Order receipt branding lookup failed; sending unbranded receipt");
  }

  const threadCashCents = Math.max(0, order.threadCashAppliedCents ?? 0);
  return sendOrderConfirmationEmail({
    to: recipient,
    // Guest orders have no account to open the order in, so they keep the
    // generic orders link.
    orderId: order.buyerEmail ? order.id : null,
    delivery: {
      isPreorder: order.isPreorder,
      promisedShipDate: order.promisedShipDate,
      deliverBy: order.deliverBy,
      estimatedDelivery: order.estimatedDelivery,
    },
    orderNumber: order.orderNumber,
    items: items.map(({ variantId, ...item }) => ({
      ...item,
      imageUrl: variantId ? extras?.imageByVariant.get(variantId) ?? null : null,
    })),
    subtotalCents: order.subtotalCents,
    // orders.discount_amount_cents is Stripe's combined coupon, which folds
    // Thread Cash in; the receipt shows the two as separate rows.
    discountCents: Math.max(0, (order.discountAmountCents ?? 0) - threadCashCents),
    threadCashCents,
    giftCardCents: extras?.giftCardCents ?? 0,
    shippingCents: order.shippingCents,
    taxCents: order.taxCents,
    totalCents: order.totalCents,
    store: extras?.store ?? null,
    shippingAddress: order.shippingAddress ?? null,
    idempotencyKey: `order-confirmation/${order.id}`,
  });
}

// POST /api/webhooks/stripe — raw body, no Clerk auth
router.post("/stripe", async (req: Request, res: Response) => {
  if (!stripe) {
    res.status(503).json({ error: "Stripe not configured" });
    return;
  }

  const sig = req.headers["stripe-signature"];
  if (!sig || !STRIPE_WEBHOOK_SECRET) {
    res.status(400).json({ error: "Missing stripe-signature or webhook secret" });
    return;
  }

  let event: any;
  try {
    try {
      event = stripe.webhooks.constructEvent(req.body, sig, STRIPE_WEBHOOK_SECRET);
    } catch (platformErr) {
      // Events on connected accounts (e.g. payout.* for seller payouts) are
      // delivered only to a Connect endpoint, which has its own secret.
      const connectSecret = process.env.STRIPE_CONNECT_WEBHOOK_SECRET;
      if (!connectSecret) throw platformErr;
      event = stripe.webhooks.constructEvent(req.body, sig, connectSecret);
    }
  } catch (err: any) {
    req.log.error({ err }, "Stripe webhook signature verification failed");
    res.status(400).json({ error: `Webhook error: ${err.message}` });
    return;
  }

  if (
    !event ||
    typeof event.id !== "string" ||
    event.id.length < 1 ||
    event.id.length > 255 ||
    typeof event.type !== "string" ||
    event.type.length < 1 ||
    event.type.length > 255 ||
    !event.data ||
    typeof event.data !== "object" ||
    !("object" in event.data)
  ) {
    res.status(400).json({
      error: "Invalid Stripe event",
      code: "VALIDATION_ERROR",
    });
    return;
  }

  const livemode = expectedLivemode();
  if (typeof event.livemode === "boolean" && livemode !== null && event.livemode !== livemode) {
    req.log.warn({ eventId: event.id, eventLivemode: event.livemode }, "Stripe webhook from the wrong mode rejected");
    res.status(400).json({ error: "Event mode does not match this server", code: "LIVEMODE_MISMATCH" });
    return;
  }

  let claim: StripeWebhookClaim | undefined;
  let leaseHeartbeat: ReturnType<typeof setInterval> | undefined;
  try {
    claim = await claimStripeWebhookEvent(event.id, event.type);
    if (!claim.claimed) {
      if (claim.reason === "processed") {
        res.json({ received: true, duplicate: true });
        return;
      }
      const outcome = await waitForStripeWebhookOutcome(event.id);
      if (outcome === "processed") {
        res.json({ received: true, duplicate: true });
        return;
      }
      res.status(503).json({
        error: "Webhook event is still processing",
        code: "WEBHOOK_IN_FLIGHT",
      });
      return;
    }
    const attemptCount = claim.attemptCount;
    leaseHeartbeat = setInterval(() => {
      void renewStripeWebhookLease(event.id, attemptCount)
        .then((renewed) => {
          if (!renewed) {
            req.log.error(
              { eventId: event.id, attemptCount },
              "Stripe webhook lease ownership was lost",
            );
          }
        })
        .catch((err) => {
          req.log.error(
            { err, eventId: event.id, attemptCount },
            "Stripe webhook lease renewal failed",
          );
        });
    }, STRIPE_WEBHOOK_HEARTBEAT_MS);
    leaseHeartbeat.unref?.();

    switch (event.type) {
      // Synchronous payment (cards, wallets) — already captured at session completion
      case "checkout.session.completed": {
        const cs = event.data.object as any;
        const paidAt = new Date(event.created * 1000);
        // ── Ad campaign checkout ─────────────────────────────────────────────
        if (cs.metadata?.kind === "ad_campaign") {
          if (cs.payment_status === "paid" || cs.payment_status === "no_payment_required") {
            await activateAdCampaignFromCheckoutSession(cs, paidAt);
          }
          // payment_status === 'unpaid' → async method; wait for async_payment_succeeded below
          break;
        }
        // ── Boost checkout ───────────────────────────────────────────────────
        if (cs.metadata?.kind === "boost") {
          if (cs.payment_status === "paid" || cs.payment_status === "no_payment_required") {
            await activateBoostFromCheckoutSession(cs, paidAt);
          }
          // payment_status === 'unpaid' → async method; wait for async_payment_succeeded below
          break;
        }
        // ── Featured slot checkout ───────────────────────────────────────────
        if (cs.metadata?.kind === "featured_slot") {
          if (cs.payment_status === "paid" || cs.payment_status === "no_payment_required") {
            await activateFeaturedSlotFromCheckoutSession(cs, paidAt);
          }
          break;
        }
        // ── AI credit pack checkout ──────────────────────────────────────────
        if (cs.metadata?.kind === "ai_credits") {
          if (cs.payment_status === "paid") await fulfilCreditCheckoutSession(cs);
          break;
        }
        // ── Regular buyer checkout ───────────────────────────────────────────
        if (cs.payment_status === "paid") {
          await handleCheckoutPaid(cs, event.id, paidAt);
        } else if (cs.payment_status === "unpaid") {
          // Sample/bulk card paid by ACH: processing, not paid yet.
          await markB2bPaymentProcessing(cs, event.id, publishNotification);
        }
        // payment_status === 'unpaid' means async method chosen → wait for below
        break;
      }

      // Delayed payment method (ACH bank debit, etc.) captured successfully
      case "checkout.session.async_payment_succeeded": {
        const cs = event.data.object as any;
        const paidAt = new Date(event.created * 1000);
        if (cs.metadata?.kind === "ai_credits") {
          await fulfilCreditCheckoutSession(cs);
        } else if (cs.metadata?.kind === "ad_campaign") {
          await activateAdCampaignFromCheckoutSession(cs, paidAt);
        } else if (cs.metadata?.kind === "boost") {
          await activateBoostFromCheckoutSession(cs, paidAt);
        } else if (cs.metadata?.kind === "featured_slot") {
          await activateFeaturedSlotFromCheckoutSession(cs, paidAt);
        } else {
          await handleCheckoutPaid(cs, event.id, paidAt);
        }
        break;
      }

      // Delayed payment failed — release any unused rewards reservation.
      case "checkout.session.async_payment_failed":
      case "checkout.session.expired": {
        const cs = event.data.object as any;
        if (event.type === "checkout.session.async_payment_failed"
          && await markB2bAsyncPaymentFailed(cs, event.id, publishNotification)) {
          break;
        }
        if (cs.metadata?.kind === "ad_campaign") {
          await markAdCampaignCheckoutFailed(cs);
        } else if (cs.metadata?.kind === "boost") {
          await markBoostCheckoutFailed(cs);
        } else if (cs.metadata?.kind === "featured_slot") {
          await markFeaturedSlotCheckoutFailed(cs);
        } else {
          await releaseCheckoutLoyaltyRedemption(cs);
          await releaseCheckoutStockHold(cs);
        }
        break;
      }

      // ── Ad Campaign PaymentIntent lifecycle (no-ops — ad campaigns use Checkout Sessions) ──
      // Kept in the switch so old PI events don't fall through to unexpected handlers.
      // One-page checkout (routes/checkout-intent.ts): one PaymentIntent for
      // the whole cart. Hosted-Checkout PIs don't carry this kind and are
      // handled by the checkout.session.* events above.
      case "payment_intent.succeeded": {
        const pi = event.data.object as any;
        if (pi.metadata?.kind === CART_CHECKOUT_KIND) {
          await handleCartPaymentSucceeded(pi, event.id, new Date(event.created * 1000));
        } else if (pi.metadata?.kind === GIFT_CARD_PURCHASE_KIND) {
          await handleGiftCardPaymentSucceeded(pi);
        } else if (isPopupIntent(pi)) {
          // Pop-up mode (Tap to Pay): one in-person order, lib/popup/popupSale.ts.
          await finalizePopupSale(pi, new Date(event.created * 1000));
        }
        break;
      }
      case "payment_intent.payment_failed":
      case "payment_intent.canceled": {
        const pi = event.data.object as any;
        if (pi.metadata?.kind === CART_CHECKOUT_KIND) {
          await handleCartPaymentEnded(pi, event.type === "payment_intent.payment_failed");
        } else if (isPopupIntent(pi) && event.type === "payment_intent.canceled") {
          // A declined tap leaves the intent open for another try; only a
          // cancelled pop-up sale gives its stock back.
          await releasePopupSale(pi);
        }
        break;
      }

      case "account.updated":
        await handleAccountUpdated(event.data.object, event.id);
        break;
      // Connect payouts land on the seller's bank account. Only connected-
      // account events (event.account set) belong to a seller.
      // Every payout.* event is stored in seller_payouts (lib/money/
      // sellerPayouts.ts), which is what the finance routes read. A late
      // payout.paid that an already-stored newer status supersedes (e.g. a
      // failure) does not tell the seller the money arrived.
      case "payout.paid": {
        const recorded = await recordSellerPayoutEvent(event);
        if (!recorded || recorded.row.status === "paid") {
          await handleSellerPayoutPaid(event.data.object, event.account);
        }
        break;
      }
      case "payout.created":
      case "payout.updated":
      case "payout.failed":
      case "payout.canceled":
        await recordSellerPayoutEvent(event);
        break;
      case "transfer.created":
      case "transfer.updated":
        await handleManufacturerTransfer(event.data.object, event.id);
        break;
      case "transfer.reversed":
        await handleManufacturerTransferReversed(event.data.object, event.id);
        break;
      case "charge.refunded": {
        const handledAsManufacturerCard = await handleManufacturerCardReversal({
          paymentIntentId: stripeReferenceId(event.data.object.payment_intent),
          chargeId: event.data.object.id ?? null,
          cumulativeReversedCents: event.data.object.amount_refunded,
          providerEventId: event.id,
          source: "refund",
        });
        if (!handledAsManufacturerCard && Number.isSafeInteger(event.data.object.amount_refunded)) {
          // Refunds made through lib/money/refunds.ts are already recorded;
          // this only picks up refunds issued elsewhere (Stripe dashboard).
          await recordExternalRefunds({
            paymentIntentId: stripeReferenceId(event.data.object.payment_intent),
            chargeId: event.data.object.id ?? null,
            cumulativeRefundedCents: event.data.object.amount_refunded,
            providerEventId: event.id,
          });
        }
        break;
      }

      case "charge.refund.updated":
        if (event.data.object?.status === "failed" && typeof event.data.object.id === "string") {
          await recordRefundFailedLater(event.data.object.id);
        }
        break;

      // ── Seller platform subscription (billed to seller's own payment method) ──
      // These events are completely separate from buyer checkout and Connect.
      case "customer.subscription.created":
      case "customer.subscription.updated":
        await handleSubscriptionUpdated(event.data.object, (event.data as { previous_attributes?: Record<string, unknown> }).previous_attributes ?? null);
        break;

      case "customer.subscription.trial_will_end":
        await handleSubscriptionTrialWillEnd(event.data.object, event.id);
        break;

      case "invoice.payment_failed":
        await handleInvoicePaymentFailed(event.data.object);
        break;

      // Dunning recovery (lib/billing/dunningWebhooks.ts, item 115).
      case "invoice.paid":
        await applyDunningOnInvoicePaid(event.data.object);
        break;

      case "customer.updated":
        await applyDunningOnPaymentMethodUpdated(event.data.object, event.data.previous_attributes);
        break;

      case "customer.subscription.deleted":
        await handleSubscriptionDeleted(event.data.object);
        break;

      // ── Stripe Identity — seller ID verification ───────────────────────────
      case "identity.verification_session.verified":
        await handleIdentityVerified(event.data.object);
        break;

      case "identity.verification_session.requires_input":
        await handleIdentityFailed(event.data.object);
        break;

      case "identity.verification_session.processing":
        // Status already set to 'pending' when the session was created.
        // No DB update needed — the verified/requires_input event follows.
        break;

      // ── Stripe Disputes / Chargebacks ─────────────────────────────────────
      case "charge.dispute.created":
        // B2B chargebacks (sample/bulk cards, freelancer jobs): recorded for
        // admin, freelancer payouts frozen (lib/b2b/disputes.ts).
        if (await processB2bDisputeEvent(event, publishNotification) === "freelancer_job") break;
        if (!await handleManufacturerCardReversal({
          paymentIntentId: stripeReferenceId(event.data.object.payment_intent),
          chargeId: stripeReferenceId(event.data.object.charge),
          cumulativeReversedCents: event.data.object.amount,
          providerEventId: event.id,
          source: "dispute",
        })) await handleDisputeEvent(event);
        break;

      // Updated / closed / funds_withdrawn / funds_reinstated all run through
      // the same idempotent processor (lib/disputes/webhook.ts), which writes
      // the dispute_events timeline, the ledger effect and the seller alert.
      case "charge.dispute.updated":
      case "charge.dispute.closed":
      case "charge.dispute.funds_withdrawn":
      case "charge.dispute.funds_reinstated":
        // A lost B2B chargeback is clawed back from the payee's transfer.
        if (await processB2bDisputeEvent(event, publishNotification)) break;
        if (!await isManufacturerCardPayment(
          stripeReferenceId(event.data.object.payment_intent),
          stripeReferenceId(event.data.object.charge),
        )) {
          await handleDisputeEvent(event);
        }
        break;

      // ── Stripe Radar manual reviews (risk flags on orders; best effort) ──
      case "review.opened":
      case "review.closed":
        try {
          await applyReviewToOrders(
            dbReviewDeps,
            event.type === "review.opened" ? "opened" : "closed",
            event.data.object as any,
          );
        } catch (err) {
          req.log.warn({ err, eventId: event.id }, "Radar review event could not update order risk");
        }
        break;

      // ── Stripe Radar early fraud warnings: the issuer reported the payment
      // as fraud (usually days before a chargeback). Flag the order so the
      // seller sees "Review before shipping"; best effort.
      case "radar.early_fraud_warning.created":
      case "radar.early_fraud_warning.updated":
        try {
          await applyEarlyFraudWarningToOrders(dbReviewDeps, event.data.object as any);
        } catch (err) {
          req.log.warn({ err, eventId: event.id }, "Early fraud warning could not update order risk");
        }
        break;

      default:
        break;
    }

    clearInterval(leaseHeartbeat);
    leaseHeartbeat = undefined;
    await completeStripeWebhookEvent(event.id, claim.attemptCount);
    res.json({ received: true });
  } catch (err) {
    if (leaseHeartbeat) clearInterval(leaseHeartbeat);
    if (claim?.claimed) {
      await failStripeWebhookEvent(event.id, claim.attemptCount, err).catch((ledgerErr) => {
        req.log.error({ err: ledgerErr, eventId: event.id }, "Could not release failed Stripe webhook event");
      });
    }
    req.log.error({ err, eventType: event.type, eventId: event.id }, "Stripe webhook handler failed");
    res.status(500).json({ error: "Webhook handler failed" });
  }
});

// POST /api/webhooks/revenuecat — provider authorization plus a durable event ledger.
router.post("/revenuecat", async (req: Request, res: Response): Promise<void> => {
  const expectedAuthorization = process.env.REVENUECAT_WEBHOOK_AUTHORIZATION
    ?? (process.env.SESSION_SECRET ? `Bearer ${process.env.SESSION_SECRET}` : undefined);
  const authorization = req.header("authorization");
  if (expectedAuthorization) {
    if (!authorizationMatches(authorization, expectedAuthorization)) {
      req.log.warn("RevenueCat webhook authorization failed");
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
  } else if (process.env.NODE_ENV === "production") {
    req.log.error("RevenueCat webhook rejected: authorization secret is not configured");
    res.status(503).json({ error: "RevenueCat webhook authorization is not configured" });
    return;
  } else {
    req.log.warn("RevenueCat webhook accepted without authorization in development");
  }

  const event = req.body?.event ?? req.body;
  const eventId = typeof event?.id === "string" ? event.id : null;
  const appUserId = typeof event?.app_user_id === "string" ? event.app_user_id : null;
  if (!eventId || !appUserId) {
    res.status(400).json({ error: "RevenueCat event id and app_user_id are required" });
    return;
  }
  const occurredAt = typeof event.event_timestamp_ms === "number"
    ? new Date(event.event_timestamp_ms)
    : typeof event.event_timestamp === "number" ? new Date(event.event_timestamp * 1000) : null;

  try {
    // Refunds must also run with IAP grants paused. Handle before the generic
    // event claim: a crash between that claim and revocation must not suppress
    // provider retries. The refund transaction itself is durably idempotent.
    const promotionRefund = promotionRefundFromWebhookEvent(event);
    if (promotionRefund) {
      const result = await refundPromotionPurchase({ ...promotionRefund, eventId });
      await db.insert(revenueCatWebhookEvents).values({
        eventId, appUserId, eventType: String(event.type), occurredAt,
      }).onConflictDoNothing();
      res.json({ received: true, promotion: result.status });
      return;
    }
    const [recorded] = await db.insert(revenueCatWebhookEvents).values({
      eventId, appUserId, eventType: typeof event.type === "string" ? event.type : null, occurredAt,
    }).onConflictDoNothing().returning({ id: revenueCatWebhookEvents.id });
    if (!recorded) {
      res.json({ received: true, duplicate: true });
      return;
    }
    // Consumable Boost / Create-ad purchases (Guideline 3.1.1 native rail).
    const promo = promotionPurchaseFromWebhookEvent(event);
    if (promo) {
      if (!iapPromotionsEnabled()) {
        // Never acknowledge a paid purchase we did not process: release the
        // event and answer 503 so RevenueCat retries once the flag is back on.
        await db.delete(revenueCatWebhookEvents).where(eq(revenueCatWebhookEvents.eventId, eventId));
        req.log.error({ eventId }, "RevenueCat promotion purchase deferred: IAP_PROMOTIONS_ENABLED=false");
        res.status(503).json({ error: "Promotion purchases are paused; retry later" });
        return;
      }
      const result = await grantPromotionPurchase(drizzlePromoStore, { ...promo, source: "webhook" });
      if (isUndelivered(result)) {
        // Kept as the seller's credit (applied to their next promotion), but worth a look.
        req.log.error({ eventId, appUserId, result }, "RevenueCat promotion purchase not applied; kept as credit");
      } else {
        req.log.info({ eventId, result }, "RevenueCat promotion purchase processed");
      }
      res.json({ received: true, promotion: result.status });
      return;
    }
    // One-off AI credit packs (store consumables): credit once per event id.
    // Subscription events fall through to the reconciliation below, untouched.
    if (event.type === "NON_RENEWING_PURCHASE") {
      const credit = await grantRevenueCatCreditPurchase({ eventId, appUserId, productId: event.product_id });
      if (credit.handled) {
        res.json({ received: true, credited: credit.granted === true });
        return;
      }
    }
    // Reconciliation reads the current provider state, so stale/out-of-order
    // webhook payloads cannot overwrite a newer entitlement.
    const nativeRecord = await reconcileRevenueCatEntitlement(appUserId);
    syncProductsToPlanSoon(appUserId);
    await recordNativeTrialClaim(appUserId, nativeRecord).catch((err) => {
      req.log.warn({ err, appUserId }, "Could not record the native trial claim");
    });
    const funnel = revenueCatSubscriptionEvent(event);
    if (funnel) captureServerEvent(funnel.event, appUserId, funnel.props);
    res.json({ received: true });
  } catch (err) {
    // Do not permanently suppress a provider retry when the live lookup was
    // unavailable. Successfully reconciled events remain in the ledger.
    await db.delete(revenueCatWebhookEvents).where(eq(revenueCatWebhookEvents.eventId, eventId)).catch((deleteErr) => {
      req.log.error({ err: deleteErr, eventId }, "Could not release failed RevenueCat webhook event");
    });
    req.log.error({ err, eventId, appUserId }, "RevenueCat webhook reconciliation failed");
    res.status(500).json({ error: "RevenueCat webhook handler failed" });
  }
});

/** Allow an unused rewards token to be attached to a replacement checkout. */
async function releaseCheckoutLoyaltyRedemption(session: any) {
  const csRef = session.metadata?.["csRef"];
  const [checkout] = await db
    .select({
      id: checkoutSessions.id,
      buyerId: checkoutSessions.buyerId,
      loyaltyToken: checkoutSessions.loyaltyToken,
      threadCashToken: checkoutSessions.threadCashToken,
    })
    .from(checkoutSessions)
    .where(csRef
      ? eq(checkoutSessions.id, csRef)
      : eq(checkoutSessions.stripeSessionId, session.id))
    .limit(1);

  if (!checkout) return;
  // The ended checkout stops holding a use of its discount code.
  await releaseCheckoutDiscount(db, checkout.id);
  if (!checkout.buyerId) return;
  if (checkout.loyaltyToken) {
    await db.transaction((tx) => releaseLoyaltyRedemption(
      tx,
      checkout.buyerId!,
      checkout.loyaltyToken!,
      checkout.id,
    ));
  }
  // Item 109: an expired / failed session also lets go of its Thread Cash
  // token (it only released loyalty before, so an abandoned payment kept the
  // buyer's Thread Cash locked to it forever). Released tokens can be reused
  // or cancelled back to the balance (POST /api/thread-cash/redeem/:token/cancel).
  if (checkout.threadCashToken) {
    await releaseThreadCashRedemption(db, checkout.buyerId, checkout.threadCashToken, checkout.id);
  }
}

/** A hosted Checkout Session expired or its delayed payment failed: its held units go back on sale. */
async function releaseCheckoutStockHold(session: any) {
  const csRef = session.metadata?.["csRef"];
  const [checkout] = await db
    .select({ id: checkoutSessions.id })
    .from(checkoutSessions)
    .where(csRef
      ? eq(checkoutSessions.id, csRef)
      : eq(checkoutSessions.stripeSessionId, session.id))
    .limit(1);
  if (!checkout) return;
  await db.transaction((tx) => releaseStockReservation(tx, checkout.id));
}

// ─── Handlers ─────────────────────────────────────────────────────────────────

/**
 * Creates an order for a confirmed, paid Checkout Session.
 *
 * Cart is read from the checkout_sessions DB record (keyed by csRef in
 * metadata) — no per-field Stripe metadata keys, no 50-key limit.
 *
 * Stock is handled all-or-nothing:
 *   1. Aggregate quantities by variantId (guards against duplicate lines
 *      that could each pass individual stock checks).
 *   2. Lock all variant rows with SELECT FOR UPDATE in deterministic
 *      (sorted) order to prevent deadlocks on concurrent checkouts.
 *   3. Verify every aggregated line has sufficient stock.
 *   3a. ALL pass → decrement all and create order with status "pending".
 *   3b. ANY fail → create order with status "refund_pending", decrement
 *       NOTHING (no inventory lost for a refunded order).
 *   4. Stripe refund is issued outside the transaction so the order record
 *      is always committed (visible for audit/manual review).
 *
 * The unique index on stripe_checkout_session_id plus the early-exit guard
 * ensure at-most-once order creation even on webhook retries.
 */
/** This order's share of Stripe's fee on a cart-wide charge (null → estimated by splitOrder). */
function cartProcessingShareCents(feeCents: number | null, orderGrossCents: number, cartGrossCents: unknown): number | undefined {
  if (feeCents === null || !Number.isInteger(cartGrossCents) || (cartGrossCents as number) <= 0) return undefined;
  return Math.round(feeCents * (orderGrossCents / (cartGrossCents as number)));
}

/**
 * The cart's PaymentIntent succeeded: one order per seller group. Each group
 * goes through the same order pipeline as a hosted Checkout Session
 * (handleCheckoutPaid) with a session-shaped view of that group's share,
 * which was fixed server-side when the intent was created. Idempotent per
 * group (the order's stripe_checkout_session_id is unique).
 */
export async function handleCartPaymentSucceeded(pi: any, providerEventId: string, paidAt: Date): Promise<void> {
  const groups = await db.select().from(checkoutSessions)
    .where(eq(checkoutSessions.stripePaymentIntentId, pi.id));
  if (groups.length === 0) {
    logger.error({ paymentIntentId: pi.id }, "Cart payment succeeded without checkout records");
    return;
  }
  const cartTotal = groups.reduce((sum, group) => sum + (group.amountTotalCents ?? 0), 0);
  if (Number.isInteger(pi.amount_received) && pi.amount_received !== cartTotal) {
    // Never happens unless the intent was edited outside Brandthread.
    logger.error({ paymentIntentId: pi.id, received: pi.amount_received, cartTotal }, "Cart payment amount does not match its checkout records");
  }
  const shipping = pi.shipping?.address
    ? { name: pi.shipping.name ?? undefined, address: pi.shipping.address }
    : undefined;
  // Gift card cents held on each group: part of its value, not a discount.
  const giftByGroup = await giftCentsForCheckouts(db, groups.map((group) => group.id));
  for (const group of groups) {
    if (!group.stripeSessionId) continue;
    const subtotal = (group.items ?? []).reduce((sum, item) => sum + item.priceCents * item.quantity, 0);
    const amountTotal = group.amountTotalCents ?? 0;
    const tax = group.taxCents ?? 0;
    const shippingCents = group.shippingCents ?? 0;
    // Intl #109: DDP duties are part of the group's total, not a discount.
    const dutiesCents = group.dutiesCents ?? 0;
    await handleCheckoutPaid({
      id: group.stripeSessionId,
      payment_intent: pi.id,
      amount_total: amountTotal,
      cart_amount_total: cartTotal,
      total_details: {
        amount_tax: tax,
        amount_shipping: shippingCents,
        amount_discount: Math.max(0, subtotal + shippingCents + tax + dutiesCents + (group.tipCents ?? 0) - amountTotal - (giftByGroup.get(group.id) ?? 0) - (group.firstOrderDiscountCents ?? 0)),
      },
      shipping_details: shipping,
      metadata: { csRef: group.id },
    }, providerEventId, paidAt);
    await finalizeGiftCardsForGroup(stripe, group).catch((err) => {
      logger.error({ err, checkoutSessionId: group.id }, "Gift card settlement failed; redelivery retries it");
    });
    await finalizeFirstOrderDiscountForGroup(stripe, group).catch((err) => {
      logger.error({ err, checkoutSessionId: group.id }, "First-order discount settlement failed; redelivery retries it");
    });
    await recordCartTaxTransaction(group).catch((err) => {
      logger.error({ err, checkoutSessionId: group.id }, "Stripe Tax transaction record failed");
    });
  }
}

/** Record on the account that priced this checkout, not the current flag state. */
async function recordCartTaxTransaction(group: typeof checkoutSessions.$inferSelect): Promise<void> {
  if (!group.stripeTaxCalculationId || !stripe) return;
  const [order] = await db.select({ id: orders.id }).from(orders)
    .where(eq(orders.stripeCheckoutSessionId, group.stripeSessionId!)).limit(1);
  const [seller] = await db.select({ stripeAccountId: users.stripeAccountId })
    .from(users).where(eq(users.clerkId, group.sellerId)).limit(1);
  if (!order || (group.stripeTaxLiability !== "platform" && !seller?.stripeAccountId)) return;
  await stripe.tax.transactions.createFromCalculation(
    { calculation: group.stripeTaxCalculationId, reference: order.id },
    {
      ...(group.stripeTaxLiability === "platform" ? {} : { stripeAccount: seller!.stripeAccountId! }),
      idempotencyKey: `tax-transaction/${order.id}`,
    },
  );
}

/** The cart's payment failed or was cancelled: give back the reserved stock (and cancel a failed intent so it can't succeed later). */
export async function handleCartPaymentEnded(pi: any, failed: boolean): Promise<void> {
  if (failed && stripe && pi.status !== "canceled" && pi.status !== "succeeded") {
    try {
      await stripe.paymentIntents.cancel(pi.id, { cancellation_reason: "abandoned" });
    } catch (err) {
      // Already cancelled or succeeded in the meantime; the release below is
      // still safe (a succeeded intent's reservations are committed, not held).
      logger.warn({ err, paymentIntentId: pi.id }, "Could not cancel a failed cart PaymentIntent");
    }
  }
  const groups = await db.select({
    id: checkoutSessions.id,
    buyerId: checkoutSessions.buyerId,
    loyaltyToken: checkoutSessions.loyaltyToken,
    threadCashToken: checkoutSessions.threadCashToken,
  }).from(checkoutSessions)
    .where(eq(checkoutSessions.stripePaymentIntentId, pi.id));
  for (const group of groups) {
    await db.transaction(async (tx) => {
      await releaseStockReservation(tx, group.id);
      await releaseCheckoutDiscount(tx, group.id);
    });
  }
  if (pi.status !== "succeeded") await releaseCartRewards(groups);
}

/**
 * Seller low/out-of-stock alert for each variant a paid order just sold
 * down. previousStock is reconstructed as (current + quantity sold).
 */
async function notifyLowStockAfterOrder(
  items: Array<{ variantId?: string | null; quantity: number }>,
): Promise<void> {
  const sold = new Map<string, number>();
  for (const item of items) {
    if (!item.variantId) continue;
    sold.set(item.variantId, (sold.get(item.variantId) ?? 0) + item.quantity);
  }
  if (sold.size === 0) return;
  const rows = await db
    .select({
      variantId: productVariants.id,
      stock: productVariants.stock,
      lowStockThreshold: productVariants.lowStockThreshold,
      productId: products.id,
      productName: products.name,
      ownerId: products.ownerId,
    })
    .from(productVariants)
    .innerJoin(products, eq(products.id, productVariants.productId))
    .where(inArray(productVariants.id, [...sold.keys()]));
  for (const row of rows) {
    await notifyStockLevelChanged({
      productId: row.productId,
      ownerId: row.ownerId,
      productName: row.productName,
      previousStock: row.stock + (sold.get(row.variantId) ?? 0),
      newStock: row.stock,
      lowStockThreshold: row.lowStockThreshold ?? 0,
    });
  }
}

export async function handleCheckoutPaid(
  session: any,
  providerEventId?: string,
  successfulPaymentAt: Date = new Date(),
) {
  const sessionId: string   = session.id;
  const piId:      string | null = session.payment_intent ?? null;
  const metadata:  Record<string, string> = session.metadata ?? {};
  const csRef:     string | undefined = metadata["csRef"];

  if (await handleManufacturerCheckoutPaid(session, providerEventId)) return;

  // Freelancer job escrow payments are a separate flow from cart orders.
  // Fast path: session metadata (set at session creation). Fallback: match by
  // the session id persisted on the job row at creation — dispatch works even
  // for a session whose metadata is missing or stripped.
  if (metadata["freelancerJobId"]) {
    await handleFreelancerJobPaid(session, metadata["freelancerJobId"]);
    return;
  }
  const [freelancerJobBySession] = await db
    .select({ id: freelancerJobs.id })
    .from(freelancerJobs)
    .where(eq(freelancerJobs.stripeCheckoutSessionId, sessionId))
    .limit(1);
  if (freelancerJobBySession) {
    await handleFreelancerJobPaid(session, freelancerJobBySession.id);
    return;
  }

  // ── Fast-path idempotency check (unique DB index is the hard guarantee) ──
  const [existing] = await db
    .select({
      id: orders.id,
      buyerId: orders.buyerId,
      ownerId: orders.ownerId,
      totalCents: orders.totalCents,
      grossChargedCents: orders.grossChargedCents,
      taxCents: orders.taxCents,
      shippingCents: orders.shippingCents,
      stripePaymentIntentId: orders.stripePaymentIntentId,
      stripeCheckoutSessionId: orders.stripeCheckoutSessionId,
      paidAt: orders.paidAt,
      createdAt: orders.createdAt,
      status: orders.status,
    })
    .from(orders)
    .where(eq(orders.stripeCheckoutSessionId, sessionId))
    .limit(1);
  if (existing) {
    await recordPaidPhysicalOrder(existing);
    await awardPurchasePoints(existing);
    await qualifyReferralForOrderSafe(existing.id); // referral: inviter's Thread Cash on first paid order (idempotent)
    try {
      await sendOrderConfirmationForOrder(existing.id);
    } catch (err) {
      logger.error({ err, orderId: existing.id }, "Order confirmation email delivery failed");
    }
    // The seller's conversion tracking; idempotent per order and provider.
    void sendPurchaseConversions(existing.id);
    try {
      await applyThreadCashSellerTopup(stripe, existing.id);
    } catch (err) {
      logger.error({ err, orderId: existing.id }, "Thread Cash seller top-up failed");
    }
    try {
      await applyLoyaltySellerTopup(stripe, existing.id);
    } catch (err) {
      logger.error({ err, orderId: existing.id }, "Loyalty seller top-up failed");
    }
    try {
      await settleTransferOrder(existing.id);
    } catch (err) {
      logger.error({ err, orderId: existing.id }, "Cart order transfer failed");
    }
    logger.info({ stripeSessionId: sessionId, orderId: existing.id }, "Order already exists for checkout session; skipping");
    return;
  }

  // ── Load cart from server-side record ────────────────────────────────────
  let csRecord: (typeof checkoutSessions.$inferSelect) | undefined;
  if (csRef) {
    [csRecord] = await db
      .select()
      .from(checkoutSessions)
      .where(eq(checkoutSessions.id, csRef))
      .limit(1);
  }
  // Fallback: also try lookup by stripe session id (back-filled by buyer route)
  if (!csRecord) {
    [csRecord] = await db
      .select()
      .from(checkoutSessions)
      .where(eq(checkoutSessions.stripeSessionId, sessionId))
      .limit(1);
  }
  if (!csRecord) {
    logger.error({ stripeSessionId: sessionId }, "Checkout paid without a server-side cart record");
    return;
  }
  // Do not use client_reference_id as an identity assertion: it is absent for
  // guests and is Stripe-side mutable data. The durable cart row is authoritative.
  if (csRecord.stripeSessionId && csRecord.stripeSessionId !== sessionId) {
    logger.error({ stripeSessionId: sessionId, checkoutSessionId: csRecord.id }, "Stripe session does not match checkout record");
    return;
  }
  const buyerId = csRecord.buyerId;
  const guestEmail = buyerId ? null : csRecord.guestEmail;
  if (!buyerId && !guestEmail) {
    logger.error({ checkoutSessionId: csRecord.id }, "Checkout record has no buyer or guest identity");
    return;
  }

  type CartItem = {
    variantId:    string;
    productName:  string;
    variantLabel: string;
    quantity:     number;
    priceCents:   number;
    bundleId?:    string | null;
  };

  const rawItems = csRecord.items as CartItem[];
  const ownerId  = csRecord.sellerId;

  // How this checkout was charged was decided (server-side) when the session
  // was created. Sessions created before that existed are inferred from the
  // metadata they carried.
  // "transfer": the one-page checkout's cart-wide PaymentIntent
  // (routes/checkout-intent.ts), paid out by our own transfer afterwards.
  const chargeModel: "destination" | "held" | "transfer" = csRecord.chargeModel === "transfer"
    ? "transfer"
    : csRecord.chargeModel === "held" || (!csRecord.chargeModel && Boolean(metadata["dropId"]))
      ? "held"
      : "destination";
  const orderDropId: string | null = csRecord.dropId ?? metadata["dropId"] ?? null;
  // The exact Stripe fee and charge ids. If Stripe cannot be reached the
  // webhook fails and Stripe retries, rather than recording a guess.
  const chargeDetails: ChargeDetails = piId && stripe?.paymentIntents
    ? await fetchChargeDetails(stripe, piId)
    : { chargeId: null, processingFeeCents: null, transferId: null, applicationFeeId: null };

  // ── Aggregate quantities by variantId (all-or-nothing requires per-variant totals)
  // Even if buyer.ts rejected duplicates, aggregate here as a safety net.
  const aggregated = new Map<string, CartItem>();
  for (const item of rawItems) {
    const existing = aggregated.get(item.variantId);
    if (existing) {
      aggregated.set(item.variantId, { ...existing, quantity: existing.quantity + item.quantity });
    } else {
      aggregated.set(item.variantId, { ...item });
    }
  }
  const cartItems = [...aggregated.values()];

  const subtotalCents = cartItems.reduce((s, i) => s + i.priceCents * i.quantity, 0);
  // Use Stripe's authoritative charged total; fall back to computed subtotal if absent.
  // This ensures the stored order total always matches the amount Stripe captured.
  const totalCents    = typeof session.amount_total === "number" ? session.amount_total : subtotalCents;
  const totalDetails = session.total_details ?? {};
  const loyaltyDiscountCents = Math.max(0, csRecord.loyaltyDiscountCents ?? 0);
  // Thread Cash discounts the buyer's Stripe charge (folded into the same
  // combined coupon as loyalty/discount code — see routes/buyer.ts) but must
  // never reduce the platform-fee/seller-payout basis. It is carved back out
  // of `stripeDiscountCents` below before that feeds splitOrder(), and the
  // resulting gap is topped up separately (applyThreadCashSellerTopup, for
  // destination charges only — see lib/threadCash/checkoutTopup.ts).
  const threadCashAppliedCents = Math.max(0, csRecord.threadCashDiscountCents ?? 0);
  const taxCents = Number.isInteger(totalDetails.amount_tax)
    ? Math.max(0, totalDetails.amount_tax)
    : 0;
  const stripeDiscountCents = Number.isInteger(totalDetails.amount_discount)
    ? Math.max(0, totalDetails.amount_discount)
    : loyaltyDiscountCents;
  // Loyalty points are platform-funded (BT-066): carved out of the fee /
  // seller-payout basis like Thread Cash, and topped up for the seller by
  // applyLoyaltySellerTopup. Only the seller's discount code reduces the basis.
  const loyaltyAppliedCents = loyaltyShareCents({ stripeDiscountCents, threadCashAppliedCents, loyaltyDiscountCents });
  const sellerDiscountCents = sellerFundedDiscountCents({
    stripeDiscountCents, threadCashAppliedCents, loyaltyAppliedCents, subtotalCents,
  });
  // Derive shipping from the pre-discount total. A loyalty discount otherwise
  // makes shipping look like zero (or negative) in the persisted order.
  const shippingCents = Number.isInteger(totalDetails.amount_shipping)
    ? Math.max(0, totalDetails.amount_shipping)
    : Math.max(0, totalCents + stripeDiscountCents - subtotalCents - taxCents - Math.max(0, csRecord.dutiesCents ?? 0));

  // Stripe's final Checkout destination is authoritative because it is the
  // address used for automatic tax. Fall back to the pre-Checkout snapshot
  // only for legacy sessions where Stripe did not return shipping details.
  let shippingAddress: { name?: string; street: string; line2?: string | null; city: string; state: string; zip: string; country: string } | undefined;
  const shipDetails = session.shipping_details;
  if (shipDetails?.address) {
    shippingAddress = {
      name:    shipDetails.name ?? undefined,
      street:  shipDetails.address.line1 ?? "",
      line2:   shipDetails.address.line2 ?? null,
      city:    shipDetails.address.city ?? "",
      state:   shipDetails.address.state ?? "",
      zip:     shipDetails.address.postal_code ?? "",
      country: shipDetails.address.country ?? "US",
    };
  } else if (csRecord.shippingAddress && (csRecord.shippingAddress as any).street) {
    const sa = csRecord.shippingAddress as any;
    shippingAddress = {
      name:    sa.name    ?? undefined,
      street:  sa.street,
      line2:   sa.line2 ?? null,
      city:    sa.city,
      state:   sa.state,
      zip:     sa.zip,
      country: sa.country ?? "US",
    };
  }

  // Bought from a live: re-checked against the payment time (the stream may
  // have ended since checkout started) before it is copied onto the order.
  const sourceLiveStreamId = csRecord.sourceLiveStreamId
    ? await resolveLiveAttribution(csRecord.sourceLiveStreamId, ownerId, successfulPaymentAt)
    : null;

  // ── All-or-nothing stock reservation inside transaction ───────────────────
  let oversoldItems: string[] = [];
  let createdOrderId: string | null = null;

  await db.transaction(async (tx) => {
    // Every buyer checkout (one-page and hosted) reserved these units before
    // payment (lib/money/stockReservation.ts — a hold on top of the shared
    // seam below, needed because that reservation happens before this order
    // exists, while the payment is still in flight). A still-held
    // reservation becomes this order's stock: no second check or decrement.
    // An expired (released) one, or a checkout from before holds existed,
    // falls through to the normal path below.
    const stockAlreadyReserved = (await commitStockReservation(tx, csRecord.id)) > 0;

    // Step 1-2: Atomically reserve stock for every line, all-or-nothing —
    // see lib/stockReservation.ts for the lock/check/decrement guarantees.
    // This also performs the decrement (was Step 6, decrement-after-insert)
    // since it's the same DB transaction either way; doing it here lets this
    // handler and routes/orders.ts (POST /) share one implementation instead
    // of each hand-rolling the lock dance. Skipped when the one-page
    // checkout's own reservation above already took (and will keep) these
    // units.
    if (!stockAlreadyReserved) {
      const reservation = await reserveStockForOrder(
        tx,
        cartItems.map((item) => ({ variantId: item.variantId, quantity: item.quantity })),
      );
      if (!reservation.ok) {
        const oversoldSet = new Set(reservation.oversoldVariantIds);
        for (const item of cartItems) {
          if (oversoldSet.has(item.variantId)) oversoldItems.push(item.productName);
        }
      }
    }

    // Step 3: Short order number (BT-4821), unique across every store
    const orderNumber = await generateOrderNumberIn(tx);

    // Step 4: Insert order — pending if stock OK, refund_pending if oversold
    const dropId: string | null = orderDropId;
    const [order] = await tx
      .insert(orders)
      .values({
        ownerId,
        buyerId: buyerId ?? null,
        ...(guestEmail ? { guestEmail } : {}),
        orderNumber,
        // Orders are automatic: a paid order goes straight to "processing"
        // (the seller app shows it as "To ship"); there is no accept step.
        status:                  oversoldItems.length > 0 ? "refund_pending" : "processing",
        totalCents,
        subtotalCents,
        shippingCents,
        taxCents,
        // Intl #109: DDP duties fixed on the checkout row (0 for every other checkout).
        ...((csRecord.dutiesCents ?? 0) > 0 ? { dutiesCents: csRecord.dutiesCents } : {}),
        grossChargedCents: totalCents,
        paidAt: successfulPaymentAt,
        discountAmountCents: stripeDiscountCents,
        // Bundle savings fixed at checkout (already inside the Stripe discount above).
        bundleDiscountCents: Math.min(Math.max(0, csRecord.bundleDiscountCents ?? 0), stripeDiscountCents),
        bundleLines: csRecord.bundleLines ?? [],
        threadCashAppliedCents: oversoldItems.length === 0 ? threadCashAppliedCents : 0,
        loyaltyAppliedCents: oversoldItems.length === 0 ? loyaltyAppliedCents : 0,
        stripePaymentIntentId:   piId,
        stripeCheckoutSessionId: sessionId,
        ...(shippingAddress && { shippingAddress }),
        ...(dropId ? { dropId } : {}),
        // An accepted post-purchase offer (lib/postPurchaseOffer.ts) links to the order it adds to.
        ...(csRecord.upsellOfOrderId ? { upsellOfOrderId: csRecord.upsellOfOrderId } : {}),
        ...(sourceLiveStreamId ? { sourceLiveStreamId } : {}),
        // "Gift this": every order of the session (one per seller) carries it.
        ...(csRecord.isGift ? {
          isGift: true, giftTo: csRecord.giftTo, giftFrom: csRecord.giftFrom, giftMessage: csRecord.giftMessage,
        } : {}),
      })
      .returning();
    createdOrderId = order.id;

    // "Day 1": the brand's first 100 distinct buyers (lib/dayOne.ts).
    if (buyerId && oversoldItems.length === 0) await awardDayOne(tx, ownerId, buyerId, order.id);

    // Money: fee split, charge ids, funds state and ledger, in this same
    // transaction as the order row (lib/money/escrow.ts).
    const split = splitOrder({
      subtotalCents,
      // Thread Cash and loyalty points (both platform-funded) must never
      // reduce the platform-fee / seller-payout basis — only the seller's
      // discount code does (see sellerDiscountCents above).
      discountCents: sellerDiscountCents,
      shippingCents,
      taxCents,
      grossCents: totalCents,
      // Rate fixed when the checkout was created; null (older sessions) = standard 5%.
      platformFeeBps: csRecord.platformFeeBps,
      // A preorder group of an in-app cart (BT-258) shares the cart's one
      // charge too, so it takes its pro-rata share of the fee like a
      // transfer group; a hosted held session is one order.
      processingFeeCents: chargeModel === "held" && session.cart_amount_total == null
        ? chargeDetails.processingFeeCents
        : chargeModel === "transfer" || chargeModel === "held"
          // A cart-wide charge carries this order's pro-rata share; a hosted
          // Checkout Session charged on the platform balance is one order.
          ? (session.cart_amount_total == null
            ? chargeDetails.processingFeeCents ?? undefined
            : cartProcessingShareCents(chargeDetails.processingFeeCents, totalCents, session.cart_amount_total))
          : undefined,
    });
    const decidedPlatformFee = (chargeModel === "destination" || chargeModel === "transfer") && csRecord.platformFeeCents != null
      ? Math.min(csRecord.platformFeeCents, totalCents)
      : split.platformFeeCents;
    await recordOrderPaid(tx, {
      orderId: order.id,
      sellerId: ownerId,
      dropId: chargeModel === "held" ? dropId : null,
      chargeModel,
      split: { ...split, platformFeeCents: decidedPlatformFee },
      // Sessions created before processing pass-through charged only 5%.
      processingFeeChargedCents: chargeModel === "destination"
        ? csRecord.processingFeeEstimateCents ?? 0
        : undefined,
      charge: chargeDetails,
      paymentIntentId: piId,
      occurredAt: successfulPaymentAt,
    });

    await recordPaidPhysicalOrder({
      ...order,
      ownerId,
      totalCents,
      grossChargedCents: totalCents,
      taxCents,
      shippingCents,
      stripePaymentIntentId: piId,
      stripeCheckoutSessionId: sessionId,
      paidAt: successfulPaymentAt,
      paidAtSource: "stripe_event",
    }, tx);

    // A redemption is consumed only once a paid session has produced a valid
    // order. This transaction boundary means a webhook retry cannot spend the
    // same token twice.
    if (csRecord.loyaltyToken && buyerId) {
      if (oversoldItems.length === 0) {
        await consumeLoyaltyRedemption(
          tx,
          buyerId,
          csRecord.loyaltyToken,
          csRecord.id,
          order.id,
        );
      } else {
        // The payment is refunded below; keep the buyer's existing redemption
        // token available for a replacement order.
        await releaseLoyaltyRedemption(
          tx,
          buyerId,
          csRecord.loyaltyToken,
          csRecord.id,
        );
      }
    }

    // Same idempotency boundary as the loyalty redemption above: a webhook
    // retry can never spend the same Thread Cash token twice.
    if (csRecord.threadCashToken && buyerId) {
      if (oversoldItems.length === 0) {
        await consumeThreadCashRedemption(
          tx,
          buyerId,
          csRecord.threadCashToken,
          csRecord.id,
          order.id,
        );
      } else {
        await releaseThreadCashRedemption(
          tx,
          buyerId,
          csRecord.threadCashToken,
          csRecord.id,
        );
      }
    }

    // A discount code is consumed only once a paid session has produced a
    // valid order — same idempotency boundary as the loyalty redemption above.
    if (csRecord.discountCodeId && oversoldItems.length === 0) {
      await recordDiscountCodeUse(tx, {
        discountCodeId: csRecord.discountCodeId,
        sellerId: ownerId,
        customerKey: buyerId ?? `guest:${guestEmail}`,
        orderId: order.id,
        appliedAmountCents: csRecord.discountCodeAmountCents ?? 0,
      });
    }

    // Affiliate program: if the buyer used a creator's code or arrived through
    // a creator's link, record the commission (lib/affiliate). Additive and
    // isolated in a savepoint: no affiliate, or any failure here, leaves the
    // order and payment exactly as they were.
    if (oversoldItems.length === 0) {
      try {
        await tx.transaction((sp) => attributeAffiliateOrder(sp as any, {
          orderId: order.id,
          sellerId: ownerId,
          buyerId: buyerId ?? null,
          guestEmail: guestEmail ?? null,
          subtotalCents,
          sellerDiscountCents,
          discountCodeId: csRecord.discountCodeId ?? null,
          paidAt: successfulPaymentAt,
        }));
      } catch (affiliateError) {
        logger.error({ err: affiliateError, orderId: order.id }, "Affiliate attribution failed; order unaffected");
      }
    }

    // Record the purchase reward in the same transaction as the confirmed
    // order. A cancellation cannot land between the order commit and award.
    if (oversoldItems.length === 0) {
      await awardPurchasePoints(order, tx);
    }

    // Step 5: Insert order items (from original cart, not aggregated map, to preserve line detail)
    const insertedItems = await tx.insert(orderItems).values(
      rawItems.map((item) => ({
        orderId:      order.id,
        variantId:    item.variantId,
        productName:  item.productName,
        variantLabel: item.variantLabel || null,
        quantity:     item.quantity,
        priceCents:   item.priceCents,
        bundleId:     typeof item.bundleId === "string" && item.bundleId ? item.bundleId : null,
      })),
    ).returning({ id: orderItems.id, variantId: orderItems.variantId, quantity: orderItems.quantity });

    // Numbered runs: each unit takes the next number, in payment order.
    // Isolated in a savepoint like the affiliate step: a failure here leaves
    // the order and payment exactly as they were (the piece just has no number).
    if (oversoldItems.length === 0) {
      try {
        await tx.transaction((sp) => assignEditionNumbers(sp as any, insertedItems));
      } catch (editionError) {
        logger.error({ err: editionError, orderId: order.id }, "Numbered-run assignment failed; order unaffected");
      }
    }

    // Delivery guarantee: stamp the 15-day / 60-day deadlines now, in the same
    // transaction as the order and its items.
    if (oversoldItems.length === 0) {
      await stampDeliveryDeadlines(tx, order.id, successfulPaymentAt);
    }

    // Mystery boxes: pick each box unit's item and decrement its stock, in
    // this transaction (savepoint; never fails the order — lib/mysteryBox.ts).
    if (oversoldItems.length === 0) {
      await applyMysteryBoxPicks(tx as any, order.id, ownerId);
    }

    // Step 6: stock was already reserved (decremented) above — either by the
    // one-page checkout's own hold (stockAlreadyReserved, committed via
    // commitStockReservation) or by reserveStockForOrder — in the same
    // transaction as this order/items insert. If oversold: zero decrements
    // were committed — inventory stays intact. Stripe refund is issued
    // outside this transaction.

    // Low/out-of-stock alerts are sent after this transaction commits (below),
    // through the same notifyStockLevelChanged path as a manual stock edit, so
    // they push and re-arm — and a feed-insert conflict can never roll back
    // the paid order.
  });

  // Funnel analytics: the authoritative "purchase completed" (no-op without
  // POSTHOG_API_KEY; never throws). Amount is bucketed, never exact.
  if (createdOrderId && oversoldItems.length === 0) {
    captureServerEvent("purchase_completed", buyerId, {
      amount_bucket: amountBucket(totalCents),
      currency: typeof session.currency === "string" ? session.currency.toLowerCase() : "usd",
      item_count: cartItems.reduce((n, i) => n + i.quantity, 0),
      charge_model: chargeModel,
      is_guest: !buyerId,
    });
    await notifyLowStockAfterOrder(cartItems).catch((err) =>
      logger.warn({ err, orderId: createdOrderId }, "Low-stock alert after order failed"),
    );
  }
  // The canonical, server-validated announcement runs below after live
  // attribution is resolved; don't broadcast the same purchase twice.

  // ── Issue Stripe refund for oversold orders ───────────────────────────────
  if (oversoldItems.length > 0) {
    logger.error(
      { stripeSessionId: sessionId, itemCount: oversoldItems.length },
      "Oversold order after payment; issuing refund",
    );
    if (piId && createdOrderId) {
      try {
        const refund = await refundOrder({
          orderId: createdOrderId,
          reason: "oversold",
          initiatedBy: "system:checkout-webhook",
          idempotencyKey: `oversold/${createdOrderId}`,
          cancelOrder: {
            reason: "out_of_stock",
            notes: "An item sold out while you were paying, so you were refunded automatically.",
            restock: false,
          },
        });
        logger.info({ paymentIntentId: piId, stripeSessionId: sessionId }, "Automatic refund issued for oversold order");
        // Until now the buyer only learned this by email.
        if (!refund.duplicate) {
          const [cancelled] = await db.select({ orderNumber: orders.orderNumber })
            .from(orders).where(eq(orders.id, createdOrderId)).limit(1);
          if (cancelled) {
            await notifySellerOrderOversold({
              sellerId: ownerId,
              orderId: createdOrderId,
              orderNumber: cancelled.orderNumber,
              refundedCents: refund.amountCents,
              productNames: oversoldItems,
            });
          }
          if (cancelled && buyerId) {
            await notifyBuyerOrderCancelled({
              buyerId,
              orderId: createdOrderId,
              orderNumber: cancelled.orderNumber,
              refundedCents: refund.amountCents,
              reason: "sold_out",
            });
          }
        }
      } catch (refundErr) {
        // The order stays refund_pending (visible for review). A webhook
        // retry or a person can re-run it with the same idempotency key.
        logger.error({ err: refundErr, paymentIntentId: piId, stripeSessionId: sessionId }, "Automatic refund for oversold order failed");
      }
    }
  } else {
    logger.info({ orderId: createdOrderId, buyerId: buyerId ?? undefined, isGuest: !buyerId, stripeSessionId: sessionId }, "Order created from paid checkout");
    // A live-auction win was paid: record the order on the auction (never throws).
    if (createdOrderId) await markAuctionPaid(csRecord.id, createdOrderId);

    // Seller-only Radar risk flags. Best effort: enrichOrderRisk never throws.
    if (createdOrderId) {
      await enrichOrderRisk(dbEnrichDeps, {
        orderId: createdOrderId,
        buyerId: buyerId ?? null,
        guestEmail,
        totalCents,
        shippingCountry: shippingAddress?.country ?? null,
        radar: chargeDetails.radar ?? null,
      });
    }

    // For You: a purchase is the strongest taste signal (seller + style of the content that sold it).
    if (buyerId) {
      void recordPurchaseSignals({ buyerId, sellerId: ownerId, variantIds: rawItems.map((i) => i.variantId) });
    }

    if (createdOrderId) {
      // Seller dashboard Live map: ping the order's city on any open
      // dashboard. City level only; never throws (see broadcastOrderCity).
      broadcastOrderCity(ownerId, shippingAddress);

      const [createdOrder] = await db
        .select({
          id: orders.id,
          ownerId: orders.ownerId,
          orderNumber: orders.orderNumber,
          totalCents: orders.totalCents,
        })
        .from(orders)
        .where(eq(orders.id, createdOrderId))
        .limit(1);

      if (createdOrder) {
        try {
          const lineItems = await db
            .select({ images: products.images, productName: orderItems.productName })
            .from(orderItems)
            .innerJoin(productVariants, eq(productVariants.id, orderItems.variantId))
            .innerJoin(products, eq(products.id, productVariants.productId))
            .where(eq(orderItems.orderId, createdOrderId));
          const firstItem = lineItems[0];
          // "Maya bought Desires Tee": the buyer's profile name, or the
          // shipping name a guest typed at checkout. Never a made-up name.
          const buyerProfile = buyerId ? (await profilesById([buyerId])).get(buyerId) : undefined;
          const buyerName = buyerProfile && !buyerProfile.deleted && !buyerProfile.suspended
            ? buyerProfile.name
            : shippingAddress?.name ?? null;
          const [firstPaidOrder] = await db
            .select({ id: orders.id })
            .from(orders)
            .where(and(eq(orders.ownerId, createdOrder.ownerId), sql`${orders.paidAt} IS NOT NULL`))
            .orderBy(orders.createdAt, orders.id)
            .limit(1);
          const copy = newOrderCopy({
            buyerName,
            productName: firstItem?.productName,
            itemCount: lineItems.length,
            orderNumber: createdOrder.orderNumber,
            totalCents: createdOrder.totalCents,
            firstSale: firstPaidOrder?.id === createdOrder.id,
          });
          const [sellerPrefs] = await db
            .select({ preferences: users.notificationPreferences })
            .from(users)
            .where(eq(users.clerkId, createdOrder.ownerId))
            .limit(1);
          await publishNotification({
            userId: createdOrder.ownerId,
            category: "orders",
            type: "new_order_received",
            title: copy.title,
            body: copy.body,
            targetId: createdOrderId,
            targetType: "order",
            targetImageUrl: productThumbnail(firstItem?.images),
            ...newOrderPushDelivery(sellerPrefs?.preferences),
            pushCategoryId: "new_order",
            // "New order · $98" / product name: short enough for Apple Watch
            // (nativeSurfaces flag only).
            ...(await salePingPushFields({
              totalCents: createdOrder.totalCents,
              productName: firstItem?.productName,
              itemCount: lineItems.length,
              orderNumber: createdOrder.orderNumber,
            })),
          });
          // The buyer's side of the same event (guest checkouts have no feed).
          if (buyerId) {
            await notifyBuyerOrderConfirmed({
              buyerId,
              orderId: createdOrderId,
              orderNumber: createdOrder.orderNumber,
              totalCents: createdOrder.totalCents,
              targetImageUrl: productThumbnail(firstItem?.images),
              productName: firstItem?.productName,
              itemCount: lineItems.length,
            });
          }
        } catch (err) {
          // The order is committed even if notification delivery is unavailable.
          logger.error({ err, orderId: createdOrderId }, "New order notification delivery failed");
        }
      }

      try {
        await sendOrderConfirmationForOrder(createdOrderId);
      } catch (err) {
        logger.error({ err, orderId: createdOrderId }, "Order confirmation email delivery failed");
      }

      // The seller's conversion tracking (Checkout settings → Additional
      // scripts): a server-to-server Purchase event per configured provider.
      // Best effort, never blocks the order (lib/conversionTracking.ts).
      void sendPurchaseConversions(createdOrderId);
      // Bought from a live: the host (and the room) see it right away.
      if (sourceLiveStreamId) await announceLivePurchase(createdOrderId, csRecord.id);

      // This buyer now has a real paid order with this seller — if a
      // pending message request from this buyer is sitting in the seller's
      // Requests, it's exactly the condition that routes it to the
      // seller's main inbox instead (lib/conversationRouting.ts).
      try {
        await promotePendingRequestsOnOrder(buyerId, ownerId);
      } catch (err) {
        logger.error({ err, orderId: createdOrderId }, "Pending-request promotion on paid order failed");
      }

      // Fulfillment via Shopify (opt-in): forward this paid order to the
      // seller's Shopify store if they've linked products and turned it on.
      // Fire-and-forget — a failure here never blocks the paid order itself;
      // forwardOrderToShopifyIfLinked marks its own row 'failed' for retry.
      setImmediate(() => {
        forwardOrderToShopifyIfLinked(createdOrderId!).catch((err) => {
          logger.error({ err, orderId: createdOrderId }, "Shopify order forwarding failed");
        });
      });

      try {
        await applyThreadCashSellerTopup(stripe, createdOrderId);
      } catch (err) {
        logger.error({ err, orderId: createdOrderId }, "Thread Cash seller top-up failed");
      }
      try {
        await applyLoyaltySellerTopup(stripe, createdOrderId);
      } catch (err) {
        logger.error({ err, orderId: createdOrderId }, "Loyalty seller top-up failed");
      }

      await qualifyReferralForOrderSafe(createdOrderId); // referral: inviter's Thread Cash on first paid order (idempotent)

      // One-page checkout: pay the seller their share now (separate charges
      // and transfers). A failure is retried by webhook redelivery and the
      // money sweep; the money stays in seller_held until then.
      if (chargeModel === "transfer") {
        try {
          await settleTransferOrder(createdOrderId);
        } catch (err) {
          logger.error({ err, orderId: createdOrderId }, "Cart order transfer failed");
        }
      }
    }

    // Held preorder funds were deposited to the drop's wallet and ledger in
    // the order transaction above (recordOrderPaid) — never as a separate,
    // skippable step.
  }
}

/**
 * Paid Checkout Sessions are the confirmation point for buyer purchases.
 * A retry can arrive after the order transaction committed, so this helper is
 * also called for an existing order before the webhook exits.
 */
async function awardPurchasePoints(order: {
  id: string;
  buyerId: string | null;
  totalCents: number;
  status: string;
}, transaction?: any): Promise<void> {
  if (
    !order.buyerId ||
    order.status === "refund_pending" ||
    order.status === "cancelled"
  ) {
    return;
  }

  const points = Math.floor(order.totalCents / 100);
  if (points < 1) {
    return;
  }

  await awardLoyaltyPointsOnce({
    buyerId: order.buyerId,
    points,
    source: "order_earn",
    referenceId: order.id,
    note: `Purchase reward for order ${order.id}`,
  }, transaction);
}

// ── Seller subscription handlers ────────────────────────────────────────────

/**
 * Handles customer.subscription.created and customer.subscription.updated.
 * Looks up the seller by stripeCustomerId and syncs their subscription status.
 */
async function handleSubscriptionUpdated(sub: any, previousAttributes: Record<string, unknown> | null = null) {
  const customerId: string =
    typeof sub.customer === "string" ? sub.customer : sub.customer?.id;
  if (!customerId) {
    logger.warn({ subscriptionId: sub.id }, "Subscription update missing customer ID");
    return;
  }
  const [before] = await db.select({
    clerkId: users.clerkId, status: users.subscriptionStatus, planId: users.subscriptionPlanId, subscriptionId: users.subscriptionId,
  }).from(users).where(eq(users.stripeCustomerId, customerId)).limit(1);

  // Stripe does not guarantee delivery order. A canceled subscription never
  // comes back, so (a) a late created/updated event for a subscription we
  // already recorded as canceled, and (b) a terminal event for a subscription
  // that is no longer the seller's current one, must not overwrite the row
  // (either would re-grant a dead plan or point users.subscription_id back
  // at a dead subscription).
  const TERMINAL = ["canceled", "incomplete_expired"];
  if (before?.subscriptionId) {
    const sameSub = before.subscriptionId === sub.id;
    if (sameSub && before.status === "canceled" && !TERMINAL.includes(sub.status)) {
      logger.info({ subscriptionId: sub.id, subscriptionStatus: sub.status }, "Ignoring stale event for a canceled subscription");
      return;
    }
    if (!sameSub && TERMINAL.includes(sub.status)) {
      logger.info({ subscriptionId: sub.id, current: before.subscriptionId }, "Ignoring terminal event for a superseded subscription");
      return;
    }
  }

  // Determine plan from the price lookup_key on the first subscription item
  const lookupKey: string | undefined = sub.items?.data?.[0]?.price?.lookup_key;
  // Unknown or absent keys intentionally do not overwrite the persisted plan.
  const planId = sellerPlanFromStripeLookupKey(lookupKey);

  const periodEnd: Date | null = sub.current_period_end
    ? new Date(sub.current_period_end * 1000)
    : null;
  const trialStartedAt: Date | null = typeof sub.trial_start === "number"
    ? new Date(sub.trial_start * 1000)
    : null;
  const trialEndsAt: Date | null = typeof sub.trial_end === "number"
    ? new Date(sub.trial_end * 1000)
    : null;

  await db.update(users).set({
    subscriptionId:     sub.id,
    subscriptionStatus: dunningAwareStatus(sub),
    ...(planId    ? { subscriptionPlanId:     planId    } : {}),
    ...(periodEnd ? { subscriptionPeriodEnd:  periodEnd } : {}),
    ...(trialStartedAt ? { subscriptionTrialStartedAt: trialStartedAt } : {}),
    ...(trialEndsAt ? { subscriptionTrialEndsAt: trialEndsAt } : {}),
    // The past_due grace period (planCatalogue PAST_DUE_GRACE_DAYS) runs from
    // the first past_due event; any other status clears it (BT-002).
    subscriptionPastDueSince: sub.status === "past_due"
      ? sql`COALESCE(${users.subscriptionPastDueSince}, now())`
      : null,
    subscriptionCancelAtPeriodEnd: sub.cancel_at_period_end === true,
    updatedAt: new Date(),
  }).where(eq(users.stripeCustomerId, customerId));

  // One trial per person, device and card (lib/sellerTrial.ts).
  if (before?.clerkId && sub.status === "trialing" && stripe) {
    try {
      await checkStripeTrial(stripe as any, sub, before.clerkId);
    } catch (err) {
      logger.error({ err, subscriptionId: sub.id }, "Trial claim check failed");
    }
  }

  // Downgrade / upgrade / lapse: fit live listings to the plan (lib/planProductSync.ts).
  syncProductsToPlanSoon(before?.clerkId);

  if (before?.clerkId) {
    for (const { event, props } of stripeSubscriptionEvents({
      sub, plan: planId ?? before.planId, previousStatus: before.status, previousAttributes,
    })) captureServerEvent(event, before.clerkId, props);
  }

  logger.info(
    { subscriptionId: sub.id, customerId, subscriptionStatus: sub.status, planId },
    "Subscription updated",
  );
}

/**
 * Warns a seller before Stripe converts their free trial into a paid
 * subscription. Push delivery is optional: sendPushToUser silently returns
 * when the seller has no registered device token.
 */
export async function handleSubscriptionTrialWillEnd(sub: any, eventId: string): Promise<void> {
  const customerId: string =
    typeof sub.customer === "string" ? sub.customer : sub.customer?.id;
  if (!customerId) {
    logger.warn({ subscriptionId: sub.id }, "Trial-ending event missing customer ID");
    return;
  }

  const [seller] = await db
    .select({ clerkId: users.clerkId })
    .from(users)
    .where(eq(users.stripeCustomerId, customerId))
    .limit(1);
  if (!seller) {
    logger.warn(
      { subscriptionId: sub.id, customerId },
      "Trial-ending event received for an unknown seller",
    );
    return;
  }

  const trialEndUnix = typeof sub.trial_end === "number" ? sub.trial_end : null;
  if (!trialEndUnix) {
    logger.warn(
      { subscriptionId: sub.id, customerId },
      "Trial-ending event missing trial end date",
    );
    return;
  }

  // Stripe's trial_will_end event is normally emitted three days before the
  // end of the trial. The trial reminder is sent by the scheduled
  // worker from the persisted trial window; do not send this early event in
  // production or it would violate the one-reminder contract. The fallback
  // keeps compatibility with legacy webhook payloads that lack trial_start.
  if (typeof sub.trial_start === "number") {
    await db.update(users).set({
      subscriptionTrialStartedAt: new Date(sub.trial_start * 1000),
      subscriptionTrialEndsAt: new Date(trialEndUnix * 1000),
      updatedAt: new Date(),
    }).where(eq(users.stripeCustomerId, customerId));
    logger.info({ subscriptionId: sub.id, customerId }, "Persisted trial window for scheduled day-four reminder");
    return;
  }

  const amountCents = (sub.items?.data ?? []).reduce((total: number, item: any) => {
    const unitAmount = item.price?.unit_amount;
    if (typeof unitAmount !== "number") return total;
    const quantity = typeof item.quantity === "number" ? item.quantity : 1;
    return total + unitAmount * quantity;
  }, 0);
  const amount = `$${(amountCents / 100).toFixed(2).replace(/\.00$/, "")}`;
  const trialEnd = new Date(trialEndUnix * 1000).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });

  const [recorded] = await db
    .insert(stripeTrialWarningEvents)
    .values({ eventId })
    .onConflictDoNothing()
    .returning({ eventId: stripeTrialWarningEvents.eventId });
  if (!recorded) {
    logger.info(
      { eventId, subscriptionId: sub.id, customerId },
      "Skipping replayed seller trial-ending push notification",
    );
    return;
  }

  try {
    await sendPushToUser(seller.clerkId, {
      title: "Your free trial ends soon",
      body: `Your free trial ends in 3 days — you'll be charged ${amount} on ${trialEnd} unless you cancel.`,
      data: {
        notificationId: stableNotificationId("subscription-trial-ending", sub.id, seller.clerkId),
        type: "subscription_trial_will_end",
        route: "/subscription",
      },
    });
  } catch (err) {
    // The marker must not turn a failed attempt into a permanently suppressed
    // warning. The outer Stripe ledger will also mark this delivery failed so
    // Stripe can retry it.
    await db
      .delete(stripeTrialWarningEvents)
      .where(eq(stripeTrialWarningEvents.eventId, eventId))
      .catch((cleanupErr) => {
        logger.error(
          { err: cleanupErr, eventId },
          "Could not release failed trial-warning event marker",
        );
      });
    throw err;
  }

  logger.info(
    { eventId, subscriptionId: sub.id, customerId, clerkId: seller.clerkId, trialEnd, amountCents },
    "Seller trial-ending push notification sent",
  );
}

/**
 * Handles a failed invoice for a seller's Stripe-billed platform subscription.
 * Stripe will emit subscription.updated with the authoritative subscription
 * status; this event is responsible for making the recovery path visible.
 */
export async function handleInvoicePaymentFailed(invoice: any): Promise<void> {
  const customerId: string | undefined =
    typeof invoice.customer === "string" ? invoice.customer : invoice.customer?.id;
  const invoiceSubscriptionId: string | undefined = subscriptionIdOfInvoice(invoice);
  if (!customerId) {
    logger.warn({ invoiceId: invoice.id }, "Failed subscription invoice missing customer ID");
    return;
  }
  if (!invoiceSubscriptionId) {
    logger.info(
      { invoiceId: invoice.id, customerId },
      "Ignoring failed invoice because it is not subscription-backed",
    );
    return;
  }

  const [seller] = await db
    .select({ clerkId: users.clerkId, email: users.email, planId: users.subscriptionPlanId, subscriptionId: users.subscriptionId })
    .from(users)
    .where(eq(users.stripeCustomerId, customerId))
    .limit(1);
  if (!seller) {
    logger.warn(
      { invoiceId: invoice.id, customerId },
      "Failed subscription invoice received for an unknown seller",
    );
    return;
  }
  if (!seller.subscriptionId || seller.subscriptionId !== invoiceSubscriptionId) {
    logger.info(
      {
        invoiceId: invoice.id,
        customerId,
        invoiceSubscriptionId,
        storedSubscriptionId: seller.subscriptionId,
      },
      "Ignoring failed invoice because it does not match the seller platform subscription",
    );
    return;
  }

  // Retry notice (in-app + push + email) or, after the last retry, pause the
  // plan — lib/billing/dunning.ts documents the attempt_count rules.
  await applyDunningOnPaymentFailed(invoice, seller, invoiceSubscriptionId);

  logger.info(
    {
      event: "invoice.payment_failed",
      invoiceId: invoice.id,
      customerId,
      clerkId: seller.clerkId,
      subscriptionId: invoiceSubscriptionId,
      attemptCount: invoice.attempt_count,
      nextPaymentAttempt: invoice.next_payment_attempt,
    },
    "Seller subscription payment failed",
  );
}

/**
 * Handles customer.subscription.deleted.
 * Marks the seller as canceled and resets them to the free Starter plan.
 */
async function handleSubscriptionDeleted(sub: any) {
  const customerId: string =
    typeof sub.customer === "string" ? sub.customer : sub.customer?.id;
  if (!customerId) return;

  const [seller] = await db.select({ clerkId: users.clerkId, planId: users.subscriptionPlanId, subscriptionId: users.subscriptionId })
    .from(users).where(eq(users.stripeCustomerId, customerId)).limit(1);

  // Same rule as handleInvoicePaymentFailed: only the seller's current
  // platform subscription may end their plan. Deleting a superseded or
  // duplicate subscription must not downgrade a seller whose newer one is live.
  if (seller?.subscriptionId && sub.id && seller.subscriptionId !== sub.id) {
    logger.info({ subscriptionId: sub.id, current: seller.subscriptionId, customerId }, "Ignoring deletion of a non-current subscription");
    return;
  }

  await db.update(users).set({
    subscriptionStatus: "canceled",
    subscriptionPlanId: "starter",
    subscriptionPastDueSince: null,
    subscriptionCancelAtPeriodEnd: false,
    updatedAt: new Date(),
  }).where(eq(users.stripeCustomerId, customerId));

  syncProductsToPlanSoon(seller?.clerkId);

  if (seller?.clerkId) {
    const ended = stripeSubscriptionEndedEvent(seller.planId);
    captureServerEvent(ended.event, seller.clerkId, ended.props);
  }

  logger.info({ subscriptionId: sub.id, customerId }, "Subscription deleted");
}

// ─── Stripe Identity handlers ─────────────────────────────────────────────────

async function handleIdentityVerified(session: any) {
  const clerkId: string | undefined = session.metadata?.seller_clerk_id;
  if (!clerkId) {
    logger.warn({ verificationSessionId: session.id }, "Verified identity session missing seller ID");
    return;
  }

  await db
    .update(users)
    .set({
      verified: true,
      verificationStatus: "verified",
      updatedAt: new Date(),
    })
    .where(eq(users.clerkId, clerkId));

  // Push notification to seller
  try {
    await db.insert(notificationsFeed).values({
      userId: clerkId,
      category: "system",
      type: "verification_verified",
      title: "You're verified",
      body: "Your verified badge now shows on your store.",
    });
  } catch {
    // Non-critical
  }

  logger.info({ sellerId: clerkId, verificationSessionId: session.id }, "Seller verified via Stripe Identity");
}

async function handleIdentityFailed(session: any) {
  const clerkId: string | undefined = session.metadata?.seller_clerk_id;
  if (!clerkId) {
    logger.warn({ verificationSessionId: session.id }, "Failed identity session missing seller ID");
    return;
  }

  const lastError = session.last_error;
  const reason = lastError?.reason ?? "unknown";

  await db
    .update(users)
    .set({
      verificationStatus: "failed",
      updatedAt: new Date(),
    })
    .where(eq(users.clerkId, clerkId));

  // Notify seller so they know to retry
  try {
    await db.insert(notificationsFeed).values({
      userId: clerkId,
      category: "system",
      type: "verification_failed",
      title: "Verification didn't go through",
      body: "We couldn't verify your identity. Try again.",
    });
  } catch {
    // Non-critical
  }

  logger.info({ sellerId: clerkId, verificationSessionId: session.id, reason }, "Seller identity verification requires input");
}

// ─── Dispute handlers ─────────────────────────────────────────────────────────
// The logic lives in lib/disputes/webhook.ts so it can be tested without a
// database; this wires in the real store, ledger and notification publisher.

async function handleDisputeEvent(event: { id: string; type: string; created?: number; data: { object: any } }) {
  await processDisputeEvent(event, buildDisputeDeps(async (notification) => {
    await publishNotification(notification);
    // The idempotent processor claims delivery for the whole event. Preserve
    // shared-cart alerts: every affected seller needs to know their payout
    // was paused, even though only one seller owns the dispute response.
    if (event.type !== "charge.dispute.created") return;
    const { covered } = await resolveDisputeOrders(
      stripeReferenceId(event.data.object.payment_intent),
      stripeReferenceId(event.data.object.charge),
      event.data.object.amount ?? 0,
    );
    const notified = new Set([notification.userId]);
    for (const order of covered) {
      if (notified.has(order.ownerId)) continue;
      notified.add(order.ownerId);
      await publishNotification({
        ...notification,
        userId: order.ownerId,
        targetType: "order",
        targetId: order.id,
        cta: `/order-detail?id=${encodeURIComponent(order.id)}`,
        body: `The payment covering order #${order.orderNumber} has a dispute. Its payout is paused while the dispute is reviewed.`,
      });
    }
  }));
  if (event.type === "charge.dispute.closed" && event.data.object.status === "lost") {
    // Undo any pre-recovery withdrawal posting before adopting the final-loss
    // ledger. Both operations have persistent idempotency keys across retries.
    await recordDisputeReinstatement({ stripeDisputeId: event.data.object.id });
    await recordLostChargeback(event.data.object);
  } else if (event.type === "charge.dispute.funds_reinstated") {
    await reinstateLostChargeback(event.data.object);
  }
  // Delivery-guarantee hold: pause/resume the order's payout while a dispute is open.
  if (["charge.dispute.created", "charge.dispute.updated", "charge.dispute.closed"].includes(event.type)) {
    await applyDisputePauseByDisputeId(event.data.object.id, event.data.object.status);
  }
}

/**
 * The order (and seller) a dispute is recorded against, plus every order the
 * disputed payment covered. A cart PaymentIntent can pay several sellers'
 * orders: the dispute row goes to the order whose charge matches the
 * disputed amount (else the largest), and every covered order is paused and
 * its seller told.
 */
async function resolveDisputeOrders(
  paymentIntentId: string | null,
  chargeId: string | null,
  amountCents: number,
) {
  const covered = await ordersForDisputedPayment(paymentIntentId, chargeId);
  const exact = covered.filter((o) => (o.grossChargedCents || o.totalCents) === amountCents);
  const primary = exact.length === 1
    ? exact[0]
    : [...covered].sort((a, b) => (b.grossChargedCents || b.totalCents) - (a.grossChargedCents || a.totalCents))[0];
  return { primary: primary ?? null, covered };
}

async function handleDisputeCreated(dispute: any) {
  const dueBy = dispute.evidence_details?.due_by
    ? new Date(dispute.evidence_details.due_by * 1000)
    : null;

  const { primary, covered } = await resolveDisputeOrders(
    dispute.payment_intent ?? null,
    dispute.charge ?? null,
    dispute.amount ?? 0,
  );
  const sellerId = primary?.ownerId ?? "unknown";
  const orderId = primary?.id ?? null;

  // Build human-readable claim from reason
  const reasonLabels: Record<string, string> = {
    credit_not_processed:    "Customer claims they did not receive a refund.",
    duplicate:               "Customer claims this is a duplicate charge.",
    fraudulent:              "Customer reports this as an unauthorized charge.",
    general:                 "Customer filed a general dispute.",
    product_not_received:    "Customer claims the product was not received.",
    product_unacceptable:    "Customer claims the product was defective or not as described.",
    subscription_canceled:   "Customer claims they canceled their subscription.",
    unrecognized:            "Customer does not recognize this charge.",
  };
  const customerClaim = reasonLabels[dispute.reason] ?? `Dispute filed: ${dispute.reason}`;

  const [inserted] = await db
    .insert(disputes)
    .values({
      stripeDisputeId:       dispute.id,
      stripeChargeId:        dispute.charge ?? null,
      stripePaymentIntentId: dispute.payment_intent ?? null,
      orderId,
      sellerId,
      amountCents:           dispute.amount,
      currency:              dispute.currency,
      reason:                dispute.reason,
      status:                mapDisputeStatus(dispute.status),
      evidenceDueBy:         dueBy,
      stripeEvidenceDetails: dispute.evidence_details ?? {},
      isChargeRefundable:    dispute.is_charge_refundable ?? true,
      networkReasonCode:     dispute.network_reason_code ?? null,
      customerClaim,
    })
    .onConflictDoNothing()
    .returning({ id: disputes.id });

  for (const order of covered) await applyDisputePause(order.id, dispute.status);

  // First delivery only (a retried event inserts nothing): tell each seller
  // whose order the disputed payment covered. The recorded seller can open
  // the dispute to respond; others see the paused order.
  if (inserted) {
    const notified = new Set<string>();
    for (const order of covered) {
      if (notified.has(order.ownerId)) continue;
      notified.add(order.ownerId);
      const isPrimary = order.id === orderId;
      await notifySellerDisputeOpened({
        sellerId: order.ownerId,
        orderId: order.id,
        orderNumber: order.orderNumber,
        disputeId: isPrimary ? inserted.id : null,
        amountCents: isPrimary ? dispute.amount : (order.grossChargedCents || order.totalCents),
        reason: dispute.reason ?? null,
        evidenceDueBy: dueBy,
      });
    }
  }
  logger.info({ disputeId: dispute.id, sellerId, orderId, coveredOrders: covered.length, reason: dispute.reason }, "Dispute created");
}

async function handleDisputeUpdated(stripeDispute: any) {
  const dueBy = stripeDispute.evidence_details?.due_by
    ? new Date(stripeDispute.evidence_details.due_by * 1000)
    : null;

  await db
    .update(disputes)
    .set({
      status:                mapDisputeStatus(stripeDispute.status),
      evidenceDueBy:         dueBy,
      stripeEvidenceDetails: stripeDispute.evidence_details ?? {},
      updatedAt:             new Date(),
    })
    .where(eq(disputes.stripeDisputeId, stripeDispute.id));
  await applyDisputePauseByDisputeId(stripeDispute.id, stripeDispute.status);

  logger.info({ disputeId: stripeDispute.id, disputeStatus: stripeDispute.status }, "Dispute updated");
}

async function handleDisputeClosed(stripeDispute: any) {
  const outcome = mapDisputeStatus(stripeDispute.status);
  const [before] = await db.select({ status: disputes.status }).from(disputes)
    .where(eq(disputes.stripeDisputeId, stripeDispute.id)).limit(1);
  const [closed] = await db
    .update(disputes)
    .set({
      status:    outcome,
      updatedAt: new Date(),
    })
    .where(eq(disputes.stripeDisputeId, stripeDispute.id))
    .returning();
  await applyDisputePauseByDisputeId(stripeDispute.id, stripeDispute.status);

  // Lost: the seller's share that is still held is never paid out; what was
  // already paid out (+ Stripe's fee) is pulled back or recovered from their
  // next payouts. Idempotent per (dispute, order); Stripe failures inside
  // never throw — the debt just stays open.
  if (stripeDispute.status === "lost") await recordLostChargeback(stripeDispute);

  // Tell the seller how it ended (once: a retried event finds the outcome
  // already recorded).
  if (closed && before?.status !== outcome && closed.sellerId !== "unknown") {
    const [order] = closed.orderId
      ? await db.select({ orderNumber: orders.orderNumber }).from(orders).where(eq(orders.id, closed.orderId)).limit(1)
      : [];
    await notifySellerDisputeClosed({
      sellerId: closed.sellerId,
      orderId: closed.orderId,
      orderNumber: order?.orderNumber ?? null,
      disputeId: closed.id,
      amountCents: closed.amountCents,
      outcome,
    });
  }

  logger.info({ disputeId: stripeDispute.id, disputeStatus: stripeDispute.status }, "Dispute closed");
}

/**
 * checkout.session.completed for a freelancer job escrow payment.
 * Marks the job paid; the payout transfer happens later, when the hirer
 * approves the delivery or it auto-releases (see lib/freelancerRelease.ts).
 */
async function handleFreelancerJobPaid(session: any, jobIdOverride?: string) {
  const jobId: string = jobIdOverride ?? session.metadata?.["freelancerJobId"] ?? "";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobId)) {
    logger.error({ stripeSessionId: session.id }, "Freelancer job payment has invalid job ID");
    return;
  }
  const piId: string | null =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : session.payment_intent?.id ?? null;

  const [updated] = await db
    .update(freelancerJobs)
    .set({
      paymentStatus: "paid",
      ...(piId ? { stripePaymentIntentId: piId } : {}),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(freelancerJobs.id, jobId),
        eq(freelancerJobs.paymentStatus, "unpaid"),
        ne(freelancerJobs.status, "cancelled"),
      ),
    )
    .returning({ id: freelancerJobs.id });

  if (updated) {
    logger.info({ jobId, stripeSessionId: session.id }, "Freelancer job marked paid");
    return;
  }

  // Late payment for a cancelled job → refund it instead of recording it.
  const [job] = await db
    .select()
    .from(freelancerJobs)
    .where(eq(freelancerJobs.id, jobId))
    .limit(1);
  if (job && job.status === "cancelled" && job.paymentStatus !== "refunded" && piId && stripe) {
    try {
      await refundJobPayment(stripe, {
        jobId,
        paymentIntentId: piId,
        context: "webhook_after_cancel",
      });
      await db
        .update(freelancerJobs)
        .set({ paymentStatus: "refunded", stripePaymentIntentId: piId, updatedAt: new Date() })
        .where(eq(freelancerJobs.id, jobId));
      logger.info({ jobId, stripeSessionId: session.id }, "Late freelancer job payment refunded after cancellation");
    } catch (refundErr) {
      logger.error({ err: refundErr, jobId, stripeSessionId: session.id }, "Late freelancer job payment refund failed");
    }
    return;
  }

  logger.info({ jobId, stripeSessionId: session.id }, "Freelancer job already paid or not found; skipping");
}

/**
 * Handles payout.paid for a seller's connected account: the seller's money has
 * reached their bank. Distinct from the manufacturer payout-readiness alerts.
 * One alert per Stripe payout (partial unique index on payout_sent).
 */
async function handleSellerPayoutPaid(payout: any, connectedAccountId?: string | null) {
  if (!connectedAccountId || typeof payout?.id !== "string") return;
  const [seller] = await db
    .select({ clerkId: users.clerkId, email: users.email })
    .from(users)
    .where(eq(users.stripeAccountId, connectedAccountId))
    .limit(1);
  if (!seller) return;

  const amount = typeof payout.amount === "number" ? payout.amount : 0;
  const currency = typeof payout.currency === "string" ? payout.currency.toUpperCase() : "USD";
  const formatted = currency === "USD"
    ? `$${(amount / 100).toFixed(2)}`
    : `${(amount / 100).toFixed(2)} ${currency}`;
  try {
    await publishNotification({
      userId: seller.clerkId,
      category: "orders",
      type: "payout_sent",
      title: "Payout sent",
      body: `${currency === "USD" ? formatMoney(amount) : formatted} sent to your bank.`,
      targetId: payout.id,
      targetType: "payout",
      pushCategory: "payout",
    });
  } catch (err) {
    logger.error({ err, payoutId: payout.id }, "Seller payout notification failed");
  }

  // Payout email — Settings → Notifications → Email (Payouts). The Resend
  // idempotency key makes a retried webhook a no-op.
  try {
    if (seller.email && await isChannelEnabledForUser(seller.clerkId, "payout", "email")) {
      await sendPayoutEmail({ to: seller.email, amountCents: amount, currency, payoutId: payout.id });
    }
  } catch (err) {
    logger.error({ err, payoutId: payout.id }, "Seller payout email failed");
  }
}

async function handleAccountUpdated(account: any, providerEventId?: string) {
  const stripeAccountId: string  = account.id;
  const chargesEnabled:  boolean = account.charges_enabled ?? false;
  const payoutsEnabled:  boolean = account.payouts_enabled ?? false;
  const detailsSubmitted: boolean = account.details_submitted ?? false;
  const manufacturerReadiness = connectReadiness(account);

  const status =
    chargesEnabled && payoutsEnabled
      ? "active"
      : detailsSubmitted
      ? "restricted"
      : "pending";

  const [sellerBefore] = await db
    .select({ clerkId: users.clerkId, stripeAccountStatus: users.stripeAccountStatus })
    .from(users)
    .where(eq(users.stripeAccountId, stripeAccountId))
    .limit(1);

  await db
    .update(users)
    .set({ stripeAccountStatus: status, updatedAt: new Date() })
    .where(eq(users.stripeAccountId, stripeAccountId));

  // Seller payout setup: tell the seller when Stripe newly restricts the
  // account or a requirement goes past due (transition only, never repeats).
  const pastDue: string[] = account.requirements?.past_due ?? [];
  if (sellerBefore && shouldNotifyRestricted(sellerBefore.stripeAccountStatus, status, pastDue)) {
    try {
      await publishNotification({
        userId: sellerBefore.clerkId,
        category: "payout",
        type: "payout_setup_restricted",
        title: pastDue.length > 0 ? "Payout info is overdue" : "Payout setup needs attention",
        body: "Open payout setup to finish what Stripe still needs.",
        targetType: "payout_setup",
        cta: "/payout-setup",
      });
    } catch (err) {
      logger.warn({ err, stripeAccountId }, "Seller payout-setup notification failed");
    }
  }

  // Freelancer rows track the same Connect account status (the account may be
  // shared with a seller profile, or freelancer-only).
  await db
    .update(freelancers)
    .set({ stripeAccountStatus: status, updatedAt: new Date() })
    .where(eq(freelancers.stripeAccountId, stripeAccountId));

  const [manufacturer] = await db.update(manufacturers)
    .set({
      stripeAccountStatus: manufacturerReadiness.status,
      paymentSetup: manufacturerReadiness.ready,
      updatedAt: new Date(),
    })
    .where(eq(manufacturers.stripeAccountId, stripeAccountId))
    .returning({ id: manufacturers.id, clerkId: manufacturers.clerkId });
  if (manufacturer) {
    const [activity] = await db.insert(manufacturerActivityEvents).values({
      manufacturerId: manufacturer.id,
      category: "payout",
      type: manufacturerReadiness.ready ? "payouts_ready" : "payouts_restricted",
      providerEventId,
      metadata: manufacturerReadiness,
    }).onConflictDoNothing({ target: manufacturerActivityEvents.providerEventId })
      .returning({ id: manufacturerActivityEvents.id });
    if (activity && manufacturer.clerkId) {
      await publishNotification({
        userId: manufacturer.clerkId,
        category: "production",
        type: manufacturerReadiness.ready ? "manufacturer_payouts_ready" : "manufacturer_payouts_restricted",
        title: manufacturerReadiness.ready ? "Payouts are ready" : "Payout setup needs attention",
        body: manufacturerReadiness.ready
          ? "You can now receive seller payments."
          : "Return to payout settings to complete Stripe requirements.",
        targetId: manufacturer.id,
        targetType: "manufacturer_payout",
        cta: "/manufacturers/payment",
      });
    }
    // Light vetting: a pending manufacturer is verified automatically once
    // Stripe is ready (nothing past due), email is verified and a phone is on file.
    try {
      const verification = await refreshManufacturerVerification(manufacturer.id, { stripeAccount: account });
      if (verification.changed && manufacturer.clerkId) {
        await publishNotification({
          userId: manufacturer.clerkId,
          category: "production",
          type: "manufacturer_verified",
          title: "Your profile is verified",
          body: "You can send payable order cards, and public listings now appear in the directory.",
          targetId: manufacturer.id,
          targetType: "manufacturer_profile",
          cta: "/manufacturers/dashboard",
        });
      }
    } catch (err) {
      logger.warn({ err, stripeAccountId }, "Manufacturer auto-verification check failed");
    }
  }

  logger.info({ stripeAccountId, accountStatus: status }, "Connect account updated");
}

async function handleManufacturerCheckoutPaid(session: any, providerEventId?: string): Promise<boolean> {
  const orderId = session.metadata?.sampleOrderId;
  const [row] = await db.select({
    order: sampleOrders,
    mfrClerkId: manufacturers.clerkId,
  }).from(sampleOrders)
    .leftJoin(manufacturers, eq(sampleOrders.manufacturerId, manufacturers.id))
    .where(orderId
      ? eq(sampleOrders.id, orderId)
      : eq(sampleOrders.stripeCheckoutSessionId, session.id))
    .limit(1);
  if (!row) return false;
  const paymentIntentId = typeof session.payment_intent === "string"
    ? session.payment_intent
    : session.payment_intent?.id ?? null;
  const [updated] = await db.update(sampleOrders).set({
    status: "payment_received",
    stripePaymentIntentId: paymentIntentId,
    updatedAt: new Date(),
  }).where(and(eq(sampleOrders.id, row.order.id), eq(sampleOrders.status, "pending_payment")))
    .returning({ id: sampleOrders.id });
  if (updated) {
    await db.insert(manufacturerActivityEvents).values({
      manufacturerId: row.order.manufacturerId,
      sampleOrderId: row.order.id,
      actorClerkId: row.order.sellerId,
      category: "payment",
      type: "payment_received",
      amountCents: row.order.priceCents,
      providerEventId: providerEventId ?? `checkout:${session.id}`,
      metadata: { source: "stripe_checkout", sessionId: session.id, orderType: row.order.orderType },
    }).onConflictDoNothing({ target: manufacturerActivityEvents.providerEventId });
  }
  if (updated && row.mfrClerkId) {
    await publishNotification({
      userId: row.mfrClerkId,
      category: "production",
      type: "manufacturer_payment_received",
      title: "Payment received",
      body: `${row.order.title} is ready for production.`,
      targetId: row.order.id,
      targetType: row.order.orderType === "bulk" ? "bulk_order" : "sample_order",
      cta: `/manufacturers/orders/${row.order.id}`,
    });
  }
  if (updated || (row.order.status !== "pending_payment" && row.order.status !== "cancelled")) {
    // Sample/bulk card: the seller's card (or bank account) paid the
    // manufacturer directly (destination charge); Brandthread kept its
    // application fee. Idempotent, so it also settles a card the seller's
    // own confirmation (/pay) already moved to payment_received, and a
    // Stripe retry after a failure here settles it then.
    await settleB2bCardPayment(row.order, session, paymentIntentId ?? row.order.stripePaymentIntentId);
  }
  if (updated) inBackground(emailManufacturerOrderPaid(row.order.id), { orderId: row.order.id });
  return true;
}

async function handleManufacturerTransfer(transfer: any, providerEventId: string): Promise<void> {
  const orderId = transfer.metadata?.sampleOrderId;
  if (!orderId) return;
  const [order] = await db.select().from(sampleOrders).where(eq(sampleOrders.id, orderId)).limit(1);
  if (!order || !order.walletId) return;
  const walletId = order.walletId;
  const ownsNotification = await db.transaction(async (tx) => {
    const [updated] = await tx.update(sampleOrders).set({
      stripeTransferId: transfer.id,
      walletPaymentState: "paid",
      status: "payment_received",
      updatedAt: new Date(),
    }).where(and(eq(sampleOrders.id, order.id), eq(sampleOrders.walletPaymentState, "processing")))
      .returning({ id: sampleOrders.id });
    if (updated) {
      const [lockTarget] = await tx.select({ dropId: dropWallets.dropId })
        .from(dropWallets).where(eq(dropWallets.id, walletId)).limit(1);
      if (lockTarget) await lockDrop(tx, lockTarget.dropId);
      await tx.update(dropWallets).set({
        releasedCents: sql`${dropWallets.releasedCents} + ${order.priceCents}`,
        reservedCents: sql`GREATEST(${dropWallets.reservedCents} - ${order.priceCents}, 0)`,
        updatedAt: new Date(),
      }).where(eq(dropWallets.id, walletId));
      await tx.insert(dropWalletTransactions).values({
        walletId,
        type: "bulk_payment",
        amountCents: order.priceCents,
        sampleOrderId: order.id,
        description: `Bulk order payment: ${order.title}`,
        stripeTransferId: transfer.id,
      });
      const [wallet] = await tx.select({ dropId: dropWallets.dropId })
        .from(dropWallets).where(eq(dropWallets.id, walletId)).limit(1);
      if (wallet) {
        await recordBulkPaidFromHeld(tx, {
          sampleOrderId: order.id,
          dropId: wallet.dropId,
          sellerId: order.sellerId,
          manufacturerId: order.manufacturerId,
          amountCents: order.priceCents,
          platformFeeCents: Math.max(0, order.priceCents - (Number.isSafeInteger(transfer.amount) ? transfer.amount : order.priceCents)),
          transferId: transfer.id,
        });
      }
    }
    if (updated) {
      const [claimed] = await tx.insert(manufacturerActivityEvents).values({
        manufacturerId: order.manufacturerId,
        sampleOrderId: order.id,
        actorClerkId: order.sellerId,
        category: "payment",
        type: "payment_received",
        amountCents: order.priceCents,
        providerEventId: `transfer:${transfer.id}`,
        metadata: { source: "drop_wallet", transferId: transfer.id, stripeEventId: providerEventId, notificationOwner: "webhook" },
      }).onConflictDoNothing({ target: manufacturerActivityEvents.providerEventId })
        .returning({ id: manufacturerActivityEvents.id });
      return !!claimed;
    }
    return false;
  });
  if (ownsNotification) {
    const [manufacturer] = await db.select({ clerkId: manufacturers.clerkId })
      .from(manufacturers).where(eq(manufacturers.id, order.manufacturerId)).limit(1);
    if (manufacturer?.clerkId) {
      await publishNotification({
        userId: manufacturer.clerkId,
        category: "production",
        type: "manufacturer_payment_received",
        title: "Payment received",
        body: `${order.title} is ready for production.`,
        targetId: order.id,
        targetType: order.orderType === "bulk" ? "bulk_order" : "sample_order",
        cta: `/manufacturers/orders/${order.id}`,
      });
    }
    inBackground(emailManufacturerOrderPaid(order.id), { orderId: order.id });
  }
}

export function reversalDeltaCents(
  cumulativeReversedCents: unknown,
  alreadyReversedCents: number,
  originalAmountCents: number,
): number {
  const cumulative = typeof cumulativeReversedCents === "number" ? cumulativeReversedCents : originalAmountCents;
  return Math.max(0, Math.min(cumulative - alreadyReversedCents, originalAmountCents - alreadyReversedCents));
}

async function findManufacturerCardOrder(
  paymentIntentId: string | null,
  chargeId: string | null,
) {
  let resolvedPaymentIntentId = paymentIntentId;
  // Refund/dispute payloads normally contain payment_intent. Resolve a charge
  // defensively for older/provider-variant payloads, then persist the linkage.
  if (!resolvedPaymentIntentId && chargeId && stripe) {
    const charge = await stripe.charges.retrieve(chargeId);
    resolvedPaymentIntentId = typeof charge.payment_intent === "string"
      ? charge.payment_intent
      : charge.payment_intent?.id ?? null;
  }
  const conditions = resolvedPaymentIntentId
    ? eq(sampleOrders.stripePaymentIntentId, resolvedPaymentIntentId)
    : chargeId ? eq(sampleOrders.stripeChargeId, chargeId) : undefined;
  if (!conditions) return null;
  const [order] = await db.select({
    order: sampleOrders,
    clerkId: manufacturers.clerkId,
  }).from(sampleOrders)
    .leftJoin(manufacturers, eq(sampleOrders.manufacturerId, manufacturers.id))
    .where(conditions)
    .limit(1);
  return order ? { ...order, paymentIntentId: resolvedPaymentIntentId } : null;
}

async function isManufacturerCardPayment(paymentIntentId: string | null, chargeId: string | null): Promise<boolean> {
  return !!await findManufacturerCardOrder(paymentIntentId, chargeId);
}

async function handleManufacturerCardReversal(input: {
  paymentIntentId: string | null;
  chargeId: string | null;
  cumulativeReversedCents: unknown;
  providerEventId: string;
  source: "refund" | "dispute";
}): Promise<boolean> {
  const found = await findManufacturerCardOrder(input.paymentIntentId, input.chargeId);
  if (!found) return false;
  const notification = await db.transaction(async (tx): Promise<{
    clerkId: string; title: string; orderType: string; reviewState: string;
  } | null> => {
    await tx.execute(sql`SELECT id FROM sample_orders WHERE id = ${found.order.id}::uuid FOR UPDATE`);
    const [order] = await tx.select().from(sampleOrders).where(eq(sampleOrders.id, found.order.id)).limit(1);
    if (!order) return null;
    const priorEvents = await tx.select({ amountCents: manufacturerActivityEvents.amountCents })
      .from(manufacturerActivityEvents)
      .where(and(
        eq(manufacturerActivityEvents.sampleOrderId, order.id),
        eq(manufacturerActivityEvents.type, "payment_reversed"),
      ));
    const alreadyReversedCents = priorEvents.reduce((sum, event) => sum + (event.amountCents ?? 0), 0);
    const reversedCents = reversalDeltaCents(input.cumulativeReversedCents, alreadyReversedCents, order.priceCents);
    if (!reversedCents) return null;
    const [recorded] = await tx.insert(manufacturerActivityEvents).values({
      manufacturerId: order.manufacturerId,
      sampleOrderId: order.id,
      category: "payment",
      type: "payment_reversed",
      amountCents: reversedCents,
      providerEventId: input.providerEventId,
      metadata: { source: input.source, chargeId: input.chargeId, paymentIntentId: found.paymentIntentId },
    }).onConflictDoNothing({ target: manufacturerActivityEvents.providerEventId })
      .returning({ id: manufacturerActivityEvents.id });
    if (!recorded) return null;
    const totalReversedCents = alreadyReversedCents + reversedCents;
    const reviewState = totalReversedCents >= order.priceCents ? "reversed" : "partial_reversal";
    await tx.update(sampleOrders).set({
      status: "payment_review",
      paymentReviewState: reviewState,
      stripeChargeId: input.chargeId ?? order.stripeChargeId,
      updatedAt: new Date(),
    }).where(eq(sampleOrders.id, order.id));
    if (found.clerkId) {
      return { clerkId: found.clerkId, title: order.title, orderType: order.orderType, reviewState };
    }
    return null;
  });
  if (notification) {
    await publishNotification({
      userId: notification.clerkId,
      category: "production",
      type: "manufacturer_payment_reversed",
      title: notification.reviewState === "reversed" ? "Payment reversed" : "Payment partially reversed",
      body: `${notification.title} requires payment review.`,
      targetId: found.order.id,
      targetType: notification.orderType === "bulk" ? "bulk_order" : "sample_order",
      cta: `/manufacturers/orders/${found.order.id}`,
    });
  }
  return true;
}

async function handleManufacturerTransferReversed(transfer: any, providerEventId: string): Promise<void> {
  const orderId = transfer.metadata?.sampleOrderId;
  if (!orderId) return;
  const notification = await db.transaction(async (tx): Promise<{
    clerkId: string | null | undefined; title: string; orderType: string; reviewState: string;
    dropDebt: Awaited<ReturnType<typeof moveFailedDropShortfall>>;
  } | null> => {
    // Serialize distinct partial-reversal events for one order before deriving
    // the delta from Stripe's cumulative amount_reversed.
    const locked = await tx.execute(
      sql`SELECT id FROM sample_orders WHERE id = ${orderId}::uuid FOR UPDATE`,
    );
    if (!((locked as any).rows?.length)) return null;
    const [order] = await tx.select().from(sampleOrders).where(eq(sampleOrders.id, orderId)).limit(1);
    if (!order?.walletId || order.stripeTransferId !== transfer.id) return null;
    const priorEvents = await tx.select({ amountCents: manufacturerActivityEvents.amountCents })
      .from(manufacturerActivityEvents)
      .where(and(
        eq(manufacturerActivityEvents.sampleOrderId, order.id),
        eq(manufacturerActivityEvents.type, "payment_reversed"),
      ));
    const alreadyReversedCents = priorEvents.reduce((sum, event) => sum + (event.amountCents ?? 0), 0);
    const reversedCents = reversalDeltaCents(transfer.amount_reversed, alreadyReversedCents, order.priceCents);
    if (reversedCents === 0) return null;
    // Claim provider delivery first. A Stripe retry must not adjust the wallet
    // twice, even after a process crash between event receipt and notification.
    const [recorded] = await tx.insert(manufacturerActivityEvents).values({
      manufacturerId: order.manufacturerId,
      sampleOrderId: order.id,
      category: "payment",
      type: "payment_reversed",
      amountCents: reversedCents,
      providerEventId,
      metadata: {
        transferId: transfer.id,
        cumulativeReversedCents: transfer.amount_reversed ?? order.priceCents,
      },
    }).onConflictDoNothing({ target: manufacturerActivityEvents.providerEventId })
      .returning({ id: manufacturerActivityEvents.id });
    if (!recorded) return null;
    const totalReversedCents = alreadyReversedCents + reversedCents;
    const reviewState = totalReversedCents >= order.priceCents ? "reversed" : "partial_reversal";
    await tx.update(sampleOrders).set({
      status: "payment_review",
      walletPaymentState: "reversed",
      paymentReviewState: reviewState,
      updatedAt: new Date(),
    }).where(eq(sampleOrders.id, order.id));
    const [reversalLock] = await tx.select({ dropId: dropWallets.dropId })
      .from(dropWallets).where(eq(dropWallets.id, order.walletId)).limit(1);
    if (reversalLock) await lockDrop(tx, reversalLock.dropId);
    // A reversal returns funds from the manufacturer's transfer to the
    // seller's wallet. releasedCents is reduced so availableCents becomes
    // truthful immediately; the immutable negative ledger line records it.
    await tx.update(dropWallets).set({
      releasedCents: sql`GREATEST(${dropWallets.releasedCents} - ${reversedCents}, 0)`,
      updatedAt: new Date(),
    }).where(eq(dropWallets.id, order.walletId));
    await tx.insert(dropWalletTransactions).values({
      walletId: order.walletId,
      type: "bulk_payment_reversal",
      amountCents: -reversedCents,
      sampleOrderId: order.id,
      description: `${reviewState === "reversed" ? "Full" : "Partial"} bulk payment reversal: ${order.title}`,
      stripeTransferId: transfer.id,
    });
    const [reversalWallet] = await tx.select({ dropId: dropWallets.dropId })
      .from(dropWallets).where(eq(dropWallets.id, order.walletId)).limit(1);
    let dropDebt: Awaited<ReturnType<typeof moveFailedDropShortfall>> = null;
    if (reversalWallet) {
      await recordBulkReversalToHeld(tx, {
        providerEventId,
        sampleOrderId: order.id,
        dropId: reversalWallet.dropId,
        sellerId: order.sellerId,
        manufacturerId: order.manufacturerId,
        amountCents: reversedCents,
        transferId: transfer.id,
      });
      dropDebt = await moveFailedDropShortfall(tx, reversalWallet.dropId);
    }
    const [manufacturer] = await tx.select({ clerkId: manufacturers.clerkId })
      .from(manufacturers).where(eq(manufacturers.id, order.manufacturerId)).limit(1);
    return { clerkId: manufacturer?.clerkId, title: order.title, orderType: order.orderType, reviewState, dropDebt };
  });
  await announceFailedDropShortfall(notification?.dropDebt ?? null);
  if (notification?.clerkId) {
    await publishNotification({
      userId: notification.clerkId,
      category: "production",
      type: "manufacturer_payment_reversed",
      title: notification.reviewState === "reversed" ? "Payment reversed" : "Payment partially reversed",
      body: `${notification.title} requires payment review.`,
      targetId: orderId,
      targetType: notification.orderType === "bulk" ? "bulk_order" : "sample_order",
      cta: `/manufacturers/orders/${orderId}`,
    });
  }
}

export default router;

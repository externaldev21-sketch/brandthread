# Store promotion refunds

Previously, `/api/webhooks/revenuecat` granted `NON_RENEWING_PURCHASE`
promotion products but sent `CANCELLATION` events through subscription
reconciliation only. No boost/ad/Featured credit or placement was revoked.

The authenticated RevenueCat webhook now handles promotion-product
`CANCELLATION` events with `cancel_reason=CUSTOMER_SUPPORT` (store refund) or
`DEVELOPER_INITIATED` (one-off purchase revocation). Ordinary subscription
cancellations, AI credit packs and unrelated products keep their existing
behavior. RevenueCat's event reference:
https://www.revenuecat.com/docs/integrations/webhooks/event-types-and-fields

## Effects

- An unused purchase is marked refunded and removed from available credit.
- A pending/review/scheduled promotion is cancelled; an active or paused one is
  stopped. Already completed, expired or rejected promotions keep their status,
  but the external refund is recorded.
- The purchase records the first refund event ID, reason, timestamp and store
  owner. Target records use `refundStatus=store_refunded`. For ads the refunded
  credit value is also recorded. Delivered spend/impressions are not erased.
- No Stripe refund, wallet credit or replacement promotion credit is created:
  Apple/Google already returned the money. Recorded credit cents are the
  nominal promotion budget, not an assertion about store fees, tax or currency.
- Refund processing continues if `IAP_PROMOTIONS_ENABLED=false`.
- A refund arriving before the purchase creates a tombstone. Late purchase
  webhooks, client verification, credit release and retries cannot restore it.

Grant, apply-credit, release-credit and refund operations share a database
transaction lock. This deliberately serializes the low-volume native promotion
settlement path so activation and its purchase binding cannot commit separately.
Database guards also stop stale seller/admin/lifecycle updates restarting a
store-refunded promotion or erasing its refund marker.

## Repeat-refund review

Three distinct refunded transactions flag a seller for admin review. This is
a conservative lifetime review threshold, **not** an automatic fraud finding
or ban. Redelivered events do not increase the count. For a funded team-member
purchase the target's store owner is used; an unused purchase is attributed to
its recorded owner or purchaser.

At the third refund, existing admins receive an in-app system notification.
`GET /api/admin/promotions/refund-reviews`, protected by the existing
auth/moderator middleware, returns flagged sellers, counts, nominal refunded
credit and last refund time. The queue derives from durable refund records
rather than a resettable or replay-incremented counter.

Refund reversal events do not automatically restart a promotion: a completed
or interrupted flight needs manual reconciliation, not silent redelivery.

Tests use disposable isolated database records and provider payloads, not real
App Store/Google Play purchases or refunds.

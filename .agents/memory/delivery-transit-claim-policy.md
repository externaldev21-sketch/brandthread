---
name: Moving-parcel refund policy
description: Approved limits on not-received refunds and handling delivery after an automatic refund.
---

A buyer's not-received claim must not immediately refund an overdue package whose carrier status is in transit or out for delivery. Grant a single five-day extension of the original item deadline, notify buyer and seller, and refund if still undelivered afterward. Carrier exception/return can end that extension early. Missing tracking or scans retains the existing refund behavior.

**Why:** The owner explicitly approved this exception to prevent a buyer keeping both an in-transit item and its refund. This is a narrow change to the existing delivery guarantee, not approval of a broader guarantee.

**How to apply:** Preserve per-shipment boundaries and the one-extension limit under concurrent delivery/refund processing. A verified delivery after an automatic refund must trigger admin review and a seller notification, never silently restore payout or charge the buyer again.

Treat disclosures that delay an expected refund as material legal changes, not minor copy edits. Renewed account acceptance must not be assumed to authorize changes to an earlier purchase.

**Why:** An already-approved server rule and a member accepting updated terms are separate facts; neither establishes purchase-time consent or displaces statutory rights.

**How to apply:** Keep checkout and commerce legal disclosures consistent with the narrow server exception, use the existing versioned acceptance process, and require counsel to resolve existing-order and regional consent treatment before launch.

Delivery-event notices must survive process outages without repeating confirmed
device deliveries. An unknown Expo HTTP outcome still has at-least-once
semantics; do not describe a durable outbox as an exactly-once provider guarantee.

**Why:** The push provider has no transactional link to the application database.
Dropping an uncertain attempt can lose a notice, while retrying it can repeat a
provider-accepted message whose acknowledgement was lost.

**How to apply:** Preserve stable event/recipient identity through both in-app
and push-only paths, and retain confirmed per-device outcomes when retrying.

For a scanned parcel that misses its deadline without a delivered scan or a
not-received claim, ask the buyer once whether it arrived. If the buyer does
not answer within seven days of the prompt, start the usual three-day seller
payout clock without marking the parcel carrier- or buyer-delivered. Existing
open-return and chargeback payout holds still apply.

**Why:** The owner chose "Ask buyer, then pay" to avoid indefinitely holding
a seller's money when carriers never send a final delivery scan.

**How to apply:** Keep the prompt retryable, use the actual first-notification
time as the reply deadline, and preserve a separately identifiable payout
timeout instead of reusing delivery confirmation.

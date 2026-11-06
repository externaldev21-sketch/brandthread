---
name: Prepaid return refund timing
description: Approved timing for refunds tied to a seller-bound return label
---

For an approved return with a prepaid label, record the carrier's first
physical scan for tracking, but issue the refund only when the carrier reports
that the return was delivered to the seller. A seller's separate manual
"Refund now" action retains its existing meaning.

**Why:** The owner chose "When it reaches the seller" rather than refunding
on the first scan while the parcel is still in transit.

**How to apply:** Keep tracking history separate from the money trigger;
ensure a delivered webhook that failed to refund can be retried without
issuing a second refund.

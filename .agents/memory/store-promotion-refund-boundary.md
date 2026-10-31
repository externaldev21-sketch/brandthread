---
name: Store promotion refund boundary
description: Provider refund authority, settlement ordering and conservative repeat-refund review.
---

Store-owned promotion refunds revoke delivery/credit; they must never also
create a Stripe refund or replacement credit. Keep refund processing alive when
new IAP grants are paused, and make a refunded transaction terminal even if the
refund arrives before purchase delivery.

**Why:** Provider events and client verification can arrive in either order.
A generic webhook event claim is not proof that the credit revocation committed.
Replay protection must not permanently suppress an unfinished refund.

**How to apply:** Preserve atomic purchase/target settlement and permanent
refund tombstones across future promotion delivery changes. Repeat-refund
thresholds are review signals, not automatic fraud findings; existing review
policy uses three distinct lifetime refunded purchases, never webhook counts.

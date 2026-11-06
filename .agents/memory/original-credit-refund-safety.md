---
name: Original-credit refund safety
description: Original-tender refunds and safe handling of uncertain supplemental payout attempts.
---

Credit-only seller refunds must restore the original gift-card balance and original paid/reward Thread Cash funding, including partial refunds. Do not substitute newly issued store credit for these payments.

**Why:** The owner approved extending the shared engine rather than merely bypassing the card-only eligibility check. Returning credit while a supplemental seller transfer is unresolved could pay the same funds twice.

**How to apply:** Coordinate refunds with supplemental payouts. Keep the confirmed destination, amount, and provider idempotency identity stable across ambiguous failures; never clear the claim merely because time passed. A proven non-mutating provider failure can permit another attempt. Preserve legacy provider identity on the first coordinated attempt so an earlier accepted-but-unrecorded transfer is not duplicated.

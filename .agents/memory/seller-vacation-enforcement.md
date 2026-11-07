---
name: Seller vacation enforcement
description: Effective vacation status and the server boundaries that must reject buyer activity.
---

Seller vacation mode is an authorization-style server rule, not merely a storefront banner. While active, authenticated and guest checkout creation must reject purchases, and buyers must not create or send messages to the seller. Public seller and product responses expose the effective status and the seller's message so clients can explain the restriction before an attempted mutation.

Return dates mean reopening at the **start of the selected day in the seller's
time zone**. A return date whose local midnight has passed cannot start a new
vacation; do not silently activate and immediately expire it.

**Why:** UI-only gating can be bypassed, and stale clients could otherwise create charges or messages during the seller's declared absence. UTC-midnight parsing also reopens US stores on the previous evening.

**How to apply:** Evaluate expiration at request time, treat expired periods as inactive consistently, return a machine-readable vacation error with the seller's message, and retain server checks even when every current client disables its controls.

For a billing-retention pause, the store must stay closed until billing actually
resumes. The seller cannot turn vacation off or move reopening earlier without
resuming the plan. Preserve their existing away message. A billing pause expires
at its precise resume instant, not at midnight on that calendar day.

**Why:** The owner requires that pausing billing cannot reopen an unpaid store;
normal calendar-day vacation expiry alone would reopen it too early.

**How to apply:** Cover combined buyer/seller accounts and drop marketing texts
as well as checkout and direct messages.
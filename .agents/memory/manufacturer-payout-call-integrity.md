---
name: Manufacturer payout and call integrity
description: Durable correctness boundaries for manufacturer Stripe payments and private production calls.
---

All manufacturer payment sources must use the same live Stripe payout-readiness rule. Full accounts need charges enabled; international recipient accounts instead need an active transfers capability. Both need payouts enabled and submitted details. Card destination charges and wallet-funded transfers use different reversal accounting, but both must move an affected order into payment review and keep manufacturer history net of reversals.

**Why:** Recipient factories cannot enable charges, so requiring them blocks legitimate cross-border bulk payments. Provider webhooks can arrive before the initiating request finishes, and refunds, disputes, partial transfer reversals, or replayed events can otherwise produce false success, duplicate notifications, or incorrect wallet balances.

**How to apply:** Make request and webhook paths converge on one provider-derived idempotency identity. Treat a matching webhook-first final state as success. Adjust wallet accounting only for wallet transfers, not destination-card reversals. Validate Stripe return destinations as exact scheme/origin, host, path, and query shapes rather than trusting a scheme or origin alone.

Manufacturer production stages do not release payment. Successful seller payments credit the factory's Stripe balance; bank arrival follows Stripe's payout schedule, including any first-payout delay.

**Why:** The owner explicitly confirmed this timing for destination card/bank charges and drop-wallet transfers; milestone-release copy incorrectly promises a payment hold that does not exist.

**How to apply:** Keep manufacturer emails and legal text aligned with payment-time credit, independently of freelancer completion-based release.

Production calls are capabilities of an existing seller/manufacturer thread, not public rooms. Credentials stay short-lived and lifecycle events must carry stable client event identities.

**Why:** Authorization at UI entry points is insufficient, and retries or repeated SDK callbacks can duplicate audits and notifications.

**How to apply:** Authorize every token and event request against both stored participants, scope deterministic channels to the thread, expose configuration/device failures explicitly, and gate notifications on newly inserted lifecycle events.
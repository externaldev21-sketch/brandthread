---
name: Tax reporting boundaries
description: Durable rules for Stripe Tax persistence and annual gross-payment reporting.
---

Attribute annual gross-payment records to the UTC year of the provider's successful-payment event, not checkout creation or fulfillment time. Preserve Stripe's tax, shipping, gross charged amount, and final Checkout destination as separate authoritative facts. Refunded payments remain in gross-payment history.

**Why:** Checkout can cross a year boundary, tax can otherwise be mistaken for shipping, buyers can edit their destination in Stripe Checkout, and 1099-K preparation reports gross payments rather than net proceeds.

**How to apply:** Any paid physical-goods path must write one immutable seller ledger row using a hard order-level uniqueness boundary. Historical timestamp fallbacks must carry explicit provenance. Tax UI must never imply that calculation proves nexus, registration, or filing compliance.

The owner requires marketplace collection policy to remain off pending advice
from a tax advisor. Implementing the switch is not permission to activate it.

**Why:** Legal scope and the funding/remittance arrangements have not been
approved; assigning Stripe liability alone does not establish compliance.

**How to apply:** Preserve the default-off policy and report its exact scope and
limitations. Do not turn it on as part of migrations, testing, or deployment.
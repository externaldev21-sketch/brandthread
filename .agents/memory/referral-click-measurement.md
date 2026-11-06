---
name: Referral click measurement
description: Abuse-resistant invite click estimates and the deliberate shared-network tradeoff.
---

Invite click counts are reach estimates, not raw page views. Group visits by code, UTC day, and a hash of public IP plus user agent; ignore obvious bots and link-preview fetchers. Exclude authenticated owner visits, including linked profiles.

**Why:** The owner explicitly requested IP-plus-user-agent visitor grouping, replacing the earlier IP-only grouping. This distinguishes browsers sharing a network, but changing the user agent can still inflate estimates. Anonymous owners cannot be distinguished from other anonymous visitors; do not describe this as fraud-proof attribution.

**How to apply:** Preserve this distinction when changing invite analytics or interpreting its numbers. Keep click measurement separate from referral attribution and reward issuance.

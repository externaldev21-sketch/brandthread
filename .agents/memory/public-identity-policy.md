---
name: Public identity reservation policy
description: Approved impersonation and brand-name gates, grandfathering, and admin exceptions.
---

Apply the same risk-word edge matching and brand-approval policy to usernames
and store addresses, including alternative store-slug mutation routes.
Brand approval must be server-owned and limited to the exact account, spelling
and surface. It must never override platform/impersonation reservations.
Keep existing owners' current identities; audit rather than silently rename.

**Why:** The owner explicitly approved stronger reservations and admin-reviewed
brand names while preserving existing accounts. Joined impersonation words
must be blocked, but short technical words must not overblock unrelated names.

**How to apply:** When adding an identity write path, enforce the same approval
lookup. Do not trust client approval flags or apply username grants to store
addresses. Changing the reviewed brand policy needs deliberate review.

## Public display names

Never use the private account name as a fallback in public or other-user-facing
identity, including referral lists, affiliate pages, giveaways, notifications
and store branding. Use display name, brand name, @username, or a generic label.

**Why:** The owner explicitly identified the account name as potentially a real
name or email prefix, not consent to publish that identity.

**How to apply:** Preserve private names where legitimately needed for the
account owner's own experience, authorized administration or shipping/contact
details; do not reuse those fields as a public profile identity.
This privacy boundary also covers search matching and ranking, not just returned
labels: knowing a private name must not reveal which public account owns it.
Authorized admin lookup remains a separate, explicitly gated exception.

Agent welcome messages are an explicit exception to the own-account allowance:
their name and initials must both come from the same public profile identity.

**Why:** The owner called out welcome messages mixing a private account name
with initials derived from a different public name.

**How to apply:** Apply this to onboarding welcomes and repaired or backfilled
welcomes; never override the public identity with a private-name fallback.

---
name: Account erasure boundary
description: Durable rules for permanent self-service Brandthread account deletion.
---

Permanent deletion must erase private, device, profile, and social data while anonymizing commerce records that must remain for payment, tax, dispute, or order-history integrity. Keep a non-personal deleted-account tombstone keyed to the original auth subject so delayed sync requests cannot recreate the profile.

**Why:** Removing only the auth account can orphan personal data, while deleting all financial rows can corrupt legally required records. A tombstone also prevents old authenticated clients from silently reprovisioning an erased account.

**How to apply:** Commit database cleanup first, then delete the Clerk user. Make retries idempotent, require an exact destructive confirmation, and expose the same working in-app flow to buyer and seller accounts.

Treat recent-sign-in freshness as server-authoritative rather than adding a competing client countdown.

**Why:** A successful eligibility check is only a snapshot; proof can expire while the person reads the confirmation screen. A client clock cannot authorize deletion, and a rejected request must not leave password-less users relying on that snapshot.

**How to apply:** On a reauthentication-required rejection, restore the account's available confirmation methods and require new proof before retrying. Preserve the server's ten-minute requirement and do not reinterpret unrelated server failures as proof expiry.

Deleting one profile while keeping another on the same login deliberately
retains sign-in sessions so the remaining profile and explicit restore action
stay reachable. Session retention is not permission to publish from the hidden
profile during the deletion grace period.

**Why:** The owner requires pending-deletion profiles to stop posting,
commenting and messaging immediately, without removing access to their
remaining profile.

**How to apply:** Enforce pending deletion at the publishing boundary, not by
blanket session revocation or an auth denial that would also block restoration.

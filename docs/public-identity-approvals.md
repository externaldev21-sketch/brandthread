# Public brand identities

Major fashion/streetwear brand usernames and store subdomains require a
platform-admin grant. This is not an assertion that the account is legally
authorized: the admin must verify brand ownership/authorization before granting.

The list and normalized aliases are in `reservedPublicIdentity.ts`.
Impersonation-risk words match at either edge even without separators.
Short technical reserved words do not get broad substring matching.
Platform/impersonation names cannot be approved through the brand exception.

All endpoints below require the existing signed-in platform-admin role:

* `GET /api/admin/identity-reservations/audit?offset=0` returns public identity
  conflicts in pages. Follow `nextOffset` until null. No existing identities
  are renamed. Existing owners can keep their current name.
* `POST /api/admin/identity-reservations/approvals` with JSON
  `{"ownerId":"CLERK_USER_ID","surface":"username","identity":"nike"}` grants
  that exact normalized name to that exact account on that surface.
  For a store URL use `"surface":"subdomain"`. A username grant does not
  approve a subdomain, a different spelling, or another linked profile.
* `DELETE /api/admin/identity-reservations/approvals` with the same JSON
  revokes future use of the exception. It does not rename an existing account.

Grants and revocations are transactionally recorded in the admin audit log.
Ordinary users cannot write grants; request fields such as `brandApproved`
are ignored. Account erasure removes the account's grants.

## Giveaway disclosures

New/edited giveaways require `prizeRetailValueCents` (USD value **per prize**,
integer 1–100,000,000) and `sponsorBusinessAddress` (10–500 characters, one line).
The address is public and must be a business mailing address, not a private
address supplied unknowingly. Total retail value is per-prize value × winners.
Over $5,000 triggers an informational seller warning, not a legal approval.

Rules templates include the value, address, and odds sentence. Server reads
append the authoritative disclosures even if a seller edits them out of the
free-form rules. Legacy giveaways with null fields retain their existing rules
until edited; no values or addresses are fabricated or backfilled.

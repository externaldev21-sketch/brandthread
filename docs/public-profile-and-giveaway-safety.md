# Public profile validation and giveaway claims

Profile and onboarding writes apply the shared public-identity and content policies
to display names, brand names, and bios. Protected-brand approvals are scoped to
the exact account, normalized spelling, and surface. The admin approval endpoint
accepts `displayName` and `brandName` as well as `username` and `subdomain`.
Platform and impersonation names cannot be approved. Unchanged legacy names are
preserved. A new or changed bio is limited to 500 characters; existing longer bios
are not truncated.

Giveaway winners have 72 hours from selection to claim a prize and supply their
shipping address. The default rules and winner notifications explain this deadline.
Winner email is transactional and does not depend on marketing consent.
Prizes cannot be redrawn before the deadline or after being claimed/shipped.

`POST /api/giveaways/:code/claim` accepts a `shippingAddress` with `name`, `line1`,
optional `line2`, `city`, `region`, `postalCode`, and two-letter `country`.
Only the selected adult winner can claim; the winner row is locked against a
concurrent redraw. Repeated successful claims are idempotent and cannot overwrite
the address. Public giveaway responses never include addresses. Only the actual
store owner receives them in seller detail responses; team marketing access does
not reveal them. Account erasure removes the private prize address.

Migration `661_public_safety_followups.sql` adds waitlist consent/token fields and
prize-claim fields. Existing winners receive a fresh 72-hour claim window from
the migration; previously stored giveaway rules are not silently rewritten.

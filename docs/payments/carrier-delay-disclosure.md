# Carrier-delay disclosure and legal acceptance

## Scope

The disclosure describes the approved policy in `delivery-guarantee.md` and the
server delivery rules. It does not introduce a general buyer guarantee or change
refund eligibility, payment processing, deadlines, payout release or dispute logic.

The shared Secure checkout text covers regular purchases and preorders. The Terms,
Refund Policy and Seller Agreement explain the per-item original deadline, the
not-received claim requirement for a moving parcel, one five-day extension from
that deadline, early refund for carrier failure during the extension, and automatic
refund if still undelivered after the extension even when the claim has closed.
Missing tracking/scans keep their existing rules; open payment disputes can pause
automatic refunds. Eligible undelivered items, not every item in a mixed order, are
refunded.

## Version and acceptance assessment

Delaying an expected refund is material, not a typographical clarification. The
legal bundle is therefore versioned **2026-10-31**, effective **October 31, 2026**.
All five bundled source headers use that version, including the otherwise
unchanged Privacy Policy and Community Guidelines, because the app records one
bundle acceptance rather than separate document acceptances. Regenerate the
bundled output after any source edit.

The existing sign-up consent uses the current version. Existing signed-in members
with an older version are asked to review and agree by LegalAcceptanceGate; their
explicit acceptance is recorded through the existing acceptance endpoint. Old
pending sign-up consent cannot silently satisfy the new version. The existing
prompt links the Terms, which incorporate and link the Refund Policy. Seller
Agreement screens remain available through the existing legal navigation.

This version bump does not record consent on behalf of a member, prove consent to
a change at the time of an earlier purchase, or make server policy conditional on
acceptance. The backend already enforces the approved rule independently; no
grandfathering or consent enforcement is added here.

## Legal review before launch

The documents remain drafts pending qualified counsel review. Counsel must confirm
notice and consent requirements for each launch region, rights to cancel after a
delay, statutory refund deadlines, and treatment of purchases made under earlier
terms. Renewed account-level acceptance must not be assumed to authorize a
retroactive change to an earlier purchase. Any required grandfathering or
order-level consent needs a separately approved policy and implementation; it is
not resolved by changing copy.

Unrelated existing payout/held-funds wording is not revised in this disclosure
change. Its consistency with the configured hold-until-delivery mode should be
reviewed separately rather than silently expanding this task.

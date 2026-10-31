# Checkout and buyer-support copy audit

## Scope and outcome

Reviewed mobile app UI, shared copy helpers, legal/help content, settings search
aliases, `artifacts/mobile/store.config.json`, and the listing drafts in
`docs/launch/app-store-metadata.md` and `docs/launch/store-listing-kit.md`.
Technical comments, tests, authentication guards, and historical screenshots
are not current buyer-facing promises.

No payment, refund, payout, order-state, deadline, or delivery-enforcement logic
was changed. The delivery helper changes below affect displayed strings only.
The shared note retains its existing card/flat styling, icon, typography,
spacing, compact behavior, and Terms link. Only the requested status row was
removed, and the body naturally takes more lines with the new copy.

## Changed wording

Paths below are relative to `artifacts/mobile/`.

| Location | Change |
| --- | --- |
| `content/buyerProtection.ts` and `components/BuyerProtectionNote.tsx` | Title is **Secure checkout**; status label removed entirely. Replaced Terms sentence matching with the three exact owner-approved Stripe/payment, seller-policy, and support-review lines. Only preorders/drops receive the fourth held-funds / cancelled-or-overdue-drop refund line. |
| `components/checkout/OrderReview.tsx` | Replaced **Protected by Buyer Protection** with **Secure checkout**. Renamed the sheet from **Buyer Protection Policy** to **Secure checkout**. Removed its unconditional 15-day / 60-day automatic-refund promise; the sheet now uses the same conditional disclosures as the shared note. Existing sheet/footer styling and legal links remain. |
| `components/live/LiveBuyerAgreementSheet.tsx` | Replaced not-as-described “purchase protection covers” claim with the approved support-review line. |
| `app/verified-brands.tsx` | Removed claim that every order has Brandthread purchase protection. Explains payment through Brandthread and seller-governed returns/cancellations, retaining the verification-is-not-endorsement disclaimer. |
| `app/help.tsx` | Replaced **What is escrow protection?** FAQ with **How does secure checkout work?** Explains Stripe, seller policy, support review, and limits held-funds / automatic-drop-refund information to preorders and drops. |
| `lib/deliveryGuarantee.ts` → product detail and purchase sheet | Replaced **Delivered in 15/60 days or your money back** with **Pay securely through Brandthread** for regular products and **Preorder payment held until shipping** for preorders. |
| `lib/deliveryGuarantee.ts` → order delivery tracker | Replaced **Guaranteed delivery by [date] or automatic refund** with **Delivery deadline: [date]. Contact the seller about delays.** Deadline calculations and refund behavior are unchanged. |
| `app/buyer-order-detail.tsx` → delivery-confirmation dialog | Removed “delivery guarantee” wording while retaining the necessary warning that confirming receipt ends eligibility for automatic late-delivery refunds for that order. |
| `content/legal/refund-policy.md` and `content/legal.ts` | Renamed **Purchase protection** heading to **Payments and support** and updated the Refund Policy summary. Existing seller-policy, support-review and preorder/drop refund provisions remain unchanged. |
| `content/legal/manufacturer-terms.md` | Replaced “aren’t protected: no payment protection” with an explicit statement that off-platform orders cannot receive Brandthread payment review, dispute help or order tracking. This avoids implying a general financial guarantee for on-platform procurement. |
| `content/legal/generated.ts` | Regenerated from the Markdown sources so the actual legal screens show the revised heading and manufacturer wording. No policy entitlements were added or removed. |

The shared note is also consumed by product previews. Checkout retains its
existing footer-and-sheet presentation rather than adding another card.

## Store listing

`store.config.json` contains no **protected**, **protection**, or **guarantee**
claims; its description says shoppers “check out securely.” It was inspected
and left unchanged. No matching claims were found in the two listing drafts
above. Live App Store Connect text was not accessed and may differ from the
repository copy.

## Retained wording and why

- Terms disclaimers that Brandthread does **not guarantee** member performance,
  products, or delivery: these limit claims, rather than promising a remedy.
- Refund-request screens: **Refunds are not guaranteed until confirmed** and
  **Submitting a request doesn’t guarantee a refund** remain accurate limitations.
- Refund Policy preorder/drop cancellation and deadline provisions: retained,
  matching the explicitly requested fourth disclosure.
- Manufacturer/seller service disclaimers, seller advertising estimates “not a
  guarantee,” and Meta estimate disclaimers: not consumer purchase guarantees.
- Account-security **PROTECTION** headings and **protected with 2FA**, hate-speech
  references to **protected groups**, and **Password protected** storefront
  settings: describe security, moderation, or access control, not refunds.
- Settings search alias **buyer protection** points to the Refund Policy but
  makes no coverage promise. No additional matching buyer claims were found in
  `content/help/sellerArticles.ts`.
- The Refund Policy’s lawyer-review note about permitted guarantee wording is
  drafting material stripped from rendered legal content, not a buyer promise.

Tests assert the exact regular/preorder copy, absence of the status label and
broad marketing claims, checkout reuse of shared disclosures, and updated
delivery-display strings.

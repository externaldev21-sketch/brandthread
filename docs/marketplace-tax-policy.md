# Marketplace tax collection switch — default OFF

This is a technical checkout policy switch, **not a determination of Brandthread's
marketplace-facilitator obligations, nexus, registrations, filing requirements,
or remittance arrangements**. Confirm those with a qualified tax advisor.
No production setting is enabled by this change.

## Checkout inventory

All current direct consumers of `loadSellerTaxSwitches` / `checkoutAutomaticTax`:

| Implementation | Public entry / callers | Surface |
| --- | --- | --- |
| `routes/buyer.ts` → `loadSellerTaxSwitches`, `checkoutAutomaticTax` | `POST /api/buyer/checkout/session` | Signed-in hosted fallback: Discover, product pages, cart, seller profiles/storefront visits, lives, auctions, drops/preorders, rewards/bundles |
| `routes/guest-checkout.ts` → `loadSellerTaxSwitches` → `money/guestCheckoutSession.ts` → `checkoutAutomaticTax` | `POST /api/guest/checkout/session` | Guest hosted/embedded Checkout, including the seller's own Brandthread storefront page |
| `money/cartCheckout.ts` → `loadSellerTaxSwitches` | `calculateGroupTax` | Shared calculator for every path below |

`calculateGroupTax` callers:

| Implementation | Sales |
| --- | --- |
| `routes/checkout-intent.ts` | Signed-in and guest `/checkout/payment-intent/quote` and `/checkout/payment-intent` routes: canonical cart/direct checkout, product pages, Discover, live shopping, drops and bundles |
| `lib/auctionAutoCharge.ts` | Saved-card automatic live-auction winner payments |
| `lib/productDraws.ts` | Product draw entry pricing and successful draw payments |
| `routes/order-add-on.ts` | Add an item to an existing order |
| `lib/postPurchaseOffer.ts` | Accepted post-purchase upsells |

The legacy `/api` routes also have the app's `/api/v1` versioned equivalents.
Payment confirmation/tax transaction recording is in `routes/webhooks.ts`.

### Marketplace versus seller storefront

Discover, product pages, lives and drops all enter Brandthread checkout. The
seller-owned **page** (`/api/store/site/:slug`, including the growth store-site
page) also posts to Brandthread's guest checkout; Brandthread still operates the
charge. There is no independent seller-operated checkout or authenticated
"non-marketplace" payment boundary in these paths.

**Consequently, ON applies to all the Brandthread-facilitated sales above,
including seller storefront pages.** It does not exempt a purchase based on a
buyer-supplied `uiMode`, URL, UTM/source attribution or seller ID. The advisor
must confirm whether any storefront sales should be treated differently; a
separate, server-enforced scope would be needed before introducing an exemption.
Independent Shopify/external checkout is not changed.

## Exact OFF / ON behavior

| Concern | OFF (default) | ON |
| --- | --- | --- |
| Seller automatic-tax opt-out | Honored | Ignored for the paths above |
| Seller shipping-tax opt-out | Honored | Ignored; shipping is submitted to Stripe Tax, which decides applicability |
| Hosted/embedded Checkout | Existing `automatic_tax.enabled` behavior; liability `{type:"account", account: sellerAccount}` when enabled | `automatic_tax: {enabled:true, liability:{type:"self"}}` |
| In-app/direct tax calculation | Created on seller's connected account | Created on Brandthread's platform account, with no connected-account header |
| Successful payment's tax transaction | Recorded on seller's account | Recorded on platform account |
| Already-priced calculation when flag changes | Retains the account that owned that calculation | Same: checkout/draw snapshot determines callback account, not today's flag |
| Seller saved settings and PATCH `/api/taxes/config` | Unchanged | Still editable/stored, but cannot override platform collection |
| Seller `/api/taxes/status` | Existing response | Preserves saved preferences but reports `automaticTaxAtCheckout:true`, platform liability and effective shipping-tax policy |
| Calculation failure | Existing hosted fallback / no tax-free fallback | Same; platform configuration must succeed before payment |
| Policy lookup failure | Checkout fails rather than guessing | Same; no silent fallback that could drop platform collection |

There is no state threshold detector, registration provisioning, automatic
filing, automatic tax remittance, historical backfill, payout/commission
reallocation or change to customs duties in this switch. Existing seller-facing
`/api/taxes/calculate` estimates remain seller-account estimates, not checkout
authority.

**Finance launch check:** the existing seller-net calculation includes collected
tax in gross less fees. This change does **not** reserve tax separately from
seller payouts. Platform liability must not be enabled for real sales until the
advisor and finance owner have approved the tax-funding/payout/remittance
arrangements. Changing Stripe's liability field alone is not a complete tax
compliance or treasury implementation.

## Administration

The setting is the global `feature_flags` row `marketplaceCollectsTax`.
Migration `646_marketplace_tax_policy.sql` inserts **false** only when absent;
it never overwrites an existing choice. Missing row also means false.

Existing admin-only API (authentication + admin role required):

```http
PUT /api/config/features/marketplaceCollectsTax
Content-Type: application/json

{"enabled": true}
```

Use `{"enabled": false}` to disable. This document does not execute either
request. The same endpoint is available under `/api/v1/config/features/...`.
`GET /api/config/features` reports the stored value. Server checkout reads are
uncached and do not trust the public endpoint's browser cache.

Disabling affects new pricing/sessions only. Existing hosted sessions keep their
Stripe liability; persisted in-app/draw calculations retain their original
liability for delayed or retried callbacks.

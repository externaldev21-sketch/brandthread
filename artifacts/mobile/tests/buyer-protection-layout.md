# Buyer payout disclosure layout audit

Run:

```sh
pnpm --filter @workspace/mobile exec vitest run tests/buyerProtection.test.ts tests/buyer-protection-layout.test.ts
pnpm --filter @workspace/mobile exec node tests/buyer-protection-layout.web.mjs
```

If Chromium is not installed at Playwright's default location, set
`PLAYWRIGHT_CHROMIUM_PATH` to the environment's installed Chromium executable.
Screenshots are written to the ignored `generated-artifacts/buyer-protection-layout/`
directory at the workspace root.

## Verified on 2026-11-06

72 measured combinations passed: product note, checkout disclosure sheet and
order note; preorder and regular purchases; widths 320, 360 and 375px;
font scales 1, 1.5, 2 and 3.2; viewport height 640px.

The audit uses the production `BuyerProtectionNote` and `ReviewLegal`, including
the sheet's real disclosure content and open/close state. It checks:

- Exact, unchanged preorder wording: three days after carrier/buyer-confirmed
  delivery; no open return/chargeback; tracking alone does not release payment;
  automatic refund for cancellation or missed shipping deadline.
- Existing moving-parcel refund explanation remains present.
- Regular orders do not receive the preorder-specific sentence.
- Actual text boxes/glyph ranges do not overlap, truncate, leave the viewport
  horizontally, or clip vertically.
- Final Terms link is reachable by scrolling at every scale.
- Both checkout legal links remain available; closing the sheet restores access
  to the footer control, which remains inside the viewport and responds to taps.

The native scroll boundary and the product/order/checkout call sites are guarded
by the companion structural tests. The content-copy tests lock the approved
wording independently.

## Evidence limits

This is **RN Web component-layout evidence**, not a whole-screen payment test
or native-device certification. Palette, navigation, icons and animated sheet
chrome are replaced with isolated harness seams. The harness mirrors the real
sheet's 88% height limit and scroll boundary. OS font scaling is explicitly
simulated because browser RN Web text does not inherit native fontScale.
No Stripe calls or payment handlers are involved or changed.

For native release acceptance, check the same three surfaces on small iOS and
Android devices with maximum accessibility text: scroll every sentence and
Terms into view, dismiss the real sheet using its native gestures/back action,
and confirm Buy now/Pay/order actions remain reachable without making a payment.

An additional run of `checkout-redesign.structure.test.ts` returned 35 passes and
two failures in unrelated existing theme/confirmation expectations:
`is one flat page: no card containers, hairline dividers, uppercase section labels`
and `routes View order with the verified order id only`.
Neither referenced production implementation was modified by this work.

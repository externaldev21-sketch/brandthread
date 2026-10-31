/** Checkout information shared by product, checkout, order and preview surfaces. */
export const BUYER_PROTECTION_TITLE = 'Secure checkout';

/** Explicit copy: legal sentence edits must not silently remove this information. */
export function buyerProtectionLines({ preorder = false }: { preorder?: boolean } = {}): string[] {
  const lines = [
    'You pay through Brandthread, and your card details go to Stripe, never the seller.',
    "Returns and cancellations follow the seller's policy, shown on their store.",
    "If you and the seller can't sort out a problem, Brandthread support will review it.",
  ];
  if (preorder) lines.push("Your payment is held until the seller ships. If the drop is cancelled or doesn't ship by its deadline, you're refunded automatically.");
  return lines;
}

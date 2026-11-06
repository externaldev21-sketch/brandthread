/** Checkout information shared by product, checkout, order and preview surfaces. */
export const BUYER_PROTECTION_TITLE = 'Secure checkout';

/** Explicit copy: legal sentence edits must not silently remove this information. */
export function buyerProtectionLines({ preorder = false }: { preorder?: boolean } = {}): string[] {
  const lines = [
    'You pay through Brandthread, and your card details go to Stripe, never the seller.',
    "Returns and cancellations follow the seller's policy, shown on their store.",
    "If you and the seller can't sort out a problem, Brandthread support will review it.",
    'If an item has not arrived by its delivery deadline, report it from your order as "Order not received". A missing delivery scan alone does not automatically refund a parcel the carrier has scanned.',
    'If your not-received claim concerns a parcel still in transit or out for delivery, its original item deadline gets one five-day extension, not five days from your claim. You and the seller are notified.',
    'If the carrier reports a delivery failure or return to sender during the extension, the undelivered item is refunded without waiting for the extension to end. Otherwise, it is refunded automatically if still undelivered after the extended deadline, even if the claim has closed.',
  ];
  if (preorder) lines.push("Your payment is held until 3 days after carrier-confirmed or buyer-confirmed delivery, as long as there is no open return or chargeback. Adding tracking alone does not release payment. If the drop is cancelled or doesn't ship by its deadline, you're refunded automatically.");
  return lines;
}

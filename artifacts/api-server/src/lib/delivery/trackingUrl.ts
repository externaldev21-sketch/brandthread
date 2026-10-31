/** Public carrier tracking link, shared by order details and delivery notices. */
export function carrierTrackingUrl(carrier: string | null, trackingNumber: string): string {
  const key = (carrier ?? "").toLowerCase();
  const encoded = encodeURIComponent(trackingNumber);
  if (key.includes("usps")) return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${encoded}`;
  if (key.includes("ups")) return `https://www.ups.com/track?tracknum=${encoded}`;
  if (key.includes("fedex")) return `https://www.fedex.com/fedextrack/?trknbr=${encoded}`;
  if (key.includes("dhl")) return `https://www.dhl.com/en/express/tracking.html?AWB=${encoded}`;
  return `https://www.google.com/search?q=${encoded}+tracking`;
}

/** Seller policies are free text, not a structured duration. Only recognise an
 * explicit return window; unrelated shipping/processing durations do not count. */
export function sellerReturnWindowDays(policy: string | null | undefined): number {
  const match = policy?.match(/\b(\d{1,4})[\s-]*day\s+returns?\b/i)
    ?? policy?.match(/\b(?:return(?:s|\s+window)?|returned)\s*(?:(?:are\s+)?(?:accepted|allowed|available)\s*)?(?:within|up\s+to|of|:)?\s*(\d{1,4})\s*days?\b/i);
  return match ? Number(match[1]) : 30;
}

export function assertReturnDeliveryWindow(
  order: { status: string; deliveredAt: Date | null; deliveryConfirmedBy: string | null },
  windowDays: number,
  now = Date.now(),
): void {
  if (!["shipped", "fulfilled", "delivered"].includes(order.status)
    || !order.deliveredAt || order.deliveredAt.getTime() > now
    || order.deliveryConfirmedBy === "seller") {
    throw Object.assign(new Error("You can request a return only after delivery is confirmed."), {
      status: 400, code: "RETURN_NOT_DELIVERED",
    });
  }
  if (now >= order.deliveredAt.getTime() + windowDays * 86_400_000) {
    throw Object.assign(new Error(`The ${windowDays}-day return window from delivery has closed.`), {
      status: 400, code: "RETURN_WINDOW_CLOSED",
    });
  }
}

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

/** Response metadata uses the exact same eligibility rule as return creation. */
export function returnWindowForOrder(
  order: Parameters<typeof assertReturnDeliveryWindow>[0],
  policy: string | null | undefined,
  now = Date.now(),
) {
  const days = sellerReturnWindowDays(policy);
  const deadline = order.deliveredAt ? new Date(order.deliveredAt.getTime() + days * 86_400_000).toISOString() : null;
  try {
    assertReturnDeliveryWindow(order, days, now);
    return { days, deadline, eligible: true, reason: null };
  } catch (error) {
    return { days, deadline, eligible: false, reason: (error as { code: string }).code };
  }
}

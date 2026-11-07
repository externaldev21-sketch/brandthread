import { describe, expect, it } from "vitest";
import { formatMoney } from "../formatMoney";
import { returnWindowForOrder } from "../returnEligibility";

describe("Batch I shared display rules", () => {
  it("groups dollars and preserves cents", () => {
    expect(formatMoney(123456)).toBe("$1,234.56");
    expect(formatMoney(120000)).toBe("$1,200.00");
    expect(formatMoney(0)).toBe("$0.00");
  });
  it.each([14, 30, 60])("uses the seller's %i-day delivery-based window", days => {
    const deliveredAt = new Date("2026-03-04T12:00:00Z");
    const order = { status: "delivered", deliveredAt, deliveryConfirmedBy: "carrier" };
    const window = returnWindowForOrder(order, `Returns accepted within ${days} days`, deliveredAt.getTime() + 1);
    expect(window).toMatchObject({ days, eligible: true, reason: null });
    expect(window.deadline).toBe(new Date(deliveredAt.getTime() + days * 86400000).toISOString());
    expect(returnWindowForOrder(order, `${days}-day returns`, Date.parse(window.deadline!)))
      .toMatchObject({ eligible: false, reason: "RETURN_WINDOW_CLOSED" });
  });
  it("does not open a window before delivery or on a seller-only delivery claim", () => {
    expect(returnWindowForOrder({ status: "shipped", deliveredAt: null, deliveryConfirmedBy: null }, null))
      .toMatchObject({ days: 30, deadline: null, eligible: false, reason: "RETURN_NOT_DELIVERED" });
    expect(returnWindowForOrder({ status: "delivered", deliveredAt: new Date(), deliveryConfirmedBy: "seller" }, null))
      .toMatchObject({ eligible: false, reason: "RETURN_NOT_DELIVERED" });
  });
});

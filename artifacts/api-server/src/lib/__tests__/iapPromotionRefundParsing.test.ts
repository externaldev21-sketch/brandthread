import { describe, expect, it, vi } from "vitest";
import { findPurchaseInPayload, grantPromotionPurchase, promotionRefundFromWebhookEvent, type PromoStore } from "../iapPromotions";
const refund = { type: "CANCELLATION", app_user_id: "seller", transaction_id: "tx",
  product_id: "brandthread_boost_25", cancel_reason: "CUSTOMER_SUPPORT" };
describe("store promotion refund boundaries", () => {
  it("routes REFUND through the same permanent promotion revocation", () => {
    expect(promotionRefundFromWebhookEvent({ ...refund, type: "REFUND", cancel_reason: undefined }))
      .toMatchObject({ transactionId: "tx", reason: "REFUND" });
  });
  it.each(["CUSTOMER_SUPPORT", "DEVELOPER_INITIATED"])("handles %s revocations", reason => {
    expect(promotionRefundFromWebhookEvent({ ...refund, cancel_reason: reason })).toMatchObject({ transactionId: "tx", reason });
  });
  it.each(["UNSUBSCRIBE", "BILLING_ERROR", "PRICE_INCREASE", "UNKNOWN"])("does not treat %s as a promotion refund", reason => {
    expect(promotionRefundFromWebhookEvent({ ...refund, cancel_reason: reason })).toBeNull();
  });
  it("ignores subscription and unrelated product refunds", () => {
    expect(promotionRefundFromWebhookEvent({ ...refund, product_id: "growth_monthly" })).toBeNull();
    expect(promotionRefundFromWebhookEvent({ ...refund, type: "REFUND_REVERSED" })).toBeNull();
  });
  it("supports Play product identifiers and original transaction fallback", () => {
    expect(promotionRefundFromWebhookEvent({ ...refund, product_id: "brandthread_ad_25:plan", transaction_id: undefined, original_transaction_id: "original" }))
      .toMatchObject({ productId: "brandthread_ad_25:plan", transactionId: "original" });
  });
  it("refuses late grants before activating any refunded target", async () => {
    const activate = vi.fn();
    const store = { claimPurchase: async () => ({ created: false, purchase: { appUserId: "seller", refundedAt: new Date() } }), activate } as unknown as PromoStore;
    expect(await grantPromotionPurchase(store, { appUserId: "seller", productId: "brandthread_boost_25", transactionId: "tx", source: "client_verify" })).toEqual({ status: "ignored" });
    expect(activate).not.toHaveBeenCalled();
  });
  it.each([{ status: "refunded" }, { refunded_at: "2026-01-01" }, { refunded_at_ms: 123 }])("rejects explicitly refunded REST purchases %j", fields => {
    expect(findPurchaseInPayload({ items: [{ transaction_id: "tx", product_id: "brandthread_boost_25", ...fields }] }, {}, "tx")).toBeNull();
  });
});

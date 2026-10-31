import { beforeEach, describe, expect, it, vi } from "vitest";

const f = vi.hoisted(() => {
  const shipping = { name: "Test Buyer", street: "1 Test St", line2: null, city: "Test", state: "CA", zip: "90001", country: "US", phone: "5551234567" };
  return {
    snapshot: { customerId: "cus_owned", paymentMethodId: "pm_owned", email: "buyer@example.test", shipping, consentVersion: "auction-autopay-v1" },
    row: {} as any,
    price: vi.fn(), tax: vi.fn(), eligibleDiscount: vi.fn(), reserveDiscount: vi.fn(),
    reserveStock: vi.fn(), releaseStock: vi.fn(),
    create: vi.fn(), retrieve: vi.fn(), confirm: vi.fn(), cancel: vi.fn(),
    inserted: [] as any[],
    writes: [] as unknown[],
  };
});
vi.mock("@workspace/db", () => {
  const tx = {
    execute: vi.fn(async (query: unknown) => { f.writes.push(query); return { rows: [] }; }),
    insert: () => ({ values: async (values: any) => { f.row = { ...values, stripePaymentIntentId: null }; f.inserted.push(values); } }),
    update: () => ({ set: (values: any) => ({ where: async () => { if (values.stripeSessionId) Object.assign(f.row, values); } }) }),
  };
  return {
    checkoutSessions: { id: "id" }, stockReservations: { checkoutSessionId: "checkout_session_id" },
    db: {
      execute: async () => ({ rows: [{ payment_snapshot: f.snapshot }] }),
      transaction: async (fn: any) => fn(tx),
      select: () => ({ from: () => ({ where: async () => [f.row] }) }),
    },
  };
});
vi.mock("../stripe", () => ({ requireStripe: () => ({
  paymentIntents: { create: f.create, retrieve: f.retrieve, confirm: f.confirm, cancel: f.cancel },
}) }));
vi.mock("../money/cartCheckout", () => ({
  CART_CHECKOUT_KIND: "cart_checkout", MIN_CARD_CHARGE_CENTS: 50,
  priceCartGroup: f.price, calculateGroupTax: f.tax,
  groupChargeTotalCents: (g: any) => g.subtotalCents - g.bundleDiscountCents + g.shippingCents - g.discountCents + g.taxCents + g.dutiesCents,
}));
vi.mock("../money/stockReservation", () => ({ reserveStock: f.reserveStock, releaseStockReservation: f.releaseStock }));
vi.mock("../firstOrderDiscount", () => ({
  isFirstOrderDiscountEligible: f.eligibleDiscount, firstOrderDiscountForGroup: () => 500, reserveFirstOrderDiscount: f.reserveDiscount,
}));
import { attemptAuctionCharge } from "../auctionAutoCharge";

const auction = { id: "auction", variant_id: "variant", product_id: "product", stream_id: "stream" };
const offer = { bidder_id: "buyer", offer_number: 0, auto_checkout_id: null };
beforeEach(() => {
  vi.clearAllMocks();
  f.inserted.length = 0;
  f.writes.length = 0;
  f.price.mockResolvedValue({
    sellerId: "seller", items: [{ productId: "product", variantId: "variant", productName: "Piece", variantLabel: "One", quantity: 1, priceCents: 1200 }],
    subtotalCents: 1200, bundleDiscountCents: 0, bundleLines: [], discountCents: 0, shippingCents: 600, dutiesCents: 100,
    dutiesQuoteId: "duty", platformFeeCents: 100, platformFeeBps: 500, processingFeeEstimateCents: 50,
    chargePlan: { chargeModel: "destination" },
  });
  f.tax.mockResolvedValue({ taxCents: 144, calculationId: "tax_same_as_checkout" });
  f.eligibleDiscount.mockResolvedValue(false);
  f.reserveDiscount.mockResolvedValue(true);
  f.create.mockResolvedValue({ id: "pi_saved", status: "requires_confirmation" });
  f.confirm.mockResolvedValue({ id: "pi_saved", status: "succeeded" });
  f.retrieve.mockResolvedValue({ id: "pi_saved", status: "requires_action" });
  f.cancel.mockResolvedValue({ id: "pi_saved", status: "canceled" });
});

describe("automatic auction card payment", () => {
  it("uses checkout pricing/tax and stores a stock-backed checkout before charging the saved card", async () => {
    expect(await attemptAuctionCharge(auction, offer)).toBe("paid");
    expect(f.price).toHaveBeenCalledWith(expect.objectContaining({
      buyerId: "buyer", shipping: f.snapshot.shipping, automaticAuctionPayment: true,
      items: [{ productId: "product", variantId: "variant", quantity: 1, auctionId: "auction" }],
    }));
    expect(f.tax).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ subtotalCents: 1200 }), f.snapshot.shipping);
    expect(f.inserted[0]).toMatchObject({
      amountTotalCents: 2044, shippingCents: 600, taxCents: 144, dutiesCents: 100, stripeTaxCalculationId: "tax_same_as_checkout", chargeModel: "transfer",
    });
    expect(f.reserveStock).toHaveBeenCalled();
    expect(f.create).toHaveBeenCalledWith(expect.objectContaining({
      amount: 2044, customer: "cus_owned", payment_method: "pm_owned", metadata: expect.objectContaining({ kind: "cart_checkout" }),
    }), { idempotencyKey: `auction-auto-create/${f.row.id}` });
    expect(f.confirm).toHaveBeenCalledWith("pi_saved", { off_session: true }, { idempotencyKey: `auction-auto-confirm/${f.row.id}` });
    expect(f.row.stripePaymentIntentId).toBe("pi_saved");
    expect(f.releaseStock).not.toHaveBeenCalled();
  });
  it("applies and reserves the same first-order benefit as checkout", async () => {
    f.eligibleDiscount.mockResolvedValue(true);
    expect(await attemptAuctionCharge(auction, offer)).toBe("paid");
    expect(f.inserted[0]).toMatchObject({ firstOrderDiscountCents: 500, amountTotalCents: 1544 });
    expect(f.reserveDiscount).toHaveBeenCalled();
  });
  it("cancels an authentication-required payment before releasing stock for checkout fallback", async () => {
    f.confirm.mockResolvedValue({ id: "pi_saved", status: "requires_action" });
    expect(await attemptAuctionCharge(auction, offer)).toBe("checkout_required");
    expect(f.cancel).toHaveBeenCalledWith("pi_saved");
    expect(f.releaseStock).toHaveBeenCalled();
    expect(f.cancel.mock.invocationCallOrder[0]).toBeLessThan(f.releaseStock.mock.invocationCallOrder[0]);
  });
  it("recovers an ambiguous confirmation from Stripe rather than taking a second payment", async () => {
    f.confirm.mockRejectedValue(new Error("network lost"));
    f.retrieve.mockResolvedValue({ id: "pi_saved", status: "succeeded" });
    expect(await attemptAuctionCharge(auction, offer)).toBe("paid");
    expect(f.create).toHaveBeenCalledTimes(1);
    expect(f.cancel).not.toHaveBeenCalled();
  });
  it("never falls back or releases inventory while payment is processing", async () => {
    f.confirm.mockResolvedValue({ id: "pi_saved", status: "processing" });
    expect(await attemptAuctionCharge(auction, offer)).toBe("pending");
    expect(f.cancel).not.toHaveBeenCalled();
    expect(f.releaseStock).not.toHaveBeenCalled();
  });
  it("resumes a persisted attempt without repricing or creating another intent", async () => {
    f.row = { id: "checkout_saved", stripePaymentIntentId: "pi_saved", amountTotalCents: 2044 };
    f.retrieve.mockResolvedValue({ id: "pi_saved", status: "succeeded" });
    expect(await attemptAuctionCharge(auction, { ...offer, auto_checkout_id: "checkout_saved" })).toBe("paid");
    expect(f.price).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
  });
  it("recovers an unconfirmed intent after expiry only to cancel, never to take a late payment", async () => {
    f.row = { id: "checkout_saved", stripePaymentIntentId: null, amountTotalCents: 2044 };
    expect(await attemptAuctionCharge(auction, { ...offer, auto_checkout_id: "checkout_saved" }, true)).toBe("checkout_required");
    expect(f.create).toHaveBeenCalledWith(expect.objectContaining({ amount: 2044 }), { idempotencyKey: "auction-auto-create/checkout_saved" });
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.cancel).toHaveBeenCalledWith("pi_saved");
  });
  it("releases a definitively rejected create, but preserves an ambiguous network attempt", async () => {
    f.create.mockRejectedValue({ statusCode: 400, type: "StripeInvalidRequestError" });
    expect(await attemptAuctionCharge(auction, offer)).toBe("checkout_required");
    expect(f.releaseStock).toHaveBeenCalledTimes(1);
    // Link + checkout deletion and clearing the durable pointer prevent a
    // definitive rejection from becoming an unrecoverable "unknown payment".
    const { PgDialect } = await import("drizzle-orm/pg-core");
    const dialect = new PgDialect();
    const writes = f.writes.map(query => dialect.sqlToQuery(query as any).sql).join("\n");
    expect(writes).toContain("DELETE FROM live_auction_checkouts");
    expect(writes).toContain("DELETE FROM checkout_sessions");
    expect(writes).toContain("SET auto_checkout_id = NULL");
    f.releaseStock.mockClear();
    f.create.mockRejectedValue(new Error("network"));
    await expect(attemptAuctionCharge(auction, offer)).rejects.toThrow("network");
    expect(f.releaseStock).not.toHaveBeenCalled();
  });
  it("keeps idempotency conflicts unresolved even when Stripe reports HTTP 400", async () => {
    f.create.mockRejectedValue({ statusCode: 400, type: "StripeIdempotencyError" });
    await expect(attemptAuctionCharge(auction, offer)).rejects.toMatchObject({ type: "StripeIdempotencyError" });
    expect(f.releaseStock).not.toHaveBeenCalled();
  });
});

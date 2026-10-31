import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  flag: undefined as boolean | undefined,
  config: null as { automaticTaxOptedOut: boolean; shippingTaxOptedOut: boolean } | null,
  lookupFails: false,
  tax: vi.fn(),
}));
vi.mock("@workspace/db", async (original) => ({
  ...await original<typeof import("@workspace/db")>(),
  db: {
    execute: vi.fn(async () => {
      if (state.lookupFails) throw new Error("Tax policy unavailable");
      return { rows: state.flag === undefined ? [] : [{ enabled: state.flag }] };
    }),
    select: () => ({ from: () => ({ where: () => ({ limit: async () => state.config ? [state.config] : [] }) }) }),
  },
}));
import { checkoutAutomaticTax, loadSellerTaxSwitches, shippingProductData } from "../sellerTaxSwitches";
import { calculateGroupTax, type PricedGroup } from "../money/cartCheckout";
import { buildGuestCheckoutSessionParams } from "../money/guestCheckoutSession";

const shipping = { name: "Test Buyer", street: "1 Test St", line2: null, city: "Austin", state: "TX", zip: "78701", country: "US", phone: "5551234567" };
const group = {
  sellerId: "seller", sellerStripeAccountId: "acct_seller",
  items: [{ variantId: "variant", quantity: 1, priceCents: 1000 }],
  subtotalCents: 1000, discountCents: 0, bundleDiscountCents: 0, shippingCents: 200,
  merchandiseDiscountCents: 0, shippingDiscountCents: 0,
} as unknown as PricedGroup;
beforeEach(() => {
  state.flag = undefined;
  state.config = null;
  state.lookupFails = false;
  state.tax.mockReset().mockResolvedValue({ id: "taxcalc_test", tax_amount_exclusive: 96 });
});

describe("marketplaceCollectsTax (default off)", () => {
  it.each([undefined, false])("preserves seller liability when flag is %s", async enabled => {
    state.flag = enabled;
    const switches = await loadSellerTaxSwitches("seller");
    expect(switches).toEqual({ automaticTax: true, shippingTax: true });
    expect(checkoutAutomaticTax(switches, "acct_seller")).toEqual({
      enabled: true, liability: { type: "account", account: "acct_seller" },
    });
  });
  it("preserves both seller opt-outs when off, including skipping Stripe calculation", async () => {
    state.flag = false;
    state.config = { automaticTaxOptedOut: true, shippingTaxOptedOut: true };
    const switches = await loadSellerTaxSwitches("seller");
    expect(checkoutAutomaticTax(switches, "acct_seller")).toEqual({ enabled: false });
    expect(shippingProductData("Shipping", switches).tax_code).toBe("txcd_00000000");
    expect(await calculateGroupTax({ tax: { calculations: { create: state.tax } } } as any, group, shipping))
      .toEqual({ taxCents: 0, calculationId: null });
    expect(state.tax).not.toHaveBeenCalled();
  });
  it("overrides both seller opt-outs when on and puts hosted liability on the platform", async () => {
    state.flag = true;
    state.config = { automaticTaxOptedOut: true, shippingTaxOptedOut: true };
    const switches = await loadSellerTaxSwitches("seller");
    expect(switches).toEqual({ automaticTax: true, shippingTax: true, liability: "platform" });
    expect(checkoutAutomaticTax(switches, "acct_seller")).toEqual({ enabled: true, liability: { type: "self" } });
    expect(shippingProductData("Shipping", switches)).toEqual({ name: "Shipping" });
    // It does not rewrite the seller's preferences.
    expect(state.config).toEqual({ automaticTaxOptedOut: true, shippingTaxOptedOut: true });
  });
  it.each(["hosted", "embedded"] as const)("uses platform liability for guest %s checkout too", async uiMode => {
    state.flag = true;
    const params = buildGuestCheckoutSessionParams({
      lineItems: [], sellerStripeAccountId: "acct_seller", shipping, uiMode,
      successUrl: "https://example.test/paid", cancelUrl: "https://example.test/cancel",
      email: "buyer@example.test", customerId: "cus_buyer", checkoutId: "checkout",
      dropId: null, couponId: null, paymentIntentData: {},
      taxSwitches: await loadSellerTaxSwitches("seller"),
    });
    expect(params.automatic_tax).toEqual({ enabled: true, liability: { type: "self" } });
  });
  it("calculates platform tax with shipping, without a connected-account request header", async () => {
    state.flag = true;
    state.config = { automaticTaxOptedOut: true, shippingTaxOptedOut: true };
    expect(await calculateGroupTax({ tax: { calculations: { create: state.tax } } } as any, group, shipping))
      .toEqual({ taxCents: 96, calculationId: "taxcalc_test", taxLiability: "platform" });
    const [params, options] = state.tax.mock.calls[0];
    expect(params.shipping_cost).toEqual({ amount: 200, tax_behavior: "exclusive" });
    expect(options).toEqual({});
  });
  it("keeps seller-owned calculations on the connected account when off", async () => {
    await calculateGroupTax({ tax: { calculations: { create: state.tax } } } as any, group, shipping);
    expect(state.tax.mock.calls[0][1]).toEqual({ stripeAccount: "acct_seller" });
  });
  it("fails closed on policy lookup failure instead of applying an opt-out", async () => {
    state.lookupFails = true;
    await expect(loadSellerTaxSwitches("seller")).rejects.toThrow("Tax policy unavailable");
    expect(state.tax).not.toHaveBeenCalled();
  });
  it("does not turn a platform Stripe Tax failure into a tax-free charge", async () => {
    state.flag = true;
    state.tax.mockRejectedValue(new Error("Platform registrations unavailable"));
    await expect(calculateGroupTax({ tax: { calculations: { create: state.tax } } } as any, group, shipping))
      .rejects.toMatchObject({ code: "USE_HOSTED_CHECKOUT" });
  });
});

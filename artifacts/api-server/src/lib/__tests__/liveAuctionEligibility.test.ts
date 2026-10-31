import { beforeEach, describe, expect, it, vi } from "vitest";
const f = vi.hoisted(() => ({
  execute: vi.fn(), customer: vi.fn(), cards: vi.fn(),
}));
vi.mock("@workspace/db", () => ({ db: { execute: f.execute } }));
vi.mock("../stripe", () => ({ requireStripe: () => ({
  customers: { retrieve: f.customer }, paymentMethods: { list: f.cards },
}) }));
import { auctionBidEligibility } from "../liveAuctionEligibility";

const at = new Date("2026-10-30T12:00:00Z");
const address = { recipient_name: "Test Buyer", street: "1 Test St", city: "Test", state: "CA", postal_code: "90001", country: "US", phone: "5551234567" };
function dbAnswers(blocked: string | null = null, customerId: string | null = "cus_owned", shipping: any = address) {
  f.execute.mockResolvedValueOnce({ rows: [{ blocked_until: blocked }] })
    .mockResolvedValueOnce({ rows: [{ stripe_customer_id: customerId, email: "test@example.test" }] })
    .mockResolvedValueOnce({ rows: shipping ? [shipping] : [] });
}
beforeEach(() => {
  vi.resetAllMocks();
  f.customer.mockResolvedValue({ id: "cus_owned", invoice_settings: { default_payment_method: "pm_default" } });
  f.cards.mockResolvedValue({ data: [
    { id: "pm_expired", card: { exp_year: 2025, exp_month: 12 } },
    { id: "pm_other", card: { exp_year: 2028, exp_month: 1 } },
    { id: "pm_default", card: { exp_year: 2026, exp_month: 10 } },
  ] });
});
describe("server-authoritative auction eligibility", () => {
  it("blocks an unpaid winner before contacting Stripe", async () => {
    dbAnswers("2026-11-20T12:00:00Z");
    const result = await auctionBidEligibility("buyer", at);
    expect(result.eligibility).toMatchObject({ eligible: false, code: "AUCTION_UNPAID_WIN", blockedUntil: "2026-11-20T12:00:00.000Z" });
    expect(f.cards).not.toHaveBeenCalled();
  });
  it("requires a persistent Stripe customer and an attached, unexpired card", async () => {
    dbAnswers(null, null);
    expect((await auctionBidEligibility("buyer", at)).eligibility.code).toBe("AUCTION_CARD_REQUIRED");
    f.execute.mockReset();
    dbAnswers();
    f.cards.mockResolvedValue({ data: [{ id: "expired", card: { exp_year: 2025, exp_month: 1 } }] });
    expect((await auctionBidEligibility("buyer", at)).eligibility.code).toBe("AUCTION_CARD_REQUIRED");
    expect(f.cards).toHaveBeenCalledWith({ customer: "cus_owned", type: "card", limit: 100 });
  });
  it("selects the default card and snapshots the saved shipping destination", async () => {
    dbAnswers();
    const result = await auctionBidEligibility("buyer", at);
    expect(result.eligibility.eligible).toBe(true);
    expect(result.snapshot).toMatchObject({ customerId: "cus_owned", paymentMethodId: "pm_default", shipping: { zip: "90001", phone: "5551234567" } });
  });
  it("falls back to another valid owned card when the default is missing", async () => {
    dbAnswers();
    f.customer.mockResolvedValue({ id: "cus_owned", invoice_settings: { default_payment_method: "pm_detached" } });
    expect((await auctionBidEligibility("buyer", at)).snapshot?.paymentMethodId).toBe("pm_other");
  });
  it.each([null, { ...address, phone: "" }, { ...address, postal_code: "" }])("requires complete saved delivery details (%j)", async shipping => {
    dbAnswers(null, "cus_owned", shipping);
    expect((await auctionBidEligibility("buyer", at)).eligibility.code).toBe("AUCTION_ADDRESS_REQUIRED");
  });
  it("does not substitute stale cached eligibility if Stripe is unavailable", async () => {
    dbAnswers();
    f.cards.mockRejectedValue(new Error("Stripe unavailable"));
    await expect(auctionBidEligibility("buyer", at)).rejects.toThrow("Stripe unavailable");
  });
});

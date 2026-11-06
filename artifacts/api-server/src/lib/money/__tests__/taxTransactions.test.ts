import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  create: vi.fn(), marked: vi.fn(), group: {} as any, selections: [] as any[],
}));
vi.mock("../../stripe", () => ({ stripe: { tax: { transactions: { createFromCalculation: state.create } } } }));
vi.mock("@workspace/db", async (original) => {
  const actual = await original<typeof import("@workspace/db")>();
  const chain = () => {
    const result = state.selections.shift() ?? [];
    const q: any = { from: () => q, where: () => q, orderBy: () => q, limit: () => Promise.resolve(result) };
    return q;
  };
  return { ...actual, db: {
    select: chain,
    update: () => ({ set: (value: unknown) => ({ where: async () => state.marked(value) }) }),
  } };
});
import { recordCartTaxTransaction, sweepCartTaxTransactions } from "../taxTransactions";

beforeEach(() => {
  state.create.mockReset();
  state.marked.mockReset();
  state.group = { id: "cs", sellerId: "seller", stripeSessionId: "session",
    stripeTaxCalculationId: "calc", stripeTaxLiability: "seller", stripeTaxRecordedAt: null };
  state.selections = [];
});
describe("durable Stripe Tax acknowledgement", () => {
  it("leaves failures unacknowledged and retries successfully in the money sweep", async () => {
    state.selections = [[{ id: "order" }], [{ stripeAccountId: "acct" }]];
    state.create.mockRejectedValueOnce(new Error("Stripe unavailable"));
    await expect(recordCartTaxTransaction(state.group)).rejects.toThrow("Stripe unavailable");
    expect(state.marked).not.toHaveBeenCalled();
    state.selections = [[state.group], [{ id: "order" }], [{ stripeAccountId: "acct" }]];
    state.create.mockResolvedValueOnce({ id: "tax_tx" });
    expect(await sweepCartTaxTransactions()).toBe(1);
    expect(state.marked).toHaveBeenCalledWith({ stripeTaxRecordedAt: expect.any(Date) });
    expect(state.create.mock.calls[0]).toEqual(state.create.mock.calls[1]);
    expect(state.create).toHaveBeenLastCalledWith(
      { calculation: "calc", reference: "order" }, { stripeAccount: "acct", idempotencyKey: "tax-transaction/order" });
  });
  it("uses snapshotted platform liability without a seller connected account", async () => {
    state.group.stripeTaxLiability = "platform";
    state.selections = [[{ id: "order" }], []];
    await recordCartTaxTransaction(state.group);
    expect(state.create).toHaveBeenCalledWith(
      { calculation: "calc", reference: "order" }, { idempotencyKey: "tax-transaction/order" });
  });
  it("does not re-record an acknowledged transaction", async () => {
    await recordCartTaxTransaction({ ...state.group, stripeTaxRecordedAt: new Date() });
    expect(state.create).not.toHaveBeenCalled();
  });
});

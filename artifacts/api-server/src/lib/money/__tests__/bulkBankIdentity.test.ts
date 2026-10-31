import { describe, expect, it, vi } from "vitest";
import { BulkBankIdentityError, connectedBankFingerprints } from "../bulkBankIdentity";
import { failedDropAlertThresholdCents } from "../dropShortfall";

describe("bulk bank identity", () => {
  it("checks every page of the live connected-account bank list", async () => {
    const list = vi.fn().mockResolvedValueOnce({
      data: [{ id: "ba_first", object: "bank_account", fingerprint: "fp_first" }], has_more: true,
    }).mockResolvedValueOnce({
      data: [{ id: "ba_last", object: "bank_account", fingerprint: "fp_last" }], has_more: false,
    });
    expect(await connectedBankFingerprints({ accounts: { listExternalAccounts: list } } as any, "acct_test"))
      .toEqual(["fp_first", "fp_last"]);
    expect(list.mock.calls[1][1].starting_after).toBe("ba_first");
  });
  it("fails closed on missing fingerprints or provider failure", async () => {
    const stripe = { accounts: { listExternalAccounts: vi.fn().mockResolvedValue({
      data: [{ id: "ba_missing", object: "bank_account" }], has_more: false,
    }) } } as any;
    await expect(connectedBankFingerprints(stripe, "acct_test")).rejects.toBeInstanceOf(BulkBankIdentityError);
    stripe.accounts.listExternalAccounts.mockRejectedValue(new Error("provider offline"));
    await expect(connectedBankFingerprints(stripe, "acct_test")).rejects.toMatchObject({ code: "BANK_IDENTITY_UNAVAILABLE" });
  });
  it("accepts no seller Stripe account without inventing a bank identity", async () => {
    expect(await connectedBankFingerprints({} as any, null)).toEqual([]);
  });
  it("uses a configurable, bounded alert amount in integer cents", () => {
    expect(failedDropAlertThresholdCents({})).toBe(100_000);
    expect(failedDropAlertThresholdCents({ FAILED_DROP_SHORTFALL_ALERT_CENTS: "2000" })).toBe(2000);
    expect(failedDropAlertThresholdCents({ FAILED_DROP_SHORTFALL_ALERT_CENTS: "-1" })).toBe(100_000);
  });
});

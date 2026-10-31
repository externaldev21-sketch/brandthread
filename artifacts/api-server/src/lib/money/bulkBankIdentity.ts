import type Stripe from "stripe";

export class BulkBankIdentityError extends Error {
  readonly status = 503;
  readonly code = "BANK_IDENTITY_UNAVAILABLE";
  constructor() { super("Bank ownership could not be verified. Try again before paying from held funds."); }
}

/** Live Stripe bank fingerprints only; never trust bank last4 or client input. */
export async function connectedBankFingerprints(stripe: Pick<Stripe, "accounts">, accountId: string | null | undefined): Promise<string[]> {
  if (!accountId) return [];
  const fingerprints: string[] = [];
  let cursor: string | undefined;
  try {
    for (let page = 0; page < 10; page++) {
      const result = await stripe.accounts.listExternalAccounts(accountId, {
        object: "bank_account", limit: 100, ...(cursor ? { starting_after: cursor } : {}),
      });
      for (const bank of result.data) {
        if (bank.object !== "bank_account" || !bank.fingerprint) throw new BulkBankIdentityError();
        fingerprints.push(bank.fingerprint);
      }
      if (!result.has_more) return fingerprints;
      cursor = result.data.at(-1)?.id;
      if (!cursor) throw new BulkBankIdentityError();
    }
  } catch {
    // Do not leak provider response details or allow a lookup failure to
    // bypass the independence check.
    throw new BulkBankIdentityError();
  }
  throw new BulkBankIdentityError();
}

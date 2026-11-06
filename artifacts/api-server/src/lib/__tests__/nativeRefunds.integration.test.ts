import { afterAll, describe, expect, it, vi } from "vitest";
import { db, sellerSubscriptionEntitlements } from "@workspace/db";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";

const provider = vi.hoisted(() => ({ fail: false, date: "2026-10-01T00:00:00Z" }));
vi.mock("@replit/connectors-sdk", () => ({
  ReplitConnectors: class {
    async proxy(_name: string, path: string) {
      if (provider.fail) throw new Error("Provider unavailable");
      return new Response(JSON.stringify(path.includes("/products?") ? { items: [] } : {
        items: [{ product_identifier: "brandthread_pro_monthly", transaction_id: "refunded-tx",
          purchase_date: provider.date, expires_date: "2099-01-01T00:00:00Z", status: "active" }],
      }));
    }
  },
}));
import { nativeRefundFromEvent, reconcileRevenueCatEntitlement, resolveEffectiveEntitlement, revokeNativePurchase } from "../nativeEntitlements";

const user = `test-native-refund-${randomUUID()}`;
afterAll(async () => {
  await db.delete(sellerSubscriptionEntitlements).where(eq(sellerSubscriptionEntitlements.clerkUserId, user));
  vi.unstubAllEnvs();
});
describe("native refund persistence", () => {
  it("expires access immediately even offline and never restores the refunded purchase", async () => {
    vi.stubEnv("REVENUECAT_PROJECT_ID", "test-project");
    expect(await reconcileRevenueCatEntitlement(user)).toMatchObject({ status: "active" });
    const refund = nativeRefundFromEvent({ type: "REFUND", product_id: "brandthread_pro_monthly",
      transaction_id: "refunded-tx", purchased_at_ms: Date.parse(provider.date) })!;
    provider.fail = true;
    await revokeNativePurchase(user, refund);
    await expect(reconcileRevenueCatEntitlement(user)).rejects.toThrow("Provider unavailable");
    let [cached] = await db.select().from(sellerSubscriptionEntitlements)
      .where(eq(sellerSubscriptionEntitlements.clerkUserId, user));
    expect(cached.status).toBe("expired");
    expect(resolveEffectiveEntitlement({ planId: "growth", status: "active" }, cached))
      .toMatchObject({ provider: "stripe", planId: "growth" });
    provider.fail = false;
    expect(await reconcileRevenueCatEntitlement(user)).toMatchObject({ status: "expired" });
    // Duplicate refund and delayed renewal/restore reads remain terminal.
    await revokeNativePurchase(user, refund);
    expect(await reconcileRevenueCatEntitlement(user)).toMatchObject({ status: "expired" });
    [cached] = await db.select().from(sellerSubscriptionEntitlements)
      .where(eq(sellerSubscriptionEntitlements.clerkUserId, user));
    expect((cached.providerData as any)._brandthreadRefunds).toHaveLength(1);
  });
});

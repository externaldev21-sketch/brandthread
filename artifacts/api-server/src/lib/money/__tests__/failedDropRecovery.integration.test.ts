import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../stripe", async (original) => {
  const actual = await original<typeof import("../../stripe")>();
  const { fake } = await import("./fakeStripe");
  return { ...actual, stripe: fake.stripe, requireStripe: () => fake.stripe };
});
vi.mock("../../push", async (original) => ({
  ...await original<typeof import("../../push")>(), sendPushToUser: async () => {},
}));
vi.mock("../../../middlewares/requireAuth", () => ({
  requireAuth: (req: any, _res: unknown, next: () => void) => {
    req.clerkUserId = req.headers["x-test-user"]; next();
  },
}));
vi.mock("../../../middlewares/requireRole", async (original) => ({
  ...await original<Record<string, unknown>>(),
  teamContext: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  requireRole: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  requirePermission: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import { and, eq } from "drizzle-orm";
import { db, drops, dropWallets, notificationsFeed, sellerRecoveries, sellerRecoveryApplications, sampleOrders, users } from "@workspace/db";
import { fake } from "./fakeStripe";
import {
  call, expectLedgerBalanced, held, pay, reloadOrder, seedBulkOrder, seedBuyer, seedDrop, seedManufacturer,
  seedProduct, seedSeller, setTracking, startApp, walletFor,
} from "./moneyHarness";
import { failDrop } from "../dropLifecycle";
import { failedDropShortfallReport, moveFailedDropShortfall, sweepFailedDropShortfalls } from "../dropShortfall";
import { payoutPauseForRecovery, sellerRecoveryOwedCents } from "../sellerRecovery";
import { recordBulkReversalToHeld, releaseOrderFunds } from "../escrow";
import { recordDelivery } from "../../delivery/deliveryState";
import { logger } from "../../logger";
import sampleOrdersRouter from "../../../routes/sample-orders";
import adminMoneyRouter from "../../../routes/admin/money";
import { requireAdmin } from "../../../routes/admin/guard";

let app: Awaited<ReturnType<typeof startApp>>;
beforeAll(async () => {
  process.env.PAYOUT_MODE = "hold";
  process.env.PREORDER_BULK_MAX_PCT = "60";
  app = await startApp((server) => {
    server.use((req: any, _res, next) => { req.clerkUserId = req.headers["x-test-user"]; next(); });
    server.use("/api/sample-orders", sampleOrdersRouter);
    server.use("/api/admin", requireAdmin, adminMoneyRouter);
  });
});
beforeEach(() => fake.reset());
afterAll(async () => { await app.close(); await expectLedgerBalanced(); });

async function fundedDrop() {
  const seller = await seedSeller("failed-debt");
  await db.update(users).set({ verified: true, verificationStatus: "verified" }).where(eq(users.clerkId, seller));
  const buyer = await seedBuyer("failed-debt");
  const drop = await seedDrop(seller);
  const product = await seedProduct(seller, { priceCents: 1_000_000, dropId: drop.id });
  const { order } = await pay({ sellerId: seller, buyerId: buyer, chargeModel: "held",
    dropId: drop.id, items: [{ ...product, quantity: 1 }] });
  const manufacturer = await seedManufacturer();
  const wallet = await walletFor(drop.id);
  const bulk = await seedBulkOrder(seller, manufacturer.id, Math.floor(wallet.balanceCents / 2));
  return { seller, buyer, drop, order, manufacturer, wallet, bulk };
}

async function payBulk(f: Awaited<ReturnType<typeof fundedDrop>>) {
  const response = await call(app.base, "POST", `/api/sample-orders/${f.bulk.id}/pay-from-wallet`, f.seller, { walletId: f.wallet.id });
  expect(response, JSON.stringify(response.body)).toMatchObject({ status: 200 });
}

describe("failed preorder shortfalls become collectable seller debt", () => {
  it("refunds the buyers, moves the shortfall once, reports it, blocks cash-out and nets the next payout", async () => {
    const f = await fundedDrop();
    const admin = await seedBuyer("shortfall-alert");
    await db.update(users).set({ role: "admin" }).where(eq(users.clerkId, admin));
    await payBulk(f);
    await db.update(drops).set({ fulfillmentDeadlineAt: new Date(Date.now() - 60_000) }).where(eq(drops.id, f.drop.id));
    const log = vi.spyOn(logger, "error");
    const result = await failDrop(f.drop.id, "deadline_passed", "system:test");
    expect(result).toMatchObject({ state: "failed", refunded: 1, errors: 0 });
    expect((await reloadOrder(f.order.id)).refundedCents).toBe(1_000_000);
    expect(fake.state.refunds).toHaveLength(1);
    const [debt] = await db.select().from(sellerRecoveries).where(eq(sellerRecoveries.dropId, f.drop.id));
    expect(debt.source).toBe("failed_drop");
    expect(debt.amountCents).toBeGreaterThanOrEqual(f.bulk.priceCents);
    expect(await held(f.seller, { dropId: f.drop.id })).toBe(0);
    expect(await sellerRecoveryOwedCents(db, f.seller)).toBe(debt.amountCents);
    expect(await payoutPauseForRecovery(db, f.seller)).toEqual({ paused: true, owedCents: debt.amountCents });
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ alert: "failed_drop_shortfall", dropId: f.drop.id }), expect.any(String));
    log.mockRestore();
    expect((await failedDropShortfallReport()).find((r) => r.dropId === f.drop.id)?.outstandingCents).toBe(debt.amountCents);
    const notices = await db.select().from(notificationsFeed).where(and(
      eq(notificationsFeed.userId, f.seller), eq(notificationsFeed.type, "failed_drop_recovery_opened"),
    ));
    expect(notices).toHaveLength(1);
    expect(await db.select().from(notificationsFeed).where(and(
      eq(notificationsFeed.userId, admin), eq(notificationsFeed.type, "failed_drop_shortfall_alert"),
      eq(notificationsFeed.targetId, f.drop.id),
    ))).toHaveLength(1);
    await failDrop(f.drop.id, "seller_cancelled", f.seller);
    await sweepFailedDropShortfalls();
    expect(fake.state.refunds).toHaveLength(1);
    expect(await sellerRecoveryOwedCents(db, f.seller)).toBe(debt.amountCents);

    const nextDrop = await seedDrop(f.seller);
    const nextProduct = await seedProduct(f.seller, { priceCents: 2_000_000, dropId: nextDrop.id });
    const { order: next } = await pay({ sellerId: f.seller, buyerId: await seedBuyer("next"),
      chargeModel: "held", dropId: nextDrop.id, items: [{ ...nextProduct, quantity: 1 }] });
    await setTracking(next.id);
    expect(await recordDelivery({ orderId: next.id, source: "buyer" })).toMatchObject({ allDelivered: true });
    const delivered = await reloadOrder(next.id);
    expect(delivered.payoutReleaseAt).not.toBeNull();
    const beforeTransfer = fake.state.transfers.length;
    const released = await releaseOrderFunds(next.id, "sweeper", { now: new Date(delivered.payoutReleaseAt!.getTime() + 1) });
    expect(released, JSON.stringify(released)).toMatchObject({ execution: { state: "paid" } });
    // Release records keep the original entitlement plus the separate netted
    // amount. Only the provider transfer is reduced.
    expect(released.execution).toMatchObject({
      amountCents: next.sellerNetCents, recoveryNettedCents: debt.amountCents,
    });
    expect(fake.state.transfers).toHaveLength(beforeTransfer + 1);
    expect(fake.state.transfers.at(-1)?.amount).toBe(next.sellerNetCents - debt.amountCents);
    const [settled] = await db.select().from(sellerRecoveries).where(eq(sellerRecoveries.id, debt.id));
    expect(settled).toMatchObject({ status: "recovered", recoveredCents: debt.amountCents });
    expect(await sellerRecoveryOwedCents(db, f.seller)).toBe(0);
    expect((await failedDropShortfallReport()).some((r) => r.dropId === f.drop.id)).toBe(false);
    const applications = await db.select().from(sellerRecoveryApplications).where(eq(sellerRecoveryApplications.recoveryId, debt.id));
    expect(applications).toHaveLength(1);
    expect(applications[0].source).toBe("release_netting");
    await expectLedgerBalanced();
  });

  it("handles seller cancellation and concurrent reconciliation without duplicating debt", async () => {
    const f = await fundedDrop();
    await payBulk(f);
    await failDrop(f.drop.id, "seller_cancelled", f.seller);
    const owed = await sellerRecoveryOwedCents(db, f.seller);
    await Promise.all([db.transaction((tx) => moveFailedDropShortfall(tx, f.drop.id)),
      db.transaction((tx) => moveFailedDropShortfall(tx, f.drop.id))]);
    expect(await sellerRecoveryOwedCents(db, f.seller)).toBe(owed);
    expect(await db.select().from(sellerRecoveries).where(eq(sellerRecoveries.dropId, f.drop.id))).toHaveLength(1);
  });

  it("reduces debt when factory funds return after failure, rather than collecting twice", async () => {
    const f = await fundedDrop();
    await payBulk(f);
    await failDrop(f.drop.id, "seller_cancelled", f.seller);
    const before = await sellerRecoveryOwedCents(db, f.seller);
    const returned = 10_000;
    const { sql } = await import("drizzle-orm");
    await db.transaction(async (tx) => {
      await recordBulkReversalToHeld(tx, {
        providerEventId: `return-${f.bulk.id}`, sampleOrderId: f.bulk.id, dropId: f.drop.id,
        sellerId: f.seller, manufacturerId: f.manufacturer.id, amountCents: returned, transferId: "tr_return",
      });
      // The transfer webhook updates this projection before the ledger call.
      await tx.update(dropWallets).set({ releasedCents: sql`${dropWallets.releasedCents} - ${returned}` })
        .where(eq(dropWallets.id, f.wallet.id));
      await moveFailedDropShortfall(tx, f.drop.id);
    });
    expect(await sellerRecoveryOwedCents(db, f.seller)).toBe(before - returned);
    await sweepFailedDropShortfalls();
    expect(await sellerRecoveryOwedCents(db, f.seller)).toBe(before - returned);
    expect(await held(f.seller, { dropId: f.drop.id })).toBe(0);
  });

  it("rejects two simultaneous bulk payments whose combined value exceeds the cap", async () => {
    const f = await fundedDrop();
    const second = await seedBulkOrder(f.seller, f.manufacturer.id, f.bulk.priceCents);
    const responses = await Promise.all([f.bulk.id, second.id].map((id) =>
      call(app.base, "POST", `/api/sample-orders/${id}/pay-from-wallet`, f.seller, { walletId: f.wallet.id })));
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(fake.state.transfers).toHaveLength(1);
    const payments = await db.select().from(sampleOrders).where(and(eq(sampleOrders.walletId, f.wallet.id),
      eq(sampleOrders.walletPaymentState, "paid")));
    expect(payments).toHaveLength(1);
  });

  it("denies a manufacturer sharing the seller's bank before any transfer", async () => {
    const f = await fundedDrop();
    const original = fake.stripe.accounts.listExternalAccounts;
    fake.stripe.accounts.listExternalAccounts = async (...args: Parameters<typeof original>) => {
      const result = await original(...args);
      result.data[0].fingerprint = "shared_bank_fingerprint";
      return result;
    };
    try {
      const response = await call(app.base, "POST", `/api/sample-orders/${f.bulk.id}/pay-from-wallet`, f.seller, { walletId: f.wallet.id });
      expect(response).toMatchObject({ status: 403, body: { code: "MANUFACTURER_SAME_AS_SELLER" } });
      expect(fake.state.transfers).toHaveLength(0);
    } finally { fake.stripe.accounts.listExternalAccounts = original; }
  });

  it("does not let a partial reversal recycle the whole manufacturer allowance", async () => {
    const f = await fundedDrop();
    await payBulk(f);
    // The provider marks the entire card reversed even for a small partial
    // return. Do not remove its historical spend from the cumulative cap.
    await db.update(sampleOrders).set({ walletPaymentState: "reversed" }).where(eq(sampleOrders.id, f.bulk.id));
    const second = await seedBulkOrder(f.seller, f.manufacturer.id, Math.floor(f.wallet.balanceCents / 4));
    expect(await call(app.base, "POST", `/api/sample-orders/${second.id}/pay-from-wallet`, f.seller, { walletId: f.wallet.id }))
      .toMatchObject({ status: 409, body: { code: "BULK_EXCEEDS_PREORDER_CAP" } });
    expect(fake.state.transfers).toHaveLength(1);
  });

  it("refuses held funds when Stripe cannot verify bank independence", async () => {
    const f = await fundedDrop();
    const original = fake.stripe.accounts.listExternalAccounts;
    fake.stripe.accounts.listExternalAccounts = async () => { throw new Error("provider unavailable"); };
    try {
      expect(await call(app.base, "POST", `/api/sample-orders/${f.bulk.id}/pay-from-wallet`, f.seller, { walletId: f.wallet.id }))
        .toMatchObject({ status: 503, body: { code: "BANK_IDENTITY_UNAVAILABLE" } });
      expect(fake.state.transfers).toHaveLength(0);
    } finally { fake.stripe.accounts.listExternalAccounts = original; }
  });

  it("exposes the shortfall report only to admins", async () => {
    const seller = await seedSeller("shortfall-admin");
    expect((await call(app.base, "GET", "/api/admin/drop-shortfalls", seller)).status).toBe(403);
    await db.update(users).set({ role: "admin" }).where(eq(users.clerkId, seller));
    expect((await call(app.base, "GET", "/api/admin/drop-shortfalls", seller)).status).toBe(200);
  });
});

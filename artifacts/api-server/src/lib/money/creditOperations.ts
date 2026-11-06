import { and, eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { db, creditOperations, orderRefunds, orders } from "@workspace/db";
import type { DbExecutor } from "./ledger";

export async function activeCreditPayout(tx: DbExecutor, orderId: string): Promise<boolean> {
  const [active] = await tx.select({ kind: creditOperations.kind }).from(creditOperations)
    .where(and(eq(creditOperations.orderId, orderId), eq(creditOperations.state, "active"))).limit(1);
  return !!active && active.kind !== "refund";
}

/**
 * Persist the amount BEFORE calling a provider. An uncertain provider outcome
 * retains the claim: only the same idempotent operation may resume it, never a
 * different amount or a competing refund. No timeout silently releases money.
 */
export async function claimCreditOperation<T extends Record<string, unknown>>(
  orderId: string, key: string, kind: "refund" | "gift_payout" | "thread_cash_payout",
  snapshot: (tx: DbExecutor) => Promise<T | null>,
): Promise<(T & { providerKey: string }) | null> {
  return db.transaction(async tx => {
    await tx.execute(sql`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`);
    const [same] = await tx.select().from(creditOperations).where(eq(creditOperations.key, key)).limit(1);
    if (same && same.state !== "failed") return {
      ...same.snapshot, providerKey: typeof same.snapshot.providerKey === "string" ? same.snapshot.providerKey : key,
    } as T & { providerKey: string };
    const [other] = await tx.select({ key: creditOperations.key }).from(creditOperations)
      .where(and(eq(creditOperations.orderId, orderId), eq(creditOperations.state, "active"))).limit(1);
    if (other) return null;
    if (kind !== "refund") {
      const [pending] = await tx.select({ id: orderRefunds.id }).from(orderRefunds)
        .where(and(eq(orderRefunds.orderId, orderId), eq(orderRefunds.state, "processing"))).limit(1);
      const [order] = await tx.select({ status: orders.status, funds: orders.fundsState }).from(orders)
        .where(eq(orders.id, orderId)).limit(1);
      if (pending || !order || ["cancelled", "refunded", "refund_pending"].includes(order.status) || order.funds === "refunded") return null;
    }
    const value = await snapshot(tx);
    if (!value) return null;
    const claimed = { ...value, providerKey: same ? `${key}/retry/${randomUUID()}` : key };
    if (same) await tx.update(creditOperations).set({ snapshot: claimed, state: "active", updatedAt: new Date() }).where(eq(creditOperations.key, key));
    else await tx.insert(creditOperations).values({ key, orderId, kind, snapshot: claimed });
    return claimed;
  });
}

/** Only a definitive, non-idempotency 4xx proves no transfer was accepted. */
export async function failCreditPayoutIfDefinitive(key: string, error: unknown): Promise<void> {
  const e = error as { statusCode?: number; type?: string; code?: string };
  const status = e?.statusCode ?? 0;
  if (status < 400 || status >= 500 || [408, 409, 429].includes(status) ||
      e.type?.includes("Idempotency") || e.code?.startsWith("idempotency")) return;
  await db.update(creditOperations).set({ state: "failed", updatedAt: new Date() }).where(and(
    eq(creditOperations.key, key), eq(creditOperations.state, "active"), sql`${creditOperations.kind} <> 'refund'`,
  ));
}

export async function finishCreditOperation(tx: DbExecutor, key: string): Promise<void> {
  await tx.update(creditOperations).set({ state: "finished", updatedAt: new Date() }).where(eq(creditOperations.key, key));
}

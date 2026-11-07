import { formatMoney } from "../formatMoney";
/**
 * Failed production cannot leave debt stranded in a dead drop's held pool.
 * Move it to a tracked seller recovery, collected by the existing release and
 * cash-out gates. Lock order is drop -> seller recovery, as in held releases.
 */
import { and, eq, sql } from "drizzle-orm";
import { db, drops, dropWallets, dropWalletTransactions, sellerRecoveries, sellerRecoveryApplications, users } from "@workspace/db";
import { accountBalanceCents, postLedgerTransaction, type DbExecutor } from "./ledger";
import { outstandingCents, recoveryLockKey } from "./sellerRecovery";
import { publishNotification } from "../../routes/notifications-feed";
import { logger } from "../logger";

export function failedDropAlertThresholdCents(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.FAILED_DROP_SHORTFALL_ALERT_CENTS);
  return Number.isSafeInteger(raw) && raw >= 0 ? raw : 100_000;
}

export async function moveFailedDropShortfall(tx: DbExecutor, dropId: string): Promise<{
  sellerId: string; dropId: string; name: string; addedCents: number; owedCents: number;
  returnedCents?: number;
} | null> {
  const [drop] = await tx.select().from(drops).where(eq(drops.id, dropId)).for("update");
  if (!drop || drop.escrowState !== "failed") return null;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${recoveryLockKey(drop.ownerId)}))`);
  const balance = await accountBalanceCents(tx, {
    account: "seller_held", partyId: drop.ownerId, dropId,
  });
  const [existing] = await tx.select().from(sellerRecoveries)
    .where(eq(sellerRecoveries.dropId, dropId)).for("update");
  // A later factory reversal must reduce the debt, not let us recover the
  // same loss twice (once from the factory and once from future sales).
  if (balance > 0 && existing && outstandingCents(existing) > 0) {
    const returned = Math.min(balance, outstandingCents(existing));
    const recoveredCents = existing.recoveredCents + returned;
    const { posted } = await postLedgerTransaction(tx, {
      idempotencyKey: `failed-drop-return/${dropId}/${recoveredCents}`,
      kind: "failed_drop_funds_returned", sellerId: drop.ownerId, dropId,
      postings: [
        { account: "seller_held", partyId: drop.ownerId, orderId: null, amountCents: -returned },
        { account: "seller_recoverable", partyId: drop.ownerId, orderId: null, amountCents: returned },
      ],
    });
    if (!posted) return null;
    const owedCents = outstandingCents({ ...existing, recoveredCents });
    await tx.update(sellerRecoveries).set({
      recoveredCents, status: owedCents ? "open" : "recovered",
      recoveredAt: owedCents ? null : new Date(), updatedAt: new Date(),
    }).where(eq(sellerRecoveries.id, existing.id));
    await tx.insert(sellerRecoveryApplications).values({
      recoveryId: existing.id, source: "manufacturer_reversal", amountCents: returned,
    });
    await tx.update(dropWallets).set({
      releasedCents: sql`${dropWallets.releasedCents} + ${returned}`, updatedAt: new Date(),
    }).where(eq(dropWallets.dropId, dropId));
    return { sellerId: drop.ownerId, dropId, name: drop.name, addedCents: 0, returnedCents: returned, owedCents };
  }
  const deficit = Math.max(0, -balance);
  if (!deficit) return null;
  const amountCents = (existing?.amountCents ?? 0) + deficit;
  const result = await postLedgerTransaction(tx, {
    idempotencyKey: `failed-drop-recovery/${dropId}/${amountCents}`,
    kind: "failed_drop_recovery", sellerId: drop.ownerId, dropId,
    memo: "Failed preorder production and refund shortfall owed by the seller",
    postings: [
      { account: "seller_held", partyId: drop.ownerId, orderId: null, amountCents: deficit },
      { account: "seller_recoverable", partyId: drop.ownerId, orderId: null, amountCents: -deficit },
    ],
  });
  if (!result.posted) return null;
  // Reclassify debt, not cash: keep the wallet projection equal to its held
  // ledger. Failed wallets remain unspendable. Immutable activity explains
  // why the wallet debit became an account-wide obligation.
  const [wallet] = await tx.update(dropWallets).set({
    releasedCents: sql`${dropWallets.releasedCents} - ${deficit}`, updatedAt: new Date(),
  }).where(eq(dropWallets.dropId, dropId)).returning({ id: dropWallets.id });
  if (wallet) await tx.insert(dropWalletTransactions).values({
    walletId: wallet.id, type: "seller_debt", amountCents: -deficit,
    description: "Failed-drop shortfall moved to account-wide seller debt (not a cash deposit)",
  });
  const values = { amountCents, status: "open", recoveredAt: null, updatedAt: new Date() };
  const [recovery] = existing
    ? await tx.update(sellerRecoveries).set(values).where(eq(sellerRecoveries.id, existing.id)).returning()
    : await tx.insert(sellerRecoveries).values({
      ...values, sellerId: drop.ownerId, dropId, source: "failed_drop",
    }).returning();
  return { sellerId: drop.ownerId, dropId, name: drop.name, addedCents: deficit, owedCents: outstandingCents(recovery!) };
}

export async function announceFailedDropShortfall(result: Awaited<ReturnType<typeof moveFailedDropShortfall>>): Promise<void> {
  if (!result) return;
  if (result.returnedCents) {
    await publishNotification({
      userId: result.sellerId, category: "money", type: "failed_drop_recovery_reduced",
      title: "Failed drop debt reduced",
      body: `Returned funds reduced your debt for ${result.name} by ${formatMoney(result.returnedCents)}.`,
      targetId: result.dropId, targetType: "drop",
    }).catch((err) => logger.error({ err, dropId: result.dropId }, "Failed-drop recovery notice failed"));
    return;
  }
  const amount = formatMoney(result.addedCents);
  await publishNotification({
    userId: result.sellerId, category: "money", type: "failed_drop_recovery_opened",
    title: "Failed drop refund shortfall",
    body: `${result.name} left a ${amount} refund shortfall. This is now seller debt and will be deducted from future payouts. Cash-outs remain paused while debt is outstanding.`,
    targetId: result.dropId, targetType: "drop",
  }).catch((err) => logger.error({ err, dropId: result.dropId }, "Failed-drop seller debt notification failed"));
  if (result.owedCents > failedDropAlertThresholdCents()) {
    logger.error({ alert: "failed_drop_shortfall", ...result, thresholdCents: failedDropAlertThresholdCents() },
      "ALERT: failed drop left Brandthread with an unrecovered seller shortfall");
    try {
      const admins = await db.select({ id: users.clerkId }).from(users)
        .where(and(eq(users.role, "admin"), sql`${users.deletedAt} IS NULL`, sql`${users.suspendedAt} IS NULL`));
      await Promise.all(admins.map((admin) => publishNotification({
        userId: admin.id, category: "money", type: "failed_drop_shortfall_alert",
        title: "Failed drop: unrecovered shortfall",
        body: `${result.name} has ${formatMoney(result.owedCents)} outstanding seller debt. Review the failed-drop shortfall report.`,
        targetId: result.dropId, targetType: "drop",
      }).catch((err) => logger.error({ err, dropId: result.dropId }, "Failed-drop admin alert delivery failed"))));
    } catch (err) {
      // A notification outage cannot turn a committed refund/debt conversion
      // into a reported payment failure.
      logger.error({ err, dropId: result.dropId }, "Failed-drop admin alert lookup failed");
    }
  }
}

/** Retry-safe backfill also catches refunds that settle after a drop failed. */
export async function sweepFailedDropShortfalls(limit = 100): Promise<void> {
  const result = await db.execute(sql`
    SELECT d.id FROM drops d JOIN ledger_postings p
      ON p.drop_id = d.id AND p.party_id = d.owner_id AND p.account = 'seller_held'
    LEFT JOIN seller_recoveries r ON r.drop_id = d.id AND r.status = 'open'
    WHERE d.escrow_state = 'failed'
    GROUP BY d.id, r.id HAVING sum(p.amount_cents) < 0
      OR (sum(p.amount_cents) > 0 AND r.id IS NOT NULL) ORDER BY d.id LIMIT ${limit}
  `);
  for (const row of result.rows as Array<{ id: string }>) {
    await announceFailedDropShortfall(await db.transaction((tx) => moveFailedDropShortfall(tx, row.id)));
  }
}

export async function failedDropShortfallReport(limit = 100, offset = 0) {
  return db.select({
    recoveryId: sellerRecoveries.id, dropId: sellerRecoveries.dropId, sellerId: sellerRecoveries.sellerId,
    dropName: drops.name, amountCents: sellerRecoveries.amountCents,
    recoveredCents: sellerRecoveries.recoveredCents, forgivenCents: sellerRecoveries.forgivenCents,
    outstandingCents: sql<number>`(${sellerRecoveries.amountCents} - ${sellerRecoveries.recoveredCents} - ${sellerRecoveries.forgivenCents})::int`,
    createdAt: sellerRecoveries.createdAt,
  }).from(sellerRecoveries).leftJoin(drops, eq(drops.id, sellerRecoveries.dropId))
    .where(and(eq(sellerRecoveries.source, "failed_drop"), eq(sellerRecoveries.status, "open"),
      sql`${sellerRecoveries.amountCents} > ${sellerRecoveries.recoveredCents} + ${sellerRecoveries.forgivenCents}`))
    .orderBy(sellerRecoveries.createdAt, sellerRecoveries.id).limit(limit).offset(offset);
}

import { sql } from "drizzle-orm";
import { db } from "@workspace/db";

export type PromotionTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Store grants, reusable credits and refunds must commit as one operation.
 * A shared DB lock also covers refunds arriving before purchase delivery.
 */
export function promotionTransaction<T>(work: (tx: PromotionTx) => Promise<T>): Promise<T> {
  return db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('iap-promotion-settlement'))`);
    return work(tx);
  });
}

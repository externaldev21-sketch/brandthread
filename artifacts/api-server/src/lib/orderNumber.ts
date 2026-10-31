/**
 * Short, human order numbers: `BT-4821`.
 *
 * Order numbers used to be a per-seller count (`BT-00001`), so every store
 * had its own BT-00001 and two sellers' orders could share a number. A
 * buyer reading their number to support, or a seller searching for it,
 * needs it to point at exactly one order. The unique database index, not
 * a platform-wide allocation lock or a check-then-insert, guarantees this.
 *
 * Four digits first (#BT-4821). When a few draws in a row are taken, the
 * number grows a digit, so the space never runs out. New numbers never
 * start with 0, so they can't be confused with an old zero-padded one.
 * The row id stays the real key; this is the label people read.
 */
import type { db } from "@workspace/db";

export const ORDER_NUMBER_PREFIX = "BT-";
const TRIES_PER_LENGTH = 4;
const MIN_DIGITS = 4;
const MAX_DIGITS = 9;

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
const ORDER_NUMBER_UNIQUE_INDEX = "orders_order_number_unique";

function* candidates(random: () => number) {
  for (let digits = MIN_DIGITS; digits <= MAX_DIGITS; digits += 1) {
    for (let attempt = 0; attempt < TRIES_PER_LENGTH; attempt += 1) {
      yield randomOrderNumber(digits, random);
    }
  }
}

/** A random `BT-` number with `digits` digits and no leading zero. */
export function randomOrderNumber(digits: number, random: () => number = Math.random): string {
  const min = 10 ** (digits - 1);
  const value = min + Math.floor(random() * (9 * min));
  return `${ORDER_NUMBER_PREFIX}${Math.min(value, 10 ** digits - 1)}`;
}

/**
 * Legacy candidate probe for tests/benchmarks, NOT a reservation. Every
 * application order insert must use withOrderNumber to handle races.
 */
export async function generateOrderNumber(
  isTaken: (candidate: string) => Promise<boolean>,
  random: () => number = Math.random,
): Promise<string> {
  for (const candidate of candidates(random)) {
    if (!(await isTaken(candidate))) return candidate;
  }
  throw new Error("Could not find a free order number");
}

/** Drizzle wraps pg errors in cause; never retry another unique constraint. */
function numberCollision(error: unknown): boolean {
  const seen = new Set<unknown>();
  while (error && typeof error === "object" && !seen.has(error)) {
    seen.add(error);
    const pg = error as { code?: string; constraint?: string; cause?: unknown };
    if (pg.code === "23505" && pg.constraint === ORDER_NUMBER_UNIQUE_INDEX) return true;
    error = pg.cause;
  }
  return false;
}

/**
 * Insert the order within a savepoint, retrying ONLY order-number collisions.
 * The callback must use sp and contain only the insert/transactional DB work;
 * no provider calls or externally visible effects. Stock reservation and all
 * subsequent order/payment work stay in the caller's existing transaction.
 *
 * PostgreSQL rolls a failed attempt back before the next candidate, preserving
 * the surrounding transaction. Four attempts per width, 4–9 digits, as before.
 */
export async function withOrderNumber<T>(
  tx: Transaction,
  insert: (sp: Transaction, orderNumber: string) => Promise<T>,
  random: () => number = Math.random,
): Promise<T> {
  let lastCollision: unknown;
  for (const candidate of candidates(random)) {
    try {
      return await tx.transaction((sp) => insert(sp, candidate));
    } catch (error) {
      if (!numberCollision(error)) throw error;
      lastCollision = error;
    }
  }
  throw new Error("Could not find a free order number", { cause: lastCollision });
}

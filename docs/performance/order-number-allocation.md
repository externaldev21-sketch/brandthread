# Order-number allocation

## Database safety

`orders.order_number` is globally unique through `orders_order_number_unique`.
Migration `652_order_number_uniqueness.sql` refuses existing duplicates rather
than renumbering historical orders, and replaces the old non-unique lookup
index. Before implementation, read-only checks found **0 orders and 0 duplicate
groups in both development and production**. The migration was applied to
development; production uses the normal publish/migration process.

`withOrderNumber` generates `BT-` plus 4–9 digits, with no leading zero. There
are four attempts at each width. The INSERT runs inside a PostgreSQL savepoint.
Only SQLSTATE `23505` naming `orders_order_number_unique` is retried, including
errors wrapped by Drizzle's `cause`. Other constraints and errors propagate.
Exhausting all 24 attempts also leaves the surrounding transaction usable.

Stock reservations and the rest of the payment/order transaction are **not**
repeated. Callbacks must use the supplied savepoint and do DB work only.
No application path takes an order-number advisory lock or does a pre-insert
availability query anymore.

## Caller audit

There were two active calls to `generateOrderNumberIn`; `nextOrderNumber` had
only unused imports. Both now use `withOrderNumber` around the order INSERT.

| Caller | Work remaining after former allocation | External service while held? |
| --- | --- | --- |
| `routes/orders.ts`, POST `/api/orders` | Non-drop stock reservation, order and item INSERTs, optional customer and drop counter updates, COMMIT | No |
| `routes/webhooks.ts`, `handleCheckoutPaid` | Day-one award; money/ledger, tax reporting rows; loyalty/Thread Cash redemption and discount use; affiliate attribution; items, editions, delivery deadlines and mystery-box picks; COMMIT | No |

The paid handler's Stripe charge lookup precedes the order transaction; refunds,
seller top-ups/transfers, analytics and notifications follow it. Database-only
helpers called within the transaction were also audited. Locks on specific
stock rows, seller awards and drop counters still protect their business data;
removing the global allocator does not remove those necessary locks.

## Reproducing the measurements

Run from the workspace root:

```sh
ORDER_NUMBER_BENCHMARK_MODE=before pnpm --filter @workspace/api-server exec vitest run src/lib/orderNumber.load.integration.test.ts
pnpm --filter @workspace/api-server exec vitest run src/lib/orderNumber.test.ts src/lib/orderNumber.load.integration.test.ts
```

Vitest provisions an isolated PostgreSQL test database. No production requests,
payments or orders are generated. The `before` switch is test-only and
reproduces the former allocation algorithm inside the actual caller
transactions; it cannot enable the old lock in the running API.

Caller samples measure acquisition-to-COMMIT for 10 manual and 10 paid orders.
Stripe and push are stubbed. The two bursts submit 200 transactions at once,
each creating an order and item and updating the **same drop's** totals, using
the normal 10-connection pool. One uses normal DB work; the other adds a
labelled **25ms simulated save-step delay**, not provider latency. Reported
latencies include waiting for a pool connection and transaction COMMIT.
These are workspace measurements, not a production throughput SLA.

Machine-readable output uses `ORDER_NUMBER_CALLER` and `ORDER_NUMBER_LOAD`;
captured runs are in `.local/validation/order-number-concurrency/`.

## Recorded results

One workspace run, 10 connections, 200 concurrently submitted orders per burst:

| Workload | Before total | After total | Before p50 / p95 | After p50 / p95 |
| --- | ---: | ---: | ---: | ---: |
| Normal order + item + drop-counter DB work | 1,737.83ms | 1,129.73ms | 974.07 / 1,669.14ms | 589.66 / 1,092.92ms |
| Same work + 25ms simulated save step | 7,149.52ms | 1,235.43ms | 3,559.82 / 6,719.17ms | 635.88 / 1,124.99ms |

All 200 orders succeeded with unique, correctly formatted numbers in each
burst. A separate test forced concurrent collisions across 50 orders belonging
to two sellers. These and the rollback/growth/exhaustion tests passed.

The former global-lock hold duration (acquired until transaction COMMIT):

| Actual caller, 10 samples each | Median | p95 |
| --- | ---: | ---: |
| Manual order, preorder/drop path | 8.74ms | 73.92ms |
| Paid-checkout webhook | 22.64ms | 85.02ms |

Afterward, neither caller acquired any order-number global lock. The manual
sample is a drop order; non-drop stock contention adds variable work to the
former tail and is not represented in these sample numbers.

Validation: API typecheck passed. The four-file run had 28 passing assertions
(12 allocator/load and 16 existing order-route checks). Ten commerce/inventory
checks failed before reaching order creation: their full-app fixtures have no
age answer and product creation returns `403 AGE_REQUIRED`. No age/auth guard
was weakened, and those fixture failures were left outside this change.

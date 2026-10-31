---
name: Raw SQL timestamp boundary
description: Real PostgreSQL raw-query timestamp types and the effect on money release gates.
---

Raw Drizzle `execute` results in this environment return PostgreSQL timestamps as strings, even if a manually supplied TypeScript row type says `Date`. ORM column-mapped selections return `Date` objects. Normalize raw timestamps at the boundary before date methods or comparisons against epoch milliseconds.

**Why:** A held-payout integration test found that an ISO string's `valueOf()` compared with a number becomes a `NaN` comparison, silently blocking a legitimately delivered order's release. A real-database type probe confirmed the runtime mismatch; static typechecks could not catch the incorrect row annotation.

**How to apply:** Any new raw SQL reading deadlines, leases or payment-release times must normalize values explicitly. Exercise time gates against real PostgreSQL rows rather than only mocked `Date` objects.

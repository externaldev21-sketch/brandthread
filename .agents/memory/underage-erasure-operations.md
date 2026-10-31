---
name: Underage erasure operations
description: Deadline monitoring must remain independent of deletion locks and preserve original pending age.
---

Monitor child erasure independently of the retry worker's leadership and
database lock. Preserve the original pending age across retries; missing
timestamps and unavailable measurements are urgent unknowns, not healthy zeroes.
Only aggregates and fixed synthetic errors belong in operational alerts.

**Why:** A database outage can prevent the retry worker from acquiring its
lock, while provider outages can leave deletion pending. A monitor gated by
that same lock, reset timestamps or raw diagnostic payloads would either hide
the deadline risk or expose child identity.

**How to apply:** Keep early warning and escalation before the 24-hour deadline.
Require an external missing-heartbeat rule because stopped processes cannot
page anyone. Manual retries must share the scheduled retry lock and must never
invoke the adult restore window or commerce postponement logic.

---
name: Sign-in alert boundary
description: One device-aware alert system, with either historical opt-out respected across both settings APIs.
---

Only device-aware sign-in detection should send security alerts; a new Clerk session on a known device kind is not grounds for a warning. One master Login alerts preference gates email, push and Activity delivery.

**Why:** The owner reported false alarms on same-phone re-login and duplicate emails from independently configured alert systems. Consolidation must not silently re-enable someone who disabled either historical switch.

**How to apply:** Preserve either stored opt-out until an explicit preference change; synchronize both API representations atomically. Changes to unrelated preferences must not overwrite the master flag. Describe the device and approximate location, and keep email help paths aligned with the real settings menus.

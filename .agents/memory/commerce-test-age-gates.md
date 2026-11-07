---
name: Age-gated test fixtures
description: Distinguishing missing test-account age preconditions from downstream commerce and push regressions.
---

Full-app commerce and push-delivery fixtures must represent accounts that have completed the mandatory age question. Do not bypass or weaken production age enforcement just to make downstream tests pass.

**Why:** Older fixtures can fail before exercising the intended behavior: product creation is blocked and device pushes are silently suppressed for accounts with no age answer. These are missing setup preconditions, not evidence that downstream order allocation or delivery is broken.

**How to apply:** Inspect the first failing HTTP response before changing downstream business logic. If the fixture fails an account precondition, supply a legitimate test-only age answer in setup, preserving dedicated missing-age and underage test cases. Clearly distinguish blocked setup from a tested feature failure in reports.

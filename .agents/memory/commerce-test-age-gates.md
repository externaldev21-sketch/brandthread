---
name: Commerce test age gates
description: Distinguishing missing test-account age preconditions from downstream commerce regressions.
---

Full-app commerce fixtures must represent accounts that have completed the mandatory age question. Do not bypass or weaken production age enforcement just to make checkout or inventory tests pass.

**Why:** Expanded order-allocation regression checks stopped at product creation because older test accounts had no age answer. Those failures never exercised the order-number allocator and therefore were not evidence of an allocation regression.

**How to apply:** Inspect the first failing HTTP response before changing downstream business logic. If the fixture fails an account precondition, supply a legitimate test-only age answer in setup, preserving dedicated missing-age and underage test cases. Clearly distinguish blocked setup from a tested feature failure in reports.

---
name: Native UI test harness
description: Distinguishing incomplete UI mocks from real loading and native-component failures after merges.
---

Keep mocked cache clients stable and implement the methods exercised by the current screen. Keep native animation mocks aligned with the shared components the screen actually renders. Audit all directly mocked dependencies before repeatedly running a newly merged screen test; the first missing export can hide many later setup failures.

**Why:** An incomplete client mock caused a caught product-load failure that first appeared as a missing size control. Incomplete animation mocks then produced false native-component errors as the same test began rendering the shared sheets. Later merged-screen tests exposed cascading cache, media and lifecycle mock omissions before any behavioral assertion ran.

**How to apply:** When a renderer test unexpectedly loses controls after a merge, inspect the caught load path and mock contracts before changing product behavior. Preserve behavioral assertions and use the canonical shared component rather than restoring an obsolete inline layout to satisfy a test.

Sheet mocks must model dismissal completion, not only visibility and row presses.

**Why:** Menu actions can intentionally wait until the sheet's hidden state has committed so navigation cannot leave an invisible modal trapping taps. A mock that never signals dismissal makes working actions appear broken.

**How to apply:** Keep dismissal callbacks available in mocked sheet hosts. Assert that a row first requests closing, then run the dismissal callback and assert the deferred action runs exactly once.

Cold-loading screen tests must isolate both screen-specific persistence and shared warm-start caches from preceding successful renders.

**Why:** Export-action tests that populated a shared list snapshot made later loading-state assertions render cached rows instead of skeletons, even with the screen-specific disk cache mocked.

**How to apply:** For API-state-only renderer suites, disable both snapshot layers or clear their account scope between cases; do not change screen loading behavior to satisfy contaminated tests.

API-hook mocks used by renderer tests must return a stable client object.

**Why:** Allocating a new client on every render retriggered a loading effect
indefinitely, exhausting the test worker's heap before its assertions could
finish. Increasing the heap only delayed the same failure.

**How to apply:** Create the client once in the mock factory and return it from
the hook. Reset its spies between cases without replacing the client identity.

---
name: API typecheck scope
description: Why API no-emit checking permits cross-platform test imports.
---

Keep the API no-emit typecheck able to validate tests that import pure mobile
helpers for server/client contract parity. Do not exclude those tests merely
to enforce a source-directory boundary.

**Why:** A source-only root directory rejected the intentional fee-calculator
parity test. The production build uses its own bundler, so permitting the
shared helper during no-emit checking does not change the runtime bundle.

**How to apply:** If restoring a narrower compiler root, preserve parity
coverage through a proper test configuration rather than weakening or skipping
the assertions.

---
name: Skia native install lifecycle
description: EAS iOS hook ordering and narrowly scoped native binary preparation.
---

Skia's native binary preparation must finish during package installation, not in
the EAS post-install hook. Keep dependency-script permissions narrowly scoped.

**Why:** EAS iOS runs `eas-build-post-install` after `pod install`; an installer
there cannot fix missing frameworks that cause podspec evaluation to fail.
The iOS Skia podspec requires both iOS and macOS library directories.

**How to apply:** When changing release dependency preparation, verify real
framework payloads before CocoaPods and test installer failures as hard install
failures. Preserve the pinned pnpm version and archive exclusions. Local binary
verification is not evidence that a cloud build or TestFlight submission passed.

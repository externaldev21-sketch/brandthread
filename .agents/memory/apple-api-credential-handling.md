---
name: Apple API credential validation
description: Distinguish PEM formatting failures, valid key material, and actual Apple authentication.
---

Validate the PKCS#8 DER payload before rejecting an Apple private key that has
complete PEM markers but fails the direct PEM parser. Flattened line breaks can
leave the underlying key valid; normalize the envelope without changing key data.

**Why:** Repeatedly requesting replacement secrets for a PEM formatting issue
creates unnecessary work and does not establish whether Apple accepts the key.

**How to apply:** Check for a P-256 EC key locally, then make a signed read-only
Apple API request. Report local preflight results separately from remote
authentication and signing readiness. Materialize private keys outside the
checkout with restricted permissions and delete them after use. Fill submission
credentials transiently at command runtime, not in committed configuration.

EAS API-key injection does not prove non-interactive signing bootstrap is supported.
**Why:** EAS can stop with “Credentials are not set up” before validating a distribution certificate, even with the ASC variables populated.
**How to apply:** Distinguish CLI setup-mode rejection from Apple authorization rejection; do not blame the API-key role or claim an Apple ID login is unavoidable without provider evidence.

Apple signing can be bootstrapped with the ASC API and an OpenSSL-generated CSR/P12 on Linux, then handed to EAS as local credentials.
**Why:** A working ASC key can create certificates/profiles even when EAS refuses to bootstrap them non-interactively. The certificate's private key is generated locally and cannot be downloaded from Apple later.
**How to apply:** Preserve generated signing material with restricted permissions in durable, ignored, non-public storage and reuse it on retries. Follow the current Expo skill's permitted publishing flow, not historical CLI build logs. Never create replacement certificates merely because a remote credential store is empty; never revoke credentials during build troubleshooting.

EAS source staging must have room for both its repository copy and compressed archive, and must not be a descendant of the source directory.
**Why:** The workspace's 5 GiB temporary filesystem can fill during source packaging before any cloud build exists; moving TMPDIR under the workspace instead triggers fs-extra's self-copy rejection.
**How to apply:** Treat packaging failures separately from signing. Use an external staging filesystem with enough capacity or prepare a smaller build-only source snapshot; preserve existing signing assets rather than regenerating them.

For constrained EAS uploads, skip the temporary Git clone with EAS_NO_VCS and explicitly set the monorepo source root. A root .easignore replaces every nested .gitignore, not just the root one.
**Why:** Otherwise generated mobile documentation, web exports and caches re-enter the upload; the repository clone plus archive can exhaust temporary storage even when app assets are small.
**How to apply:** Preserve workspace source and runtime media, explicitly exclude nested generated output and secrets, and retain native modules' source while excluding generated top-level native projects.

Pin the EAS package-manager major to the workspace rather than inheriting it from the moving latest image.
**Why:** New pnpm major versions can change build-script approval behavior and reject the workspace's existing install policy before the app's release hooks execute.
**How to apply:** Fix the toolchain mismatch without blanket approval of dependency lifecycle scripts or weakening supply-chain settings.

EAS accepting local signing credentials does not establish that the provisioning profile covers the app's entitlements.
**Why:** Structural credential validation can pass while Xcode later rejects missing Apple Pay, merchant identifier, or Associated Domains permissions.
**How to apply:** Compare the profile's signed entitlements with the generated app entitlements before claiming signing readiness. Preserve the distribution certificate; obtain approval before replacing a provisioning profile.

Apple Pay capability enablement and merchant creation through ASC do not establish the merchant-to-App-ID association.
**Why:** In October 2026, both operations returned success, but a regenerated profile contained an empty in-app-payments entitlement. The public bundleId merchantIds relationship returned PATH_ERROR, and Apple's documented capability API exposes no merchant linkage.
**How to apply:** Have the owner associate the merchant in the Developer portal's App ID Apple Pay configuration, then regenerate the profile with the existing certificate. Do not blame key roles without a permission-denied response or retry builds with an empty merchant entitlement.

A provisioning profile's Associated Domains permission can be the string `*`, not just an array.
**Why:** Apple's signed profile used that wildcard after the capabilities were enabled; an array-only validator incorrectly rejected it despite authorizing the app's requested domains.
**How to apply:** Decode the actual signed profile and compare its permission to the app's domains, accepting a wildcard string or appropriate array values. Require the exact merchant identifier separately; a populated Apple Pay capability alone is insufficient.

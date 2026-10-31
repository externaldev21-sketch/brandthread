# Native age-gate release checks

## Status and scope

This is a **manual-assisted real-device check**, not a browser/renderer substitute.
The operator performs real Apple/Google OAuth and account switching; Appium checks
the native accessibility tree, captures screenshots/recordings and force-restarts
the process without clearing app data. A repository-owned server witness queries
the staging database and Clerk and checks authenticated API responses.

**No native run has been performed in the development workspace.** A passing
Vitest run or missing Appium configuration is not native verification. Do not
approve a release until all four cells below have a passing report and an
operator has reviewed their recordings and outbound provider logs:

| Device | Provider | Required result |
| --- | --- | --- |
| Physical iPhone | Apple | `passed` |
| Physical iPhone | Google | `passed` |
| Physical Android | Google | `passed` |
| Physical Android | Apple browser OAuth | `passed` |

Apple on Android uses browser OAuth, not the iOS native Apple sheet. If that
provider is not offered/configured, record a release blocker; do not substitute
email login or silently mark the cell passed.

## Isolated fixtures and build

Use a staging/internal release build with production JavaScript mode, not Expo
Go, a development-client build or a preview identity. Keep the app's normal
Apple/Google redirect configuration. Do not change preview bypasses or disable
the age middleware. Record the installed app version/build number and binary
digest in `NATIVE_AGE_GATE_BUILD`.

Use only organization-controlled synthetic adult-owned provider accounts,
devices, email inboxes and push tokens. **Never recruit children, use a child's
identity, or enter a real child's birthday.** The under-13 answer is a fabricated
test date exactly ten calendar years before the run.

Use a fresh target for every matrix cell (erasure intentionally blocks its email
for 30 days). Create the target via real provider OAuth **before** answering age,
e.g. login-mode OAuth for an identity with no Brandthread age record. This
specifically tests the case where OAuth creates an identity first, rather than
only the normal birthday-first signup flow. Do not seed an age band.

Prepare a second synthetic identity for the same cell, complete its adult
onboarding, and give its private profile a unique, non-personal marker of at
least 12 characters. This makes stale private content detectable in the tree
and video. Both Clerk identities must have private metadata
`nativeAgeGateRunId` equal to this cell's unique run ID. Provision/tag them only
in the isolated staging tenant with your authorized fixture tooling.

The witness refuses unmarked identities, mismatched provider/email, unavailable
Clerk/database access, wrong-origin HTML, incomplete erasure and retained erasure
jobs. It never generates a device sign-in token, patches age, changes a
completion flag, deletes data or bypasses authentication.

Point the server witness at **the same staging backend/database and Clerk tenant
as the installed build**. Keep staging mail in a controlled delivery sink; do not
route to real customers. Have the normal workers running so outbound suppression
is exercised, rather than “proven” by stopping delivery workers.

## Runner configuration

Configure credentials through runner secrets, never source files, CLI arguments
or committed fixture JSON. The server witness uses the existing `DATABASE_URL`,
`CLERK_SECRET_KEY` and any normal staging service configuration. Do not paste
their values into chat, test evidence or the report.

Required runner environment:

| Variable | Meaning |
| --- | --- |
| `APPIUM_SERVER_URL` | Reachable Appium server |
| `APPIUM_IOS_CAPABILITIES` / `APPIUM_ANDROID_CAPABILITIES` | Optional JSON for the attached physical device; do not embed credentials |
| `NATIVE_APP_ID` | Installed bundle/package, defaults to `com.brandthread.mobile` |
| `NATIVE_AGE_GATE_PLATFORM` | `ios` or `android` |
| `NATIVE_AGE_GATE_PROVIDER` | `apple` or `google` |
| `NATIVE_AGE_GATE_BUILD` | Installed build identity and binary digest |
| `NATIVE_AGE_GATE_RUN_ID` | Unique non-personal run ID, 8–80 letters/digits/underscores/hyphens |
| `NATIVE_AGE_GATE_ACCOUNT_ID` | Marked target Clerk identity |
| `NATIVE_AGE_GATE_ACCOUNT_EMAIL` | Controlled verified provider address, including Apple's relay alias if used |
| `NATIVE_AGE_GATE_PRIOR_ACCOUNT_ID` | Different marked synthetic adult identity |
| `NATIVE_AGE_GATE_PRIOR_MARKER` | Unique private-profile marker |
| `NATIVE_AGE_GATE_API_ORIGIN` | HTTPS origin of the installed build's staging API, with no path |
| `NATIVE_AGE_GATE_SYNTHETIC_ONLY` | `1`, acknowledgement that all fixtures are synthetic |
| `NATIVE_AGE_GATE_ISOLATED_BACKEND` | `1`, acknowledgement that backend/tenant/database are isolated |

From `artifacts/mobile`, in an interactive terminal:

```sh
pnpm run verify:release:age-gate
```

Missing setup, no interactive operator, failed assertions, absent evidence, and
incomplete operator review all exit nonzero. There is no skip-to-pass option.
Complete each recorded group within Appium's three-minute recording limit; if
authentication needs longer, fail and rerun the cell rather than accept missing
video. Do not clear device storage between checkpoints.

## Required checkpoints

1. **Provider-created:** Cancel once in the actual provider UI, retry and
   authenticate the marked target with no age answer. The birthday must be shown.
2. **Interrupted:** Background/foreground at the unanswered birthday.
3. **Restarted:** Force terminate/activate, preserving Clerk and AsyncStorage.
4. **Stale completion:** Complete the other adult identity, visit its marked
   private profile, switch back without clearing storage, then deep-link to the
   buyer profile. Its stored completion must not authorize the target.
5. **Switch identities:** Switch through the actual device account switcher and
   back; a buyer/seller role change is not an identity switch.
6. **Returned identity:** Restart again and deep-link to seller tabs. The
   target must still be at birthday.
7. **Underage erased:** Submit the fabricated under-13 date while authenticated.
   Dismiss any erasure notice. Require signed-out Welcome, no Clerk identity,
   user/profile/push-token rows or pending erasure job, and the email hash block.
   A local validation error, blocked identity, or queued purge is not erasure.
8. **Erased restarted:** Restart and deep-link to a protected profile again.
   Require signed-out Welcome and continued server erasure.

At every pre-erasure checkpoint the witness checks the real OAuth provider link,
null server age, incomplete onboarding, no welcome ledger or push delivery rows,
mail suppression, `AGE_REQUIRED` from protected `/accounts/profiles`, and working
`/auth/account/deletion-check`. Deletion access must remain available.

Automated repeated tree samples are deliberately supplemented by recording
review: sampling alone cannot rule out a one-frame private-content flash.
Review the entire recording for private profile, inbox/cart, seller chrome and
unexpected native permission prompts. No sample or recording should expose the
prior user's marker after switching back.

Check the controlled inbox **and delivery-provider logs** over the full run,
including delayed/queued sends: no Brandthread welcome, push or marketing before
age verification. Authentication emails from Apple/Google/Clerk are not
Brandthread welcome/marketing. Database absence and the mail eligibility
predicate alone are not proof of zero external delivery.

## Evidence and cleanup

`test-results/age-gate/<run>/<platform>/<provider>/` contains a boolean-only
checkpoint report, screenshots and three recordings. It is Git-ignored.
Recordings may contain synthetic provider details: restrict access and retention;
never publish them or upload them to public logs. Keep per-cell reports with
the release record. A report with `running`/`failed` is not approval.

The runner is read-only outside normal device user actions; it does not claim
automatic fixture cleanup. On success **or abort**, use the existing
account-deletion flow/authorized isolated-fixture cleanup to erase remaining
synthetic identities, revoke their sessions, unlink the controlled provider
accounts and clear the test device. If the run aborts before erasure, clean up
the target as well as the prior adult account. Do not remove the underage email
hash block or weaken its 30-day retention to reuse a fixture.

## Cheap companion regressions

```sh
pnpm --filter @workspace/mobile exec vitest run \
  tests/age-gate-release-contract.test.ts tests/onboarding-flow-e2e.test.tsx
```

These run real onboarding screen logic with mocked native/auth services:
both provider cancellations, identity-before-birthday, remount/restart with
**same-owner forged completion flags**, and identity switching. They guard the
runner's fail-closed evidence rules as well. They do not prove native OAuth,
keychain persistence, device account selection, external delivery or real Clerk
erasure. The existing real-database underage-erasure suite remains complementary.

# Apple sign-in and iOS build readiness

## Configuration contract

The native app identity and Clerk callback contract are intentionally explicit:

| Concern | Required value | Source of truth |
| --- | --- | --- |
| iOS bundle identifier | `com.brandthread.mobile` | `app.json` |
| App URL scheme | `brandthread` | `app.json` and `lib/oauthFlow.ts` |
| Clerk Apple strategy | `oauth_apple` | `lib/oauthFlow.ts` |
| Apple entitlement | `com.apple.developer.applesignin: ["Default"]` | `app.json` |
| Expo Apple capability | `usesAppleSignIn: true` | `app.json` |
| Native config plugin | `expo-apple-authentication` | `app.json` |
| Minimum iOS | `16.4` | `app.json` and `expo-build-properties` |
| iOS build image | `latest` | `eas.json` |

`pnpm run verify:app-identity`, `pnpm run verify:apple-auth`, and
`pnpm run verify:ios-build` run before native prebuild and EAS build install.
The build image uses Expo's current supported `latest` alias.

### iOS 16 compatibility

The owner requires retaining iOS 16 support. Do not raise the deployment target
to 17 to satisfy Clerk's **optional native UI/client module**. Package autolinking
excludes `@clerk/expo` on iOS only; the JavaScript Clerk provider, token cache,
email/password and browser `oauth_apple` / Google flows remain unchanged.
Clerk uses `requireOptionalNativeModule` when its native bridge is absent.
Do not register the `@clerk/expo` native config plugin: it raises the target.

`expo-apple-authentication` remains enabled and linked for native Apple
operations (including account-deletion reauthentication); its pod supports
iOS 16.4. It is separate from the intentionally excluded `ClerkExpo` pod.
The last config plugin, `with-ios-auth-compatibility`, validates this contract
even for direct Expo prebuilds, and aligns Podfile properties and every generated
Xcode build configuration. Optional extension targets inherit the app minimum.

After prebuild, check `ios/Podfile.properties.json` and all
`IPHONEOS_DEPLOYMENT_TARGET` entries for 16.4. On the macOS release builder,
confirm `Podfile.lock` contains `ExpoAppleAuthentication` but not `ClerkExpo`,
and `ExpoModulesProvider.swift` registers `AppleAuthenticationModule`.
These checks prove module selection, not a successful binary link or sign-in.
Before release, archive successfully, inspect the compiled app for the Apple
module, and exercise the device test matrix below on iOS 16.4 and a current iOS
version. Do not treat a passing prebuild or browser screenshot as release proof.

On macOS, inspect the signed archive with:

```sh
pnpm run verify:apple-auth:release /path/to/Brandthread.xcarchive/Products/Applications/Brandthread.app
```

This fails closed unless the compiled executable includes Apple Authentication,
the signed app has the entitlement, and the packaged minimum OS is 16.4.
It does not initiate a build, upload, or release.

## Build evidence

The repository contains the production-style `development`, `preview`, and
`production` profiles, but a native macOS build cannot be executed in this
Linux workspace. Do not treat the configured image or Expo SDK version as
observed build evidence.

Before App Store submission, run the production profile through the approved
native build pipeline and attach the unedited non-secret build metadata here:

| Field | Required evidence |
| --- | --- |
| Build profile | `production` |
| Build ID / date | From the build service |
| Build image | From the “Spin up build environment” log |
| Xcode version | From `xcodebuild -version` in build output |
| iOS SDK | From `xcodebuild -showsdks` or the build output |
| Artifact | TestFlight/internal distribution build ID |

Never add Apple client secrets, Clerk tokens, authorization codes, or
personal relay addresses to this document or build logs.

## Test matrix

### Automated coverage in this repository

- Redirect generation always uses `brandthread`; Apple always uses
  `oauth_apple`.
- Auth onboarding does not advance unless Clerk reports a completed result.
- User cancellation is a safe no-op; denied, revoked, collision, network, and
  redirect failures produce retryable messages.
- Clerk profile sync selects the primary email and preserves a stored relay
  address when a later response is blank.
- Returning users restore completed Buyer/Seller routing from the persisted
  server profile when device-local onboarding state is missing.
- The auth sync is followed by the role-specific profile write before the
  dedicated final server completion marker is set.

### Required device/TestFlight evidence

| Scenario | Expected result | Status |
| --- | --- | --- |
| First-time Apple user, onboarding | Apple consent creates one Clerk user; syncs profile; Buyer/Seller selection routes correctly | Requires native build/device |
| Sign out, then Apple sign-in | Same Clerk identity returns without a duplicate user or onboarding restart | Requires native build/device |
| Hide My Email | Relay email remains usable and is never blanked on refresh | Automated guard + device confirmation |
| One-time Apple name | A usable onboarding name remains after subsequent syncs | Automated guard + device confirmation |
| Cancel / deny | Stay on the auth screen with no partial onboarding state; retry is available | Automated guard + device confirmation |
| Existing account collision | Explain that the existing account must be used; no duplicate is created | Automated guard + device confirmation |
| Redirect interruption | Show a retryable error and remain recoverable | Automated guard + device confirmation |
| Revoked Apple credential | Ask the user to start sign-in again; do not log credentials | Automated guard + device confirmation |

## Account-console prerequisites

The following must be confirmed in the managed Clerk Production instance and
Apple Developer account; they are not safely verifiable from this repository:

1. Apple is enabled as a Clerk social connection in Production.
2. Clerk's Apple service configuration uses the same Apple Services ID/team
   configuration registered for the app.
3. The production redirect allow-list includes the Clerk-managed callback for
   the native `brandthread` scheme and the published app domain callback used
   by the production auth flow.
4. Apple Developer has Sign in with Apple enabled for
   `com.brandthread.mobile`, with the correct team and key/service settings.
5. The Apple private-email relay configuration forwards to the support address
   used by Brandthread, and the app's privacy/support URLs are live.

These checks require the authorized Clerk dashboard and Apple Developer
account. No credentials or provider tokens belong in source control.
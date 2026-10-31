# Daily Thread Cash: attested installs and server-clock progress

Daily rewards now require Apple App Attest on iOS or Google Play Integrity on
Android. There is no deviceId/activeSeconds compatibility bypass. Other Thread
Cash rewards, the existing monthly budget, and reward/checkout kill switches
are unchanged. Old `/thread-cash/check-in` calls return 410 (or the unchanged
paused response while the admin reward kill switch is on).

## Protocol

1. Authenticated `POST /api/thread-cash/daily/attestation/challenge` takes
   `platform` and `action` (`register`, `heartbeat`, `claim`). Non-registration
   actions require a server-issued `installId` already bound to this person.
2. Server creates a random 256-bit nonce and an immutable payload containing
   audience, canonical person, UTC day, action and server-issued install ID.
   Challenges expire after two minutes; issuance is limited to ten per person
   per minute in the shared database.
3. Registration proves a hardware-backed Apple key or a Google-decoded Play
   token. Apple checks the production environment, trusted certificate chain,
   team/bundle ID and key. Google requires the exact request hash, package and
   pinned Play app-signing certificate, fresh timestamp, PLAY_RECOGNIZED,
   LICENSED and MEETS_DEVICE_INTEGRITY.
4. Every heartbeat/claim needs a fresh action-bound proof: Apple assertion and
   monotonic counter, or newly decoded Play token. Server locks prevent nonce
   or counter replay, including concurrent requests. Money-transaction failure
   does not revive a consumed proof. Registration alone may idempotently
   retrieve the SAME owned install after a lost response; it never earns time.
5. On each server UTC day, a person's first heartbeat binds the day to one
   attested install and credits zero seconds. Further accepted heartbeats must
   be at least 50 server-clock seconds apart. Each credits at most 60 seconds,
   based on actual elapsed time. Gaps over 90 seconds credit zero; there is no
   idle/offline catch-up. Spammed/parallel pings do not advance the counter.
6. Claiming requires at least 420 server-earned seconds and six heartbeats.
   One atomic claim marker per canonical person/UTC day covers linked profiles
   and timezone changes. Local timezone still controls streak presentation;
   it cannot multiply eligibility. The existing ledger, per-install account
   cap, monthly budget and kill-switch checks still apply.

Native client keys and server-issued install metadata are persisted once in
SecureStore and bound to the first reward account. Switching accounts does not
generate another install ID or reuse that account's Apple key: the other
account can use the app but cannot earn daily rewards on this installation.
This is stricter than a transferable per-day device identity; no account
transfer/rebinding flow is introduced. Startup does not load the custom module in web or
Expo Go. Those clients and unsupported/simulator devices cannot earn daily
rewards, but other app functionality remains available. Prior client-reported
progress is reset, not grandfathered. Account erasure removes the new private
install/challenge/progress records.

## Required provider setup — not performed by this change

### Apple

- Existing `APPLE_TEAM_ID` is used on the API server.
- Registered bundle ID must be `com.brandthread.mobile`, matching the app.
- Enable the App Attest capability for that App ID and signing profile.
- App configuration declares
  `com.apple.developer.devicecheck.appattest-environment=production`.
- Make a new signed native build. The server intentionally does NOT accept
  development-environment attestations or Expo Go's app identity.

### Google

Link the Play app to a Cloud project and enable Play Integrity. Configure:

- `THREAD_CASH_PLAY_PROJECT_NUMBER`: linked Cloud **project number**, not ID.
- `THREAD_CASH_PLAY_CERT_SHA256`: Play **app-signing** certificate SHA-256
  fingerprint (colon-separated hex or unpadded base64url); not an upload-key
  fingerprint.
- `THREAD_CASH_PLAY_SERVICE_ACCOUNT_JSON`: server-only service-account JSON
  authorized to call Play Integrity's decode API for this app.

The Google Play publishing connector is not used as a substitute for the
Play Integrity decoder's service-account credentials and scope. Never put this
credential in Expo public variables or the client. The server returns only the
public project number and bound challenge/hash to the app.

Install the signed release-like app through a licensed Google Play test track;
an arbitrary sideloaded build does not satisfy LICENSED/PLAY_RECOGNIZED.
Missing configuration or a provider outage denies daily eligibility rather
than falling back to client IDs. No credential, live token or provider response
is logged by this verifier.

## Limits and release verification

Attestation proves a genuine app/install, **not human attention or a permanent
physical-device identifier**. Keys/IDs do not survive every reinstall/restore.
Neither provider's standard proof eliminates genuine-device farms, reinstalls
or a compromised app being used as a signing relay. A stricter physical-device
policy would additionally need provider risk/recall mechanisms and account
abuse controls; there is no invented device fingerprint here.

Automated tests cover real Express/database/ledger behavior with explicit
provider mocks, malformed Apple proof rejection using the real verifier, Play
verdict policy and native SDK request construction. They do not establish a
real provider/device round trip. Before enabling/releasing daily rewards,
confirm successful registration, seven-minute progress and one claim on signed
iOS and Play-distributed Android builds, plus background gaps, account switches,
proof replay, and a simulated provider outage. No production rewards switch or
monthly budget is changed by this work.

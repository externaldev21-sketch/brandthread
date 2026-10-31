---
name: Daily reward attestation
description: Owner-approved trust boundary and release prerequisites for daily Thread Cash.
---

Daily Thread Cash must require native provider attestation; do not add a
device-ID-only, web, Expo Go or provider-outage earning fallback.

**Why:** The owner explicitly chose App Attest / Play Integrity after being told
that a server-issued ID alone still lets scripts register fresh fake accounts.
Neither attestation nor timed pings proves human attention or a permanent
physical device; genuine-device farms and reinstalls remain separate risks.

**How to apply:** Keep other wallet functions available when attestation cannot
run. Preserve the reward budget and kill switch. Do not call mocked-provider
tests a real signed-device round trip; provider setup and release-device
evidence are required before claiming native reward readiness.

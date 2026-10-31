# Under-13 age gate and erasure

The server stores an age band, not a date of birth. An authenticated account
cannot use app APIs until it has answered the age question. Identity bootstrap,
the age answer, legal acceptance and account deletion remain available.
Onboarding restores the birthday screen when the server has no eligible band;
local onboarding-complete flags cannot bypass it. Preview identities remain
development-only and do not authorize real accounts.

An under-13 answer blocks the login immediately, revokes its sessions, and
attempts erasure immediately using `purgeAccount`, then Clerk user deletion.
All linked buyer/seller profiles are included. Unlike voluntary deletion there
is no 30-day restore period, no commerce-blocker postponement and no retained
user identity row after success.

The hourly `underagePurge` job retries provider/database failures and also
collects previously blocked accounts. A temporary auth-subject-only retry
queue is removed after successful erasure; it is not the re-signup denylist.
Production must run the singleton jobs continuously. Persistent provider
outages require operator attention: a retry schedule alone cannot guarantee
Apple/Clerk or a database will recover within 24 hours.

The denylist stores only a SHA-256 digest of the trimmed, lower-case email and
the block date. Repeated attempts do not extend a live block. Blocks cease to
apply after 30 days and the hourly job removes expired entries. Auth sync checks
Clerk email aliases before provisioning a new local profile, regardless of the
new birthday. Once a blocked address is detected the new Clerk identity is
erased too. This does not prevent evasion using an entirely different email.

Welcome email is triggered only after the server accepts an eligible age band.
Known unverified or underage accounts are suppressed at transactional email,
marketing and push delivery boundaries; unavailable eligibility checks fail
closed. Authentication verification/recovery messages are separate from welcome,
push and marketing. Clerk's own authentication email is necessary to create or
recover an identity; review any separately configured Clerk marketing automation.

## Legal review required

Have counsel review the age-first collection flow, deletion coverage, treatment
of legally retained anonymized commerce records, and whether retaining an email
digest for 30 days is permissible under COPPA. An unsalted email digest is
pseudonymous, not guaranteed anonymous: email addresses can be guessed.
This implementation is not a certification of COPPA compliance.

Deploy migration `649_underage_email_blocks.sql` before the API release.

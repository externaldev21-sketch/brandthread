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

## Deadline monitoring and alert routing

`underageErasureMonitor` runs immediately at API/worker startup and every
15 minutes. It is read-only and does **not** depend on singleton leadership
or the retry job's database lock. Database checks time out after 10 seconds.
It measures the whole backlog, not just the hourly retry batch of 100:
subjects in the queue and flagged local accounts are deduplicated, with the
earliest pending timestamp used. Retries never advance an existing block date.
The age is time pending, **not** the child's age.

Structured events contain only `job`, `status`, `pendingCount`,
`unknownAgeCount` and `oldestAgeSeconds` (plus a fixed error code and synthetic
error on alerts). No child name, email, email hash, birthday, auth subject,
queue rows or raw provider/database errors are emitted by this monitor.

| Status | Condition | Operator action |
| --- | --- | --- |
| `ok` | Empty queue or oldest pending less than 12 hours | Heartbeat; nonempty does not mean erasure completed |
| `warning` | Oldest pending at least 12 hours | Notify the privacy/on-call operator now; investigate before urgent escalation |
| `critical` | Oldest pending at least 18 hours | Page on-call; less than six hours remain before the deadline |
| `overdue` | Oldest pending at least 24 hours | Page and start the privacy incident process immediately |
| `unknown_age` | A legacy pending flag has no timestamp | Page; do not assume it is newly queued or reset its clock |
| `unavailable` | Query failure or timeout | Page; backlog counts/age are null, **not zero** |

`overdue` takes precedence over `unknown_age`; otherwise an unknown age is
urgent regardless of the measured age of other pending work. Alerts repeat
every check while unhealthy, including after restarts. Recovery is an `ok`
heartbeat; require `pendingCount=0` before declaring all erasures complete.

**Required production setup:** route error events for
`job=underageErasureMonitor` / `UNDERAGE_ERASURE_*` to the privacy/on-call
rotation. The existing Sentry integration forwards these synthetic errors
when `SENTRY_DSN` is configured; use `errorCode` tags for grouping and routing.
Otherwise use structured-log alert rules on the same fields. Warning is
emitted at error level deliberately so the existing error-reporting bridge
delivers it, but its `status` still distinguishes the notification urgency.
Do not enable collection of original exceptions or identity fields.

Also configure an **external dead-man alert** if no monitor event arrives
for 30 minutes from any production API/worker. This covers a stopped worker,
all processes failing at boot, disabled jobs, an unreachable log sink or a
stalled process. In-process code cannot alert when it is not running.
Keep `BACKGROUND_JOBS_ENABLED` enabled and do not put `underagePurge` or
`underageErasureMonitor` in `DISABLED_JOBS`. An always-on worker must still run
the hourly retry; API monitoring alone is not evidence retries are running.
Alert routing and the dead-man rule must be exercised with synthetic events
in staging before relying on production delivery. This code does not create
external notification subscriptions or guarantee their delivery.

## Safe operator status and retry

Use an authorized server shell in the **intended environment** with its
existing secret configuration. Do not paste credentials into commands or
copy production subjects into tickets. From the repository root:

```sh
# Read-only aggregate health; no record-level output.
pnpm --filter @workspace/api-server exec tsx scripts/underageErasure.ts status

# Retry the existing durable batch now; never asks for a child identifier.
pnpm --filter @workspace/api-server exec tsx scripts/underageErasure.ts retry
```

1. Acknowledge the incident and record only aggregate counts, pending age,
   status and timestamps. Check worker liveness, job-disable switches,
   database connectivity and Clerk's service status. Never dump the queue,
   print SQL parameters, forward provider responses or request a child's
   name, email, birthday or auth subject for diagnosis.
2. Restore database/provider connectivity or permissions through the approved
   access process. Do not clear retry rows, reset queue/block dates, unblock
   login, add a restore window or defer child deletion for orders/balances.
3. Run `retry`. It uses the **same `job:underagePurge` distributed lock** as the
   scheduled job, skips if that job is running, and processes at most 100
   distinct pending subjects. It does not call the adult purge or its commerce
   blockers. A failed or skipped retry exits nonzero; `failed` counts remain
   pending. Clerk 404 means already deleted and is safe to retry. Never loop
   aggressively during an outage.
4. Run `status` again. Status exits nonzero for warning/urgent/unavailable
   states. A successful retry command with a recent nonempty backlog is not
   proof every identity was erased. Repeat bounded batches after recovery if
   needed; finish only when status is `ok` **and** `pendingCount=0`, then
   confirm the next scheduled monitor heartbeat and hourly retry are present.
5. Escalate provider outages at 18 hours rather than waiting until 24 hours.
   If already overdue, continue immediate retry/recovery and follow the
   privacy incident process; do not claim an alert or a blocked login equals
   completed external deletion.

The CLI invokes real erasure, not a dry run. It accepts only `status` or `retry`,
rejects extra arguments, and emits aggregate results. It needs the repository
source and installed dependencies; do not substitute ad hoc SQL deletion when
running in a bundled-only environment.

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

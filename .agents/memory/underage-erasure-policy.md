---
name: Underage erasure policy
description: Owner-approved privacy boundary for an under-13 age answer and repeat signup.
---

Under-13 accounts must be erased, not kept indefinitely as blocked accounts.
This includes the whole login and its linked profiles. There is no voluntary
deletion grace/restore period. Only a one-way email hash and block date may
remain for repeat-signup prevention, for 30 days.

**Why:** The owner explicitly requires deletion of signup identity and Clerk
data after learning someone is under 13, rather than indefinite blocking.
They also require counsel to review whether email-hash retention is acceptable.

**How to apply:** Require age before app access and before welcome email,
push or marketing. Failed erasures need durable retries and operational
attention; never equate a blocked account with a completed deletion or promise
a provider outage cannot delay it. Do not apply the adult deletion restore
window to this privacy case.

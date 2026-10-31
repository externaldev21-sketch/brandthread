---
name: Password reset resend contract
description: Why resending must not invalidate earlier reset emails and how to preserve the guessing limit.
---

An email's unexpired, unused reset codes remain valid for the 15-minute issue window even after a resend. A successful reset retires all outstanding codes for that email. Resending must not increase the number of wrong guesses allowed against an already-issued code.

**Why:** The owner reported that reset emails can arrive after a user asks for another. Accepting only the newest email makes correctly entered earlier codes appear broken. Accepting multiple codes must not weaken brute-force protection.

**How to apply:** Keep this contract when changing reset issuance or confirmation. Wrong guesses need to spend the outstanding codes' attempt budgets; resends cannot reset those budgets. Coordinate concurrent completions and issuance by email, not through a platform-wide lock. Preserve the app's 30-second resend wait and explanation that earlier codes still work.

A correct code paired with a Clerk-rejected password is not a wrong guess. Password-policy failures must leave the code and its remaining guessing allowance intact and return a user-correctable response, not an outage response.

**Why:** Rejected breached passwords previously looked like server outages and exhausted valid reset codes while people retried the same password.

Successful password resets must sign out other sessions as part of the provider password update.

**Why:** The owner requires resets to remove any other account access, including a potential intruder's existing session.

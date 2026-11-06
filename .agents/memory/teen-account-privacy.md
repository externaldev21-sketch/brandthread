---
name: Teen account privacy
description: Default and discovery safety policy for accounts aged 13–17
---

Accounts aged 13–17 begin private, including legacy teen accounts when the
default is first applied. They must be hidden from people search, suggestions,
and contact matching for people they do not follow. Adults they do not follow
cannot start a direct message with them.

**Why:** The owner explicitly chose safer defaults for teens. Applying defaults
on every read would overwrite a later privacy choice; allowing the recipient
to be followed by an adult is not consent for the teen to be discoverable.

**How to apply:** Apply defaults idempotently once, and check the teen's
outbound follow relationship to the viewer/sender at the server boundary.

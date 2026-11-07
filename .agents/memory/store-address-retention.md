---
name: Store address retention
description: Ownership and redirects when a seller changes their store address.
---
Keep each previous store address reserved to that store for 30 days and redirect
it to the store's current address during that window. Confirm the change before
saving; older addresses in a sequence must resolve to the latest address.

**Why:** The owner requires protection against another store taking over shared
links and printed QR codes immediately after a rename.

**How to apply:** Treat every store-address writer and every public host/path
lookup consistently. After the 30-day window, the old name may be claimed again.

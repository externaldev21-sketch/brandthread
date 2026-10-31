---
name: Live auction payment policy
description: Owner's launch condition and buyer obligations for live auctions.
---

Keep live auctions disabled until saved-card bidding, automatic winner charging,
checkout fallback, runner-up offers, and the 30-day unpaid-win block are verified.
Do not enable the feature as part of implementation or testing in shared/live data.

**Why:** The owner explicitly required fixing non-paying winners before auctions
are turned on; simply returning the piece to general sale lets repeat non-payers
disrupt sellers.

**How to apply:** Automatic winner payments must use checkout shipping and tax.
Runner-up offers use that person's own highest bid and a fresh payment window.
An uncertain payment is not proof of nonpayment: reconcile or cancel it before
moving the piece to another bidder or penalizing the buyer. A deadline alone is
not proof of default. Use isolated fixtures for lifecycle tests.

**Why:** Asynchronous settlement can outlast the payment window. Checkout being
complete means the customer finished that interface, not that money settled.
Pending buyers must not receive a 30-day penalty for provider processing delays.

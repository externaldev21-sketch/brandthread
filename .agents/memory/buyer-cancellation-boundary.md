---
name: Buyer cancellation boundary
description: Concurrency and inventory rules for the buyer grace-period cancellation flow.
---

The default seller choice "Until shipped" has no elapsed-time cap, including
preorders. Seller-selected finite windows still apply. An explicit null server
deadline means no timed deadline, not a hidden 21-day limit. Cancellation,
label purchase, and seller fulfillment must serialize on the order, and
cancellation is terminal.

**Why:** The owner asked to match the visible seller setting rather than silently
cut off long-running preorders. An unlocked eligibility check also allows a
seller to begin fulfillment while the buyer is being refunded.

**How to apply:** Lock before eligibility checks, use a stable refund idempotency key, restore each reserved variant quantity once, reverse rewards once, and prevent later seller status writes from replacing cancellation.
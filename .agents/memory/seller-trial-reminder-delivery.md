---
name: Seller trial reminder delivery
description: Timing, copy, retry, preference, and deduplication rules for seller trial reminders
---

**Rule:** Trial copy and reminder timing must follow the server-authoritative plan configuration, not restore legacy five-day UI copy. Use exact end-date and truthful feature-loss copy; never infer usage. Respect the subscription-trial opt-out, but daily digest must not suppress the push.

**Why:** Approved catalogue changes can leave old client trial copy behind. Worker crashes, partial multi-device push failures, and late-day retries can also lose reminders or send duplicates. The owner treats an upcoming charge as urgent rather than routine digest content; an in-app row alone does not establish delivery. Generic urgency claims damage trust when their timing is inaccurate.

**How to apply:** Separate eligibility-based event creation from delivery draining. Lease claims, retry bounded failures while the trial remains valid, preserve successful per-token deliveries, and keep banner dismissal server-scoped to that trial.

**Rule:** Reminder dates use the seller's resolved timezone. Stripe renewal wording uses the actual recurring Price, not the web catalogue. Never treat RevenueCat's revenue-to-date or indicative product price as a customer's next renewal amount.

**Why:** UTC can shift the displayed cancellation day, annual subscriptions are not monthly, and native-store prices can differ from web prices. The existing RevenueCat v2 subscription response does not provide an exact customer-specific renewal quote.

**How to apply:** Name Apple ID or Google account for native billing and refer to that store's subscription-management price when an exact verified renewal amount is unavailable. Preserve the known native product period and retry a failed Stripe lookup rather than send a guessed amount. Determine eligibility from trial state, regardless of account type. Trial reminders specifically fall back to US Pacific when no valid seller timezone is saved; this must not change other jobs' defaults.
# Push and marketing-email consent audit

Reviewed server jobs, direct `sendPushToUser` calls, `publishNotification` callers,
and helper publishers/builders. Both live publishing and batched delivery reach
the preference-aware push chokepoint. The older raw-token
`lib/sendPush.ts::sendPushNotifications` has no callers in the server.

“Promotional” means a push requires `promo_push_opt_in = true`, in addition to
master/category/type/mute/quiet-hour controls. A specific, recorded “notify me”
request can authorize that particular item/event; following a seller, saving an
item or adding something to a bag does not itself enable promotional pushes.
In-app Activity entries are not gated by promotional push consent.

## Promotional push types

| Type | Source / purpose | Audit result |
| --- | --- | --- |
| `drop_live` | Drop broadcasts to followers / explicit drop subscribers | Already gated |
| `seller_broadcast` | Seller Marketing → Push | Already gated |
| `new_product` | Follower new-product announcements | Already gated |
| `price_drop` | Saved-item price alerts | Already gated |
| `back_in_stock` | Saved-item restock alerts | Already gated |
| `size_back` | Size-specific restock outreach | Already gated |
| `abandoned_cart` | Cart recovery | Already gated |
| `order_anniversary` | Anniversary re-engagement | Already gated |
| `digest` | Weekly buyer discovery digest | Already gated |
| `promotion`, `marketing`, `offer` | Reserved generic promotional classifications | Already gated |
| `seller_winback` | Ended-plan sales outreach | Added; sender explicitly sets promotional kind |
| `seller_weekly_summary` | Weekly seller engagement, including “share your store” advice | Added; uses seller-tips category |
| `seller_nudge_onboarding_abandoned` | Resume store setup (currently email-only) | Added defensively |
| `seller_nudge_no_product` | Add first product | Added; uses seller-tips category |
| `seller_nudge_no_payouts` | Finish payout setup | Added; uses seller-tips category |
| `seller_nudge_not_published` | Publish store | Added; uses seller-tips category |
| `announcement` | General, arbitrary admin broadcasts | Added conservatively; dedicated security/moderation types remain transactional |
| `drop_early_access` | Follower early-access announcements | Added |
| `live_started` | Follower LIVE announcements; scheduled-LIVE subscribers also receive this type | Added; the scheduled subscriber path passes its recorded explicit request |
| `product_launched` | Follower launches and item-specific launch subscribers | Added; only recorded item subscribers receive the explicit-request exception |
| `bag_restock` | Items in a bag became available | Added |
| `waitlist_restock` | Explicit item waitlist | Added; waitlist membership authorizes this exact alert |

The four named nudge types are registered individually. The `seller_nudge_`
prefix also classifies future tip kinds as promotional.

## Transactional push types

These report account/service events, direct interactions, existing financial
activity, or outcomes of an action the recipient requested. They still honour
the relevant delivery controls. Prefix notation below covers the dynamic
types produced by those helper publishers, not arbitrary marketing payloads.

| Family | Types | Why transactional |
| --- | --- | --- |
| Checkout and order events | `new_order_received`, `order_confirmed`, `order_shipped`, `order_cancelled`, `order_cancelled_by_buyer`, `order_cancelled_sold_out`, `shopify_order_cancelled`, `order_problem_reported`, `refund_update`, `label_adjustment` | Existing purchase or seller obligation |
| Delivery and automatic refunds | `order_preparing`, `order_out_for_delivery`, `order_delivered`, `order_exception`, `order_returned_to_sender`, `order_delivery_extended`, `order_delivered_after_refund`, `order_auto_refunded`, `order_auto_refunded_seller`, `order_refund_warning`, `order_refund_paused` | Existing delivery, deadline or refund |
| Returns | `return_request_received`, `return_requested`, `return_approved`, `return_denied`, `return_refunded` | Return workflow |
| Money and disputes | `payout_sent`, `payout_failed`, `payout_setup_restricted`, `payout_transfer_sent`, `order_delivered_seller`, `dispute_opened`, `dispute_closed`, `chargeback_recovery_opened`, `chargeback_recovered`, `seller_debt_recovered`, `failed_drop_recovery_opened`, `failed_drop_recovery_reduced`, `failed_drop_shortfall_alert`, `thread_cash_expiring`, `thread_cash_received` | Real funds, liabilities, earned credit or payout readiness |
| Billing and account entitlement | `subscription_trial_day_4`, `subscription_trial_will_end`, `subscription_trial_card_reused`, `subscription_payment_failed`, `subscription_plan_paused`, `subscription_plan_resumed`, `plan_products_hidden`, `plan_products_restored`, `checkout_blocked_no_payouts` | Current trial, billing failure or service restriction—not ended-plan win-back |
| Security | `new_login` | New-device security event |
| Direct messages and calls | `community_message`, `new_friend_message`, `new_order_message`, `message_reaction`, `dm_call_incoming`, `dm_call_missed`, `missed_call`, `manufacturer_call_*`, `manufacturer_message` | Direct communication or call event |
| Social interactions | `post_like`, `post_save`, `post_share`, `post_tag`, `post_comment`, `comment_reply`, `mention`, `comment_pinned`, `comment_like`, `post_mention`, `repost`, `repost_request`, `repost_request_approved`, `stitch`, `story_like`, `story_mention`, `story_reply`, `story_reshare`, `follow_request`, `follow_request_accepted`, `new_follower` | Activity directed at the recipient or their content |
| Referrals | `referral_joined`, `referral_reward` | Actual attribution/reward, not a referral invitation blast |
| Product questions and reviews | `product_question`, `product_answer`, `new_review` | Questions, answers or review on existing content |
| Seller inventory | `low_stock` | Seller's own stock needs attention |
| Scheduled content | `scheduled_post_live` | Owner's scheduled post was published; not a follower broadcast |
| Requested LIVE / collaboration | `live_reminder`, `live_cohost_invite` | Specific scheduled reminder or co-host invitation |
| Auction, draw and giveaway results | `auction_paid`, `auction_payment_due`, `draw_won`, `draw_lost`, `giveaway_won` | Outcome/payment of an explicit participation |
| Manufacturing | `manufacturer_quote_request`, `manufacturer_sample_request`, `manufacturer_order_status`, `manufacturer_payment_received`, `manufacturer_payment_reversed`, `manufacturer_cancel_requested`, `manufacturer_cancel_declined`, `manufacturer_payouts_ready`, `manufacturer_payouts_restricted`, `manufacturer_verified`, and the `manufacturer_*` relationship/quote/order events built by the manufacturer routes | Existing quote, relationship, production order, payment, message or verification |
| Freelancer work | `freelancer_job_*` delivery, approval, revision and dispute events from `notifyJob` | Existing job lifecycle |
| Moderation | `moderation_alert`, `moderation_warning`, dynamic `moderation_${alert.kind}` | User safety / staff review event |

Generic forwarding points (`notificationBatchFlush`, notification-feed delivery,
delivery helpers, seller-money helpers, manufacturer helpers) preserve their
originating type; they are not extra notification types.

## Email audit

| Email path | Classification | Unsubscribe / suppression |
| --- | --- | --- |
| `sellerWinback` | Commercial: buy another plan | Added the signed seller-tips “Stop these emails” URL; honours `email:seller_tips = false` as well as the existing subscription-email opt-out |
| `sellerActivationNudges` | Commercial setup/activation tips | Existing signed seller-tips link and opt-out; now skips delivery if a signed link cannot be generated |
| `sellerWeeklySummary` | Engagement/retention, including zero-sales growth suggestions | Existing signed seller-tips link and opt-out; now skips delivery if a signed link cannot be generated |
| `emailMarketing/sender` + renderer + marketing mailer | Seller commercial campaigns | Existing signed Unsubscribe link in HTML and text, List-Unsubscribe and List-Unsubscribe-Post headers, subscriber/suppression controls |
| `mailer` auth/reset/verification/deletion/export emails | Transactional | Required account action; not marketing |
| Seller order/review/payment/checkout-blocked mirrors, manufacturer/order/payment emails, gift-card purchase, billing/dunning, security, moderation and staff reports | Transactional | Existing event/channel preferences where applicable; not a promotional campaign |

The public signed seller-email unsubscribe endpoint needs no sign-in, only
disables `email:seller_tips`, and therefore stops win-back, activation and weekly
seller emails together. It does not disable receipts, security or billing notices.
All three seller commercial jobs fail closed when no signed URL is available;
they do not substitute a settings-only instruction and send anyway.

## Activity and Android sound isolation

- Activation and weekly tips use Activity category and push category `seller_tips`,
  controlled by the existing `seller_tips` preference, not `new_orders`.
- Publisher normalization fixes older queued payloads too. Migration
  `653_seller_tips_category.sql` reclassifies existing order-category tip entries.
- The final Expo message builder forces tips onto Android's existing `default`
  channel with default sound (or silence if explicitly silent). It strips the
  new-order action category. Neither `orders` nor `orders_silent` nor
  `order_received.wav` can survive on these payloads.
- Previously these jobs set neither a channel nor a custom sound: their own
  payloads did **not** select the Android cha-ching channel. The actual bug was
  Activity/preference misclassification. The final-message guard also prevents
  an older or future misconfigured tip payload from selecting that chime.

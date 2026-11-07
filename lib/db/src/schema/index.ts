export * from './productImports';
export * from './productFeeds';
export * from './officialSeed';
export * from './launchWaitlist';
export * from './underagePrivacy';
import { pgTable, uuid, text, integer, timestamp, date, json, jsonb, boolean, primaryKey, index, bigserial, numeric, real, unique, uniqueIndex, foreignKey } from 'drizzle-orm/pg-core';
export * from './manufacturers';
export * from './sizeCharts';
export * from './freelancers';
export * from './metafields';
export * from './subscriptionEntitlements';
export * from './sellerStoreShares';
export * from './billingDunning';
export * from './productVariantsStock';
export * from './restockAlerts';
export * from './security';
export * from './realtime';
export * from './sellerWinback';
export * from './retentionPushes';
export * from './money';
export * from './sellerPayouts';
export * from './productLaunches';
export * from './productDraws';
export * from './brandDayOne';
export * from './brandMembership';
export * from './threadCash';
export * from './threadCashExpiry';
export * from './sellerShipping';
export * from './userAppSettings';
export * from './shopifyFulfillment';
export * from './productFit';
export * from './metaAds';
export * from './communities';
export * from './iapPromotions';
export * from './sales';
export * from './sellerAnalytics';
export * from './affiliate';
export * from './liveCommerce';
export * from './liveShopping';
export * from './growth';
export * from './sellerReferrals';
export * from './emailMarketing';
export * from './giftCards';
export * from './productBulkSeo';
export * from './promotions';
export * from './firstOrderDiscounts';
export * from './cartReminderHistory';
export * from './publicIdentityApprovals';
export * from './sellerPushGiveaways';
export * from './aiConsent';
export * from './admin';
export * from './aiSettings';
export * from './interactionSettings';
export * from './displayPreferences';
export * from './dmCalls';
export * from './callPushTokens';
export * from './checkoutExtras';
export * from './adminMoney';
export * from './moderationQueue';
export * from './accountProfiles';
export * from './launchMetrics';
import { manufacturers, sellerRfqs } from './manufacturers';
import { places } from './places';
import { relations, sql } from 'drizzle-orm';
import { varchar } from 'drizzle-orm/pg-core';

// ─── Users (brand team members + buyers, linked to Clerk) ─────────────────────

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  clerkId: text('clerk_id').notNull().unique(),
  // Case-insensitive uniqueness (one email = one account, 'A@x.com' and
  // 'a@x.com' can't both exist) is enforced by the users_email_ci_unique
  // UNIQUE INDEX on lower(email) declared below (migration 109). There is
  // deliberately no case-sensitive .unique() here: routes key their 409
  // handling off the users_email_ci_unique name, and a second, case-sensitive
  // constraint would win the race for exact duplicates. Always compare/store lowercased.
  email: text('email').notNull(),
  name: text('name').notNull(),
  // role: 'owner' | 'admin' | 'member' (seller side) | 'buyer' | 'seller'
  role: text('role').notNull().default('owner'),
  avatarUrl: text('avatar_url'),
  // Buyer / unified profile fields
  displayName: text('display_name'),
  bio: text('bio'),
  // Buyer "Style badge" pill ({ label, emoji, enabled }); null = never set (migration 271).
  styleBadge: jsonb('style_badge').$type<{ label: string; emoji: string; enabled: boolean }>(),
  profileImageUrl: text('profile_image_url'),
  accountType: text('account_type'), // 'buyer' | 'seller' | 'both'
  appThemeId: text('app_theme_id').notNull().default('monochrome'),
  // Null follows the current app theme; otherwise one of the supported icon themes.
  appIconId: text('app_icon_id'),
  // Referral / invite system
  inviteCode:     text('invite_code').unique(),   // lazily generated on first /referrals/code call
  referredByCode: text('referred_by_code'),       // code used when this user signed up
  inviteLinkClicks:    integer('invite_link_clicks').notNull().default(0),
  inviteLastClickedAt: timestamp('invite_last_clicked_at', { withTimezone: true }),
  // DM privacy: 'requests' (default) | 'followers_only'
  dmPrivacy:      text('dm_privacy').notNull().default('requests'),
  // Read receipts (migration 290): false hides "Seen" from people who message you.
  readReceiptsEnabled: boolean('read_receipts_enabled').notNull().default(true),
  // Private account (buyers only): new followers need approval (follow_requests).
  isPrivate:      boolean('is_private').notNull().default(false),
  // Activity status (migration 261): throttled "last seen" + the user's own
  // "Show activity status" switch (off = hidden both ways, like Instagram).
  lastActiveAt:   timestamp('last_active_at', { withTimezone: true }),
  showActivityStatus: boolean('show_activity_status').notNull().default(true),
  // "Saved by people you follow" on product pages (migration 270): off hides
  // this person's saves from that line. Saves in a private collection never show.
  showSavesToFollowers: boolean('show_saves_to_followers').notNull().default(true),
  // Profile song (migration 272): { provider, id, title, artist, artworkUrl,
  // previewUrl, url } from the licensed provider, or null. Only served while
  // profile music is configured and flagged on (api-server lib/profileMusic.ts).
  profileSong:    jsonb('profile_song'),
  privacySettings: jsonb('privacy_settings').$type<Record<string, unknown>>().notNull().default({}),
  // Buyer onboarding style picks (cold start for the For You ranking pipeline).
  buyerStyleInterests: jsonb('buyer_style_interests').$type<string[]>().notNull().default([]),
  // Brand onboarding fields (seller side)
  brandName: text('brand_name'),
  brandType: text('brand_type'),
  brandStage: text('brand_stage'),
  sellModel: text('sell_model'),
  onboardingComplete: boolean('onboarding_complete').notNull().default(false),
  // Stripe Connect (seller payouts — separate from subscription billing)
  stripeAccountId:     text('stripe_account_id'),
  stripeAccountStatus: text('stripe_account_status'), // 'pending' | 'active' | 'restricted'
  // Stripe Customer + Subscription (seller's own recurring platform fee)
  // Completely distinct from stripeAccountId / Connect.
  stripeCustomerId:        text('stripe_customer_id'),
  subscriptionId:          text('subscription_id'),
  subscriptionStatus:      text('subscription_status').default('none'),
  subscriptionPeriodEnd:   timestamp('subscription_period_end'),
  subscriptionPlanId:      text('subscription_plan_id').default('starter'),
  // Authoritative trial window copied from Stripe subscription events. Keeping
  // this on the seller record lets reminder workers run without trusting a
  // client-provided date (and lets the dashboard render while Stripe is down).
  subscriptionTrialStartedAt: timestamp('subscription_trial_started_at', { withTimezone: true }),
  subscriptionTrialEndsAt:    timestamp('subscription_trial_ends_at', { withTimezone: true }),
  subscriptionTrialBannerDismissedTrialEnd: text('subscription_trial_banner_dismissed_trial_end'),
  // When the Stripe subscription went past_due; the plan's grace period
  // (PAST_DUE_GRACE_DAYS) runs from here. NULL when not past_due.
  subscriptionPastDueSince: timestamp('subscription_past_due_since', { withTimezone: true }),
  // Stripe cancel_at_period_end: access runs to the period (or trial) end, then stops; no further charge.
  subscriptionCancelAtPeriodEnd: boolean('subscription_cancel_at_period_end').notNull().default(false),
  // Buyer-only "Watching Threads" gesture coach mark on the feed. Stores the
  // FEED_GESTURES_TIP_VERSION the user has already seen (0 = never shown).
  // Bumping the client-side version constant shows the tip one more time per
  // user, then persists the new version — server-side so it survives
  // reinstalls, new devices and cleared local storage, not just AsyncStorage.
  feedGesturesTipSeenVersion: integer('feed_gestures_tip_seen_version').notNull().default(0),
  // Trust signals & Stripe Identity verification
  verified:                     boolean('verified').notNull().default(false),
  /** 'unverified' | 'pending' | 'verified' | 'failed' */
  verificationStatus:           text('verification_status').notNull().default('unverified'),
  stripeVerificationSessionId:  text('stripe_verification_session_id'),
  // Platform-controlled seller eligibility. These must be evaluated together
  // with a completed identity verification before exposing a verified badge.
  activeStanding:               boolean('active_standing').notNull().default(true),
  policyRestricted:             boolean('policy_restricted').notNull().default(false),
  // Repeat-infringer policy (see routes/ip-cases.ts): one strike per upheld
  // takedown, auto-flag at IP_REPEAT_INFRINGER_STRIKES for moderator review.
  ipStrikeCount:                integer('ip_strike_count').notNull().default(0),
  ipRepeatInfringer:            boolean('ip_repeat_infringer').notNull().default(false),
  ipRepeatInfringerFlaggedAt:   timestamp('ip_repeat_infringer_flagged_at', { withTimezone: true }),
  returnPolicy:       text('return_policy'),
  cancellationPolicy: text('cancellation_policy'),
  // ISO-3166 alpha-2 country the seller ships from. Used to resolve which
  // shipping zone is "domestic" for that seller (see shippingZones).
  sellerShipFromCountry: text('seller_ship_from_country').notNull().default('US'),
  // Optional ship-from postal code, used only to quote live carrier rates
  // for 'calculated' shipping zones (migration 625).
  sellerShipFromPostalCode: text('seller_ship_from_postal_code'),
  // Buyer's display currency (ISO 4217). Display only; charges stay USD (migration 625).
  displayCurrency: text('display_currency'),
  // Public profile link (bio website)
  website: text('website'),
  // Seller storefront metadata (Edit Profile — Store Details section)
  category:     text('category'),
  tags:         json('tags').$type<string[]>().notNull().default([]),
  location:     text('location'),
  socialLinks:  json('social_links').$type<Record<string, string>>().notNull().default({}),
  contactEmail: text('contact_email'),
  // Seller-uploaded storefront logo / banner. Same object-storage-path pattern
  // as profileImageUrl — resolved to a signed URL on read, never overwritten
  // by a later Clerk sync.
  logoUrl:   text('logo_url'),
  bannerUrl: text('banner_url'),
  storeAccentColor: text('store_accent_color'),
  // Buyer store page layout (migration 295): 'grid' (default) or 'lookbook',
  // a full-screen editorial swipe through products. Read by the public seller
  // endpoint, set from Store Settings > Lookbook.
  storeLayout: text('store_layout').notNull().default('grid'),
  // Profile cover video (all account types) — a short, always-muted looping
  // clip shown in the profile hero. Separate from the avatar. Server-rendered
  // compressed rendition + poster frame, both public object paths served via
  // /api/profile/cover-media. `coverVideoUpdatedAt` drives the once-per-24h
  // change limit (setting AND removing both count as a change).
  coverVideoUrl:              text('cover_video_url'),
  coverPosterUrl:             text('cover_poster_url'),
  coverVideoUpdatedAt:        timestamp('cover_video_updated_at', { withTimezone: true }),
  coverVideoModerationStatus: text('cover_video_moderation_status').notNull().default('visible'),
  // Profile banner (migration 261): the cover can also be a GIF.
  // 'video' | 'gif'; NULL on older rows = 'video' when coverVideoUrl is set.
  // coverImageUrl = a GIF banner's original (coverVideoUrl = its MP4 loop).
  coverMediaType:             text('cover_media_type'),
  coverImageUrl:              text('cover_image_url'),
  // First-visit coach mark ("add a cover video") — shown exactly once per
  // account, server-side so it survives reinstalls and other devices.
  coverCoachmarkSeenAt:       timestamp('cover_coachmark_seen_at', { withTimezone: true }),
  // Avatar video (moving profile picture) — separate from both the plain
  // avatar photo (profileImageUrl) and the cover video above. Server-render
  // a center-cropped square, always-muted, <=10s clip + poster frame, both
  // public object paths served via /api/profile/avatar-media. `avatarUrl`/
  // `profileImageUrl` still hold the poster-equivalent for every screen that
  // only ever shows a static avatar.
  avatarVideoUrl:       text('avatar_video_url'),
  avatarPosterUrl:      text('avatar_poster_url'),
  avatarVideoUpdatedAt: timestamp('avatar_video_updated_at', { withTimezone: true }),
  // Unique @handle (letters, numbers, underscores; 3–30 chars). Nullable so
  // existing rows are unaffected. Case-insensitive platform-wide uniqueness
  // ('GalleryDesires' and 'gallerydesires' can't both exist) is enforced by
  // the users_username_ci_unique UNIQUE INDEX on lower(username) WHERE
  // username IS NOT NULL declared below (migration 109) — never by a
  // case-sensitive .unique(). Always store/compare lowercased.
  username: text('username'),
  // When the @handle last changed (migration 117). Drives the 14-day change cooldown.
  usernameChangedAt: timestamp('username_changed_at', { withTimezone: true }),
  // Optional pronouns shown next to the name on profiles (migration 311).
  pronouns: varchar('pronouns', { length: 40 }),
  // Storefront visit counter — incremented by a public endpoint each time a buyer
  // views this seller's storefront. Drives the real conversion rate stat.
  storefrontVisitCount: integer('storefront_visit_count').notNull().default(0),
  // Seller launch checklist (migration 114): first "preview as buyer" and
  // the dismissal of the dashboard card. Published state lives on storefronts.
  storePreviewedAt: timestamp('store_previewed_at', { withTimezone: true }),
  launchChecklistDismissedAt: timestamp('launch_checklist_dismissed_at', { withTimezone: true }),
  // Vacation / away mode
  vacationMode:    boolean('vacation_mode').notNull().default(false),
  vacationMessage: text('vacation_message'),
  vacationUntil:   timestamp('vacation_until', { withTimezone: true }),
  notificationPreferences: json('notification_preferences')
    .$type<Record<string, boolean>>()
    .notNull()
    .default({}),
  notificationDigest: text('notification_digest').notNull().default('realtime'),
  // Master push kill switch. false suppresses push sends for every category
  // while leaving the in-app notification feed and per-category prefs intact.
  pushEnabled: boolean('push_enabled').notNull().default(true),
  // Promotional/marketing push opt-in (App Store 4.5.4). Separate from the
  // transactional category toggles in notificationPreferences and OFF by
  // default; enforced server-side in lib/pushPolicy.ts / sendPushToUser.
  promoPushOptIn: boolean('promo_push_opt_in').notNull().default(false),
  // AI data-sharing consent (App Store 5.1.2(i)). Set when the user taps Allow
  // on the consent sheet; null = not given. Brandthread Agent messages are
  // only forwarded to the AI provider when this is set (middlewares/requireAiConsent.ts).
  aiDataConsentAt: timestamp('ai_data_consent_at', { withTimezone: true }),
  // Seller-set buyer cancellation window in hours (migration 272). NULL =
  // the platform default in api-server lib/buyerCancellationPolicy.ts.
  buyerCancelWindowHours: integer('buyer_cancel_window_hours'),
  // Seller chose to appear in Discover > Brands "Rising this week" (migration 294). Off by default.
  risingBrandsOptIn: boolean('rising_brands_opt_in').notNull().default(false),
  // Quiet hours: local wall-clock "HH:MM" strings evaluated in quietHoursTimezone.
  // A push falling inside the window is suppressed (feed row still written);
  // null start/end means quiet hours are off.
  quietHoursStart:    text('quiet_hours_start'),
  quietHoursEnd:       text('quiet_hours_end'),
  quietHoursTimezone: text('quiet_hours_timezone').notNull().default('UTC'),
  // Settings → Notifications → Pause all (migration 281). Future = no pushes.
  pushPausedUntil: timestamp('push_paused_until'),
  // Opt-in SMS order updates (migration 611). sms_phone is E.164 and only set
  // after the buyer confirmed it with a one-time code; sms_order_updates is
  // the explicit TCPA opt-in (default off). STOP replies clear it.
  smsPhone:        text('sms_phone'),
  smsOrderUpdates: boolean('sms_order_updates').notNull().default(false),
  smsOptedInAt:    timestamp('sms_opted_in_at', { withTimezone: true }),
  smsOptedOutAt:   timestamp('sms_opted_out_at', { withTimezone: true }),
  // Device IANA timezone (e.g. 'Europe/London'), reported with the push token
  // (POST /api/push/register, migration 532). Null until a device reports it.
  timezone: text('timezone'),
  // A tombstone is retained after an account erasure request.  Keeping the
  // Clerk subject prevents a delayed client sync from creating a fresh profile.
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  // Soft-delete grace: the person asked to delete their account. It is hidden
  // everywhere immediately and purged (see jobs/accountPurge.ts) once
  // deletionScheduledFor passes, unless they restore it first.
  deletionRequestedAt: timestamp('deletion_requested_at', { withTimezone: true }),
  deletionScheduledFor: timestamp('deletion_scheduled_for', { withTimezone: true }),
  // Set when signing back in during the grace period cancelled a deletion.
  deletionCancelledAt: timestamp('deletion_cancelled_at', { withTimezone: true }),
  // Platform suspension set by a moderator. Suspended accounts cannot publish
  // and their public content is hidden from every surface.
  suspendedAt: timestamp('suspended_at', { withTimezone: true }),
  suspensionReason: text('suspension_reason'),
  // Terms of Service / Community Guidelines / Privacy Policy acceptance.
  termsAcceptedAt: timestamp('terms_accepted_at', { withTimezone: true }),
  termsVersion: text('terms_version'),
  // Age gate (migration 113). Only the derived band is stored, never the date
  // of birth. NULL = legacy account not yet asked. 'under_13' accounts are blocked.
  ageBand: text('age_band'),
  ageVerifiedAt: timestamp('age_verified_at', { withTimezone: true }),
  underageBlockedAt: timestamp('underage_blocked_at', { withTimezone: true }),
  // The single official "Brandthread Agent" AI friend account (see
  // lib/brandthreadAgent.ts in api-server). At most one row may ever have
  // this set — enforced by a partial unique index in migration 091. Distinct
  // from `verified`/`verificationStatus`, which are real Stripe identity
  // verification for sellers. A system account is excluded from seller
  // search/ranking and cannot be reported (see reports.ts).
  isSystemAccount: boolean('is_system_account').notNull().default(false),
  // The official @brandthread creator account (migration 270). At most one
  // row — partial unique index. Unlike the system agent it is a normal,
  // followable, searchable profile; admins publish to it from the composer
  // ("Post as @brandthread"). It has no Clerk identity, so nobody signs in as it.
  isOfficialAccount: boolean('is_official_account').notNull().default(false),
  // Internal App Review demo account (migration 240). Never purged by the
  // test-data tooling; seeded by scripts/seedReviewAccounts.ts.
  isReviewAccount: boolean('is_review_account').notNull().default(false),
  // "Founding Seller #N" (migration 271): 1..100, unique, assigned once when
  // an account first completes seller onboarding while fewer than 100 are
  // taken (api-server lib/foundingSellers.ts). Never reassigned or reused.
  foundingSellerNumber: integer('founding_seller_number'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  // Migration 109 — case-insensitive uniqueness. Names must match the
  // migration exactly (routes check violatedConstraint() against them).
  usernameCiUnique: uniqueIndex('users_username_ci_unique')
    .on(sql`lower(${t.username})`)
    .where(sql`${t.username} IS NOT NULL`),
  emailCiUnique: uniqueIndex('users_email_ci_unique').on(sql`lower(${t.email})`),
}));

// ─── Storefront Visits ─────────────────────────────────────────────────────────
// A signed-in viewer is counted once per seller per UTC day. This makes seller
// conversion meaningful without treating arbitrary public POST requests as traffic.
export const storefrontVisits = pgTable('storefront_visits', {
  id:        uuid('id').primaryKey().defaultRandom(),
  sellerId:  text('seller_id').notNull(),
  visitorId: text('visitor_id').notNull(),
  visitDate: date('visit_date').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  sellerVisitDayUnique: uniqueIndex('storefront_visits_seller_visitor_day_unique')
    .on(table.sellerId, table.visitorId, table.visitDate),
  sellerVisitsIndex: index('storefront_visits_seller_id_idx').on(table.sellerId),
}));

// ─── Store Visits (per-source traffic tracking) ───────────────────────────────
// One row per real visit to a seller's store (productId null) or a specific
// product screen (productId set), tagged with where the buyer navigated from.
// Distinct from `storefrontVisits` above: that table dedupes a signed-in
// viewer once per seller per day (the input to conversion rate); this table
// records every real visit, unauthenticated buyers included, purely to give
// the seller Dashboard's Traffic sources panel a real per-source breakdown.
export const storeVisits = pgTable('store_visits', {
  id:            uuid('id').primaryKey().defaultRandom(),
  sellerId:      text('seller_id').notNull(),
  productId:     uuid('product_id'),
  // 'feed' | 'search' | 'profile' | 'external' — see StoreVisitSource in the
  // mobile app's lib/profileNavigation.ts for how each is attached.
  source:        text('source').notNull(),
  viewerUserId:  text('viewer_user_id'),
  // 'ios' | 'android' | 'web' (migration 121) — sent by the app, else sniffed
  // from the User-Agent. Null for rows recorded before it existed.
  device:        text('device'),
  createdAt:     timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  sellerIdIndex:        index('store_visits_seller_id_idx').on(table.sellerId),
  sellerCreatedAtIndex: index('store_visits_seller_created_at_idx').on(table.sellerId, table.createdAt),
  productCreatedAtIndex: index('store_visits_product_created_at_idx').on(table.productId, table.createdAt),
}));

// ─── Products ─────────────────────────────────────────────────────────────────

export const products = pgTable('products', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: text('owner_id').notNull().default(''), // Clerk user ID of brand owner / seller
  name: text('name').notNull(),
  description: text('description'),
  category: text('category').notNull().default('apparel'),
  status: text('status').notNull().default('draft'), // 'draft' | 'active' | 'archived'
  // Deleted products are immediately invisible publicly. The original status is
  // retained so a seller can restore it during the short recovery window.
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  recoverableUntil: timestamp('recoverable_until', { withTimezone: true }),
  // `seller_deleted` can be restored briefly; `moderation_removed` is final.
  removalKind: text('removal_kind'),
  // Moved to drafts because the seller's plan no longer covers it (lib/planProductSync.ts).
  planHiddenAt: timestamp('plan_hidden_at', { withTimezone: true }),
  images: json('images').$type<string[]>().notNull().default([]),
  tags: json('tags').$type<string[]>().notNull().default([]),
  // jsonb, not json: migration 088 GIN-indexes this with jsonb_path_ops for
  // For You style-match candidate generation, which only jsonb supports.
  styleTags:             jsonb('style_tags').$type<string[]>().notNull().default([]),
  // ── Pre-order / demand gauging ───────────────────────────────────────────
  isPreOrder:            boolean('is_pre_order').notNull().default(false),
  preOrderClosingDate:   timestamp('pre_order_closing_date'),
  preOrderEstShipDate:   timestamp('pre_order_est_ship_date'),
  dropId:                uuid('drop_id'),  // FK → drops.id (set null on delete; handled by migration)
  demandCount:           integer('demand_count').notNull().default(0),
  // ── Size chart ────────────────────────────────────────────────────────────
  // { columns: string[], rows: [{size:string, values:string[]}], unit?:string, notes?:string }
  sizeChart:             json('size_chart').$type<Record<string, unknown> | null>(),
  // A photo of the seller's own size chart — distinct from the structured
  // table data above. Optional; shown to buyers as a "Size guide" link.
  sizeChartImageUrl:     text('size_chart_image_url'),
  // ── Product page details (migration 270) ─────────────────────────────────
  // "Model is 6'1", wearing L", the fabric / care / origin rows, and one
  // photo per colour so a colour swatch shows (and switches to) its photo.
  modelHeightCm:         integer('model_height_cm'),
  modelSizeWorn:         text('model_size_worn'),
  fabric:                text('fabric'),
  care:                  text('care'),
  origin:                text('origin'),
  colorImages:           jsonb('color_images').$type<Record<string, string>>().notNull().default({}),
  // ── Numbered run (migration 263): null = not numbered ─────────────────────
  editionSize:           integer('edition_size'),
  editionIssued:         integer('edition_issued').notNull().default(0),
  // Sell-an-item attributes (department, subcategory, brand, condition,
  // colours, material, parcel size, who pays shipping). Shape and limits:
  // api-server lib/listingDetails.ts. Migration 640.
  listingDetails:        jsonb('listing_details').$type<Record<string, unknown> | null>(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  dropIdx: index('products_drop_id_idx').on(table.dropId),
  deletedIdx: index('products_deleted_at_idx').on(table.deletedAt),
  // Migration 431: public discovery (newest active) and category browse.
  // .desc().nullsFirst() == Postgres' plain `DESC`, so these match the SQL
  // migration exactly and serve `ORDER BY created_at DESC`.
  statusCreatedIdx: index('products_status_created_idx')
    .on(table.status, table.createdAt.desc().nullsFirst())
    .where(sql`${table.deletedAt} IS NULL`),
  categoryStatusCreatedIdx: index('products_category_status_created_idx')
    .on(table.category, table.status, table.createdAt.desc().nullsFirst())
    .where(sql`${table.deletedAt} IS NULL`),
}));

// ─── Intellectual-property cases and immutable case history ───────────────────
export const ipCases = pgTable('ip_cases', {
  id: uuid('id').primaryKey().defaultRandom(),
  publicReference: text('public_reference').notNull().unique(),
  // SHA-256 of the high-entropy status bearer token; the raw token is returned
  // exactly once to the claimant and is never persisted.
  statusTokenHash: text('status_token_hash').notNull(),
  claimantName: text('claimant_name').notNull(),
  claimantEmail: text('claimant_email').notNull(),
  claimantContact: text('claimant_contact'),
  listingProductId: uuid('listing_product_id').references(() => products.id, { onDelete: 'set null' }),
  listingUrl: text('listing_url'),
  rightsType: text('rights_type').notNull(),
  description: text('description').notNull(),
  evidenceReferences: json('evidence_references').$type<string[]>().notNull().default([]),
  status: text('status').notNull().default('submitted'),
  moderatorNotes: text('moderator_notes'),
  assignedModeratorId: text('assigned_moderator_id'),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  // Takedown workflow (migration 231)
  sellerId: text('seller_id'),
  channel: text('channel').notNull().default('app'),
  goodFaithStatement: boolean('good_faith_statement').notNull().default(false),
  accuracyStatement: boolean('accuracy_statement').notNull().default(false),
  signature: text('signature'),
  takedownAt: timestamp('takedown_at', { withTimezone: true }),
  sellerNotifiedAt: timestamp('seller_notified_at', { withTimezone: true }),
  strikeAppliedAt: timestamp('strike_applied_at', { withTimezone: true }),
  counterNoticeStatus: text('counter_notice_status').notNull().default('none'),
  counterNoticeStatement: text('counter_notice_statement'),
  counterNoticeReceivedAt: timestamp('counter_notice_received_at', { withTimezone: true }),
  // Structured seller counter-notice (migration 280); see api-server lib/ipCounterNotice.ts.
  counterNoticeDetails: jsonb('counter_notice_details').$type<Record<string, unknown>>(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  sellerIdx: index('ip_cases_seller_idx').on(table.sellerId),
  statusLookupIdx: index('ip_cases_reference_token_idx').on(table.publicReference, table.statusTokenHash),
  moderationIdx: index('ip_cases_moderation_idx').on(table.status, table.createdAt),
  listingIdx: index('ip_cases_listing_idx').on(table.listingProductId),
}));

export const ipCaseAuditHistory = pgTable('ip_case_audit_history', {
  id: uuid('id').primaryKey().defaultRandom(),
  caseId: uuid('case_id').notNull().references(() => ipCases.id, { onDelete: 'cascade' }),
  action: text('action').notNull(),
  previousStatus: text('previous_status'),
  nextStatus: text('next_status'),
  actorId: text('actor_id'),
  details: json('details').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  caseCreatedIdx: index('ip_case_audit_case_created_idx').on(table.caseId, table.createdAt),
}));

// ─── Product Variants (size / color / SKU combos) ─────────────────────────────

export const productVariants = pgTable('product_variants', {
  id: uuid('id').primaryKey().defaultRandom(),
  productId: uuid('product_id').notNull().references(() => products.id, { onDelete: 'cascade' }),
  size: text('size'),
  color: text('color'),
  sku: text('sku').notNull().unique(),
  priceCents: integer('price_cents').notNull(),
  // Seller-set "was" price, shown struck through (migration 120). Null = none.
  compareAtPriceCents: integer('compare_at_price_cents'),
  stock: integer('stock').notNull().default(0),
  lowStockThreshold: integer('low_stock_threshold').notNull().default(10),
  // Used to resolve weight-tiered shipping zone rates at checkout (see
  // shippingZones). 0 = unknown/unset, which weight-tiered zones treat as
  // falling into their lowest tier.
  weightGrams: integer('weight_grams').notNull().default(0),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  productIdx: index('product_variants_product_id_idx').on(table.productId),
}));

// ─── Customers ────────────────────────────────────────────────────────────────

export const customers = pgTable('customers', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: text('owner_id').notNull().default(''), // Clerk user ID of brand owner
  email: text('email').notNull(),
  name: text('name').notNull(),
  phone: text('phone'),
  address: json('address').$type<{
    street: string;
    city: string;
    state: string;
    zip: string;
    country: string;
  }>(),
  totalSpentCents: integer('total_spent_cents').notNull().default(0),
  orderCount: integer('order_count').notNull().default(0),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// ─── Drops (Pre Order / Pre Made) ─────────────────────────────────────────────

export const drops = pgTable('drops', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: text('owner_id').notNull().default(''), // Clerk user ID of brand owner
  name: text('name').notNull(),
  type: text('type').notNull(), // 'pre-order' | 'pre-made'
  status: text('status').notNull().default('draft'), // 'draft' | 'active' | 'closed' | 'fulfilled'
  releaseAt: timestamp('release_at'),             // when the drop goes live to buyers (countdown)
  endsAt: timestamp('ends_at', { withTimezone: true }),
  scheduledBroadcastAt: timestamp('scheduled_broadcast_at'), // when the follower notification should be sent
  // ── Cinematic launch page (buyer-facing) ─────────────────────────────────
  heroImageUrl: text('hero_image_url'),
  heroVideoUrl: text('hero_video_url'),
  // IANA tz name the seller picked the launch time in, e.g. 'America/New_York'.
  // releaseAt itself is always stored/compared in UTC; this is display-only.
  launchTimezone: text('launch_timezone').notNull().default('UTC'),
  // Minutes before releaseAt that followers of this seller may buy/see the
  // drop unlock. 0 = no early access. Checked server-side in checkoutPlan.ts.
  earlyAccessMinutes: integer('early_access_minutes').notNull().default(0),
  // When the "early access is open" push went to followers. Cleared when the
  // seller moves releaseAt or changes the window, so a rescheduled drop notifies again.
  earlyAccessNotifiedAt: timestamp('early_access_notified_at', { withTimezone: true }),
  // Only buyers with a paid, uncancelled order from this seller can buy.
  // Checked server-side in checkoutPlan.ts (lib/money/dropAudience.ts).
  membersOnly: boolean('members_only').notNull().default(false),
  estimatedShipDate: timestamp('estimated_ship_date'),
  totalCollectedCents: integer('total_collected_cents').notNull().default(0),
  orderCount: integer('order_count').notNull().default(0),
  mfgProgress: integer('mfg_progress').notNull().default(0), // 0–100
  payoutStatus: text('payout_status').notNull().default('pending'), // 'pending'|'held'|'processing'|'paid'
  estimatedPayoutDate: timestamp('estimated_payout_date'),
  stripePayoutId: text('stripe_payout_id'),
  // Held-funds lifecycle for pre-order drops (null for pre-made drops):
  // collecting | production | fulfilling | completed | failing | failed.
  // Transitions are defined in api-server lib/money/stateMachines.ts.
  escrowState: text('escrow_state'),
  // If unshipped preorders remain after this moment, buyers are auto-refunded.
  fulfillmentDeadlineAt: timestamp('fulfillment_deadline_at', { withTimezone: true }),
  escrowFailedAt: timestamp('escrow_failed_at', { withTimezone: true }),
  escrowFailureReason: text('escrow_failure_reason'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  // Migration 431: seller drop list (drops.ts GET /).
  ownerCreatedIdx: index('drops_owner_created_idx').on(t.ownerId, t.createdAt.desc().nullsFirst()),
}));

export const dropAlertSubscriptions = pgTable('drop_alert_subscriptions', {
  id:        uuid('id').primaryKey().defaultRandom(),
  dropId:    uuid('drop_id').notNull().references(() => drops.id, { onDelete: 'cascade' }),
  userId:    text('user_id').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  // Set when this subscriber was pushed the launch alert (migration 118).
  notifiedAt: timestamp('notified_at', { withTimezone: true }),
}, (t) => ({
  uniq:    unique().on(t.dropId, t.userId),
  userIdx: index('drop_alert_subscriptions_user_idx').on(t.userId),
  pendingIdx: index('drop_alert_subscriptions_pending_idx').on(t.dropId).where(sql`notified_at IS NULL`),
  // Migration 296: drop hype series (GET /api/drops/:id/hype).
  dropCreatedIdx: index('drop_alert_subscriptions_drop_created_idx').on(t.dropId, t.createdAt),
}));

// Superfans early access (migration 293): a seller grants a specific buyer
// early access to one drop. Checkout honours the grant during the drop's
// early window (drops.earlyAccessMinutes, or 60 minutes when that is 0),
// whether or not the buyer follows the seller. One row per (drop, buyer).
export const dropEarlyAccessGrants = pgTable('drop_early_access_grants', {
  dropId:    uuid('drop_id').notNull().references(() => drops.id, { onDelete: 'cascade' }),
  buyerId:   text('buyer_id').notNull(),
  grantedAt: timestamp('granted_at', { withTimezone: true }).defaultNow().notNull(),
  grantedBy: text('granted_by').notNull(),
}, (t) => ({
  pk:       primaryKey({ columns: [t.dropId, t.buyerId] }),
  buyerIdx: index('drop_early_access_grants_buyer_idx').on(t.buyerId),
}));

// ─── Orders ───────────────────────────────────────────────────────────────────

/** One bundle applied to a checkout / order (api-server lib/money/bundlePricing.ts). */
export type OrderBundleLine = {
  bundleId: string;
  name: string;
  /** Complete bundle sets in the order. */
  sets: number;
  /** Full price of the lines the sets used. */
  itemsCents: number;
  bundlePriceCents: number;
  /** itemsCents - sets × bundlePriceCents (never negative). */
  discountCents: number;
};

export const orders = pgTable('orders', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: text('owner_id').notNull().default(''), // Clerk user ID of brand owner / seller
  buyerId: text('buyer_id'),                        // Clerk user ID of buyer (null for seller-created)
  guestEmail: text('guest_email'),                  // checkout email when buyerId is null
  orderNumber: text('order_number').notNull(),
  customerId: uuid('customer_id').references(() => customers.id),
  dropId: uuid('drop_id').references(() => drops.id),
  status: text('status').notNull().default('pending'), // 'pending'|'processing'|'fulfilled'|'shipped'|'cancelled'
  totalCents: integer('total_cents').notNull(),
  subtotalCents: integer('subtotal_cents').notNull(),
  shippingCents: integer('shipping_cents').notNull().default(0),
  // Stripe's authoritative tax result and the actual amount captured. Both
  // remain explicit integer-cent values so tax is never inferred from
  // shipping or a locally configured rate.
  taxCents: integer('tax_cents').notNull().default(0),
  // Duties & import taxes collected at checkout for a DDP shipping zone
  // (migration 625). Part of totalCents; passed through to the seller, who
  // remits them to the carrier with the DDP label.
  dutiesCents: integer('duties_cents').notNull().default(0),
  grossChargedCents: integer('gross_charged_cents').notNull().default(0),
  paidAt: timestamp('paid_at'),
  notes: text('notes'),
  shippingAddress: json('shipping_address').$type<{
    name?: string;
    street: string;
    line2?: string | null;
    city: string;
    state: string;
    zip: string;
    country: string;
  }>(),
  trackingNumber: text('tracking_number'),
  carrier: text('carrier'),
  trackingStatus: text('tracking_status'), // 'label_created'|'accepted'|'in_transit'|'out_for_delivery'|'delivered'|'exception'|'returned_to_sender'
  estimatedDelivery: text('estimated_delivery'), // ISO date string, e.g. '2026-08-20'
  // Fulfillment timestamps
  packedAt:  timestamp('packed_at'),
  shippedAt: timestamp('shipped_at'),
  // Seller packing-checklist state for the fulfillment wizard (mobile
  // Fulfillment.isPicked/isPacked). Not a money-path field.
  fulfillmentPicked: boolean('fulfillment_picked').notNull().default(false),
  fulfillmentPacked: boolean('fulfillment_packed').notNull().default(false),
  // Discount code applied at checkout
  discountCode:        text('discount_code'),
  discountAmountCents: integer('discount_amount_cents').notNull().default(0),
  // Post/video that drove the Shop button click (attribution)
  sourcePostId: text('source_post_id'),
  // Live stream the order was bought from (migration 304). Set only when the
  // stream belongs to this order's seller (host, or an accepted co-host) and
  // the payment landed while it was live or within the grace window after —
  // see api-server lib/liveAttribution.ts. Not a foreign key, so deleting a
  // stream never touches an order.
  sourceLiveStreamId: uuid('source_live_stream_id'),
  // Cancellation fields
  cancellationReason: text('cancellation_reason'),
  cancellationNotes:  text('cancellation_notes'),
  // Stripe payment fields
  stripePaymentIntentId: text('stripe_payment_intent_id'),
  stripeCheckoutSessionId: text('stripe_checkout_session_id'),
  // ── Money state (see api-server lib/money) ──────────────────────────────
  // 'destination' = in-stock order paid straight to the seller;
  // 'held' = preorder-drop order whose funds Brandthread holds until ship.
  chargeModel: text('charge_model'),
  // Sales channel. NULL = online checkout; 'popup' = in-person Tap to Pay
  // sale from Pop-up mode (migration 274).
  source: text('source'),
  // settled_direct | held | release_pending | released | refunded
  fundsState: text('funds_state'),
  stripeChargeId: text('stripe_charge_id'),
  stripeTransferId: text('stripe_transfer_id'),
  stripeApplicationFeeId: text('stripe_application_fee_id'),
  platformFeeCents: integer('platform_fee_cents').notNull().default(0),
  // Stripe's processing fee for this charge (actual when known).
  processingFeeCents: integer('processing_fee_cents').notNull().default(0),
  // Processing fee the seller was charged (estimate on destination charges).
  processingFeeChargedCents: integer('processing_fee_charged_cents').notNull().default(0),
  sellerNetCents: integer('seller_net_cents').notNull().default(0),
  refundedCents: integer('refunded_cents').notNull().default(0),
  platformFeeRefundedCents: integer('platform_fee_refunded_cents').notNull().default(0),
  // Thread Cash spent on this order (platform-funded, tracked separately from
  // discountAmountCents above since the seller is still paid in full for this
  // portion — see lib/threadCash/wallet.ts). Refunded/cancelled orders return
  // this amount to the buyer's Thread Cash balance exactly once.
  threadCashAppliedCents: integer('thread_cash_applied_cents').notNull().default(0),
  // The original order when this one is an accepted post-purchase offer (migration 121).
  upsellOfOrderId: uuid('upsell_of_order_id'),
  // Bundle savings on this order (already part of discountAmountCents) and
  // one entry per bundle applied at checkout (migration 301).
  bundleDiscountCents: integer('bundle_discount_cents').notNull().default(0),
  bundleLines: jsonb('bundle_lines').$type<OrderBundleLine[]>().notNull().default([]),
  // The platform-funded supplemental transfer that topped the seller up to
  // the full item price (destination charges only). A full refund reverses
  // exactly this transfer in addition to the buyer's card refund.
  stripeThreadCashTransferId: text('stripe_thread_cash_transfer_id'),
  // Kept back from this order's seller transfer to pay a seller recovery
  // (what the seller owes); decided once before the transfer (migration 261).
  recoveryNettedCents: integer('recovery_netted_cents'),
  // Stripe Radar / review signals, seller-only (see api-server lib/risk/orderRisk.ts).
  // Null until the paid-order webhook has normalised the charge outcome.
  riskLevel: text('risk_level'), // 'normal' | 'elevated' | 'highest'
  riskScore: integer('risk_score'),
  riskFlags: jsonb('risk_flags').$type<Array<{ code: string; label: string; severity: 'info' | 'medium' | 'high' }>>().default([]),
  riskReviewed: boolean('risk_reviewed'),
  // Loyalty / referral points redeemed on this order (platform-funded, BT-066,
  // migration 340) and the top-up transfer that paid the seller for them.
  loyaltyAppliedCents: integer('loyalty_applied_cents').notNull().default(0),
  stripeLoyaltyTransferId: text('stripe_loyalty_transfer_id'),
  // ── Delivery guarantee (see api-server lib/delivery, migration 110) ───────
  // deliverBy is stamped at purchase: paid_at + 15 days (60 for a pre-order).
  // NULL on orders that predate the guarantee.
  deliverBy: timestamp('deliver_by', { withTimezone: true }),
  isPreorder: boolean('is_preorder').notNull().default(false),
  promisedShipDate: timestamp('promised_ship_date', { withTimezone: true }),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  deliveryConfirmedBy: text('delivery_confirmed_by'), // 'carrier' | 'buyer' | 'seller'
  payoutTimeoutAt: timestamp('payout_timeout_at', { withTimezone: true }),
  // Hold-until-delivered: the seller's transfer is released at/after this.
  payoutReleaseAt: timestamp('payout_release_at', { withTimezone: true }),
  // An open chargeback pauses the auto-refund.
  disputePausedAt: timestamp('dispute_paused_at', { withTimezone: true }),
  autoRefundedAt: timestamp('auto_refunded_at', { withTimezone: true }),
  autoRefundAttempts: integer('auto_refund_attempts').notNull().default(0),
  autoRefundNextAttemptAt: timestamp('auto_refund_next_attempt_at', { withTimezone: true }),
  autoRefundLastError: text('auto_refund_last_error'),
  // 0 none, 1 = 5 days, 2 = 2 days, 3 = 12 hours warning already sent.
  deadlineWarningLevel: integer('deadline_warning_level').notNull().default(0),
  trackingPolledAt: timestamp('tracking_polled_at', { withTimezone: true }),
  // "Gift this" (migration 534): copied from the checkout session. A gift
  // order's packing slip prints as a gift receipt with prices hidden.
  isGift: boolean('is_gift').notNull().default(false),
  giftTo: text('gift_to'),
  giftFrom: text('gift_from'),
  giftMessage: text('gift_message'),
  // Unboxing moment (migration 264): set when the buyer was shown it.
  unboxingSeenAt: timestamp('unboxing_seen_at', { withTimezone: true }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  customerIdx: index('orders_customer_id_idx').on(table.customerId),
  dropIdx: index('orders_drop_id_idx').on(table.dropId),
  sourceLiveStreamIdx: index('orders_source_live_stream_idx').on(table.sourceLiveStreamId)
    .where(sql`${table.sourceLiveStreamId} IS NOT NULL`),
  // Migration 431: buyer order history (buyer.ts GET /orders).
  buyerCreatedIdx: index('orders_buyer_created_idx')
    .on(table.buyerId, table.createdAt.desc().nullsFirst())
    .where(sql`${table.buyerId} IS NOT NULL`),
  orderNumberIdx: uniqueIndex('orders_order_number_unique').on(table.orderNumber),
}));

// ─── Order Items ──────────────────────────────────────────────────────────────

export const orderItems = pgTable('order_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'cascade' }),
  variantId: uuid('variant_id').references(() => productVariants.id),
  productName: text('product_name').notNull(),
  variantLabel: text('variant_label'),
  quantity: integer('quantity').notNull(),
  priceCents: integer('price_cents').notNull(), // server-resolved price at time of order
  // The bundle this line was sold in (migration 301); NULL when bought alone.
  bundleId: uuid('bundle_id'),
  // Delivery guarantee, per item so a partial shipment refunds only what
  // never arrived. Item-level tracking is set when the seller ships part of
  // an order separately; otherwise the order-level tracking covers the item.
  isPreorder: boolean('is_preorder').notNull().default(false),
  deliverBy: timestamp('deliver_by', { withTimezone: true }),
  shippedAt: timestamp('shipped_at', { withTimezone: true }),
  transitExtensionAt: timestamp('transit_extension_at', { withTimezone: true }),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  trackingNumber: text('tracking_number'),
  carrier: text('carrier'),
  trackingStatus: text('tracking_status'),
  refundedAt: timestamp('refunded_at', { withTimezone: true }),
  refundedCents: integer('refunded_cents').notNull().default(0),
  // Numbered run: the first number on this line (quantity numbers in a row).
  editionNumber: integer('edition_number'),
}, (table) => ({
  orderIdx: index('order_items_order_id_idx').on(table.orderId),
  variantIdx: index('order_items_variant_id_idx').on(table.variantId),
}));

export const orderTrackingEvents = pgTable('order_tracking_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'cascade' }),
  trackingNumber: text('tracking_number').notNull(),
  status: text('status').notNull(),
  description: text('description').notNull().default(''),
  location: text('location'),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  orderIdx: index('order_tracking_events_order_idx').on(table.orderId, table.occurredAt),
  uniq: unique('order_tracking_events_unique').on(table.orderId, table.trackingNumber, table.status, table.occurredAt),
}));

export const shippingLabelQuotes = pgTable('shipping_label_quotes', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'cascade' }),
  ownerId: text('owner_id').notNull(),
  providerShipmentId: text('provider_shipment_id').notNull(),
  providerRateId: text('provider_rate_id').notNull(),
  /** 'shippo' | 'easypost' — the provider the label is bought from (migration 275). */
  provider: text('provider').notNull().default('shippo'),
  carrier: text('carrier').notNull(),
  service: text('service').notNull(),
  priceCents: integer('price_cents').notNull(),
  /** The provider's published retail price, when it gives one; null = unknown (migration 275). */
  retailPriceCents: integer('retail_price_cents'),
  expiresAt: timestamp('expires_at').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  orderIdx: index('shipping_label_quotes_order_idx').on(table.orderId),
  rateUnique: uniqueIndex('shipping_label_quotes_rate_unique').on(table.ownerId, table.providerRateId),
}));
export const posts = pgTable('posts', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id').notNull(), // Clerk user ID of poster
  mediaUrl: text('media_url').notNull(),
  thumbnailUrl: text('thumbnail_url'),
  mediaUrls: json('media_urls').$type<string[]>().notNull().default([]),
  /** Ordered object storage paths for each composed slideshow slide (empty for video/photo) */
  mediaPaths: jsonb('media_paths').$type<string[]>().notNull().default([]),
  /** Per-slide overlay metadata. Each entry: { slideIndex, overlays: TextOverlay[] } */
  slideOverlays: jsonb('slide_overlays').$type<Array<{
    slideIndex: number;
    overlays: Array<{
      id: string; text: string; x: number; y: number;
      color: string; fontStyle: string; align: string;
      bgStyle: string; fontSize: number;
      startTime?: number; endTime?: number;
    }>;
  }>>().notNull().default([]),
  mediaType: text('media_type').notNull().default('photo'), // 'photo' | 'video' | 'slideshow'
  aspectRatio: text('aspect_ratio').notNull().default('9:16'),
  /** 'thread' = public Threads feed (sellers only); 'profile' = the author's own profile grid. */
  surface: text('surface').notNull().default('thread'),
  /** Ordered carousel slides (photos and/or videos) for POST carousels; empty for legacy posts. */
  slides: jsonb('slides').$type<Array<{
    kind: 'photo' | 'video'; path: string; url: string;
    thumbnailPath: string; thumbnailUrl: string; duration?: number;
    /** Pixel size of the slide media and its poster (migration 271). */
    width?: number; height?: number; thumbnailWidth?: number; thumbnailHeight?: number;
  }>>().notNull().default([]),
  /**
   * Pixel size of the primary media (video, or first slide) and its poster,
   * so clients lay media out at its final size on the first frame. NULL = not
   * measured yet (backfill pending); 0 = could not be measured.
   */
  mediaWidth: integer('media_width'),
  mediaHeight: integer('media_height'),
  thumbnailWidth: integer('thumbnail_width'),
  thumbnailHeight: integer('thumbnail_height'),
  /** Pixel size per entry of media_urls (slideshows); null entries = unknown. */
  mediaDimensions: jsonb('media_dimensions').$type<Array<{ width: number; height: number } | null>>().notNull().default([]),
  caption: text('caption'),
  /** Optional tagged location (see schema/places.ts). Set null if the place is removed. */
  placeId: uuid('place_id').references(() => places.id, { onDelete: 'set null' }),
  hashtags: json('hashtags').$type<string[]>().notNull().default([]),
  // jsonb, not json: migration 088 GIN-indexes this with jsonb_path_ops for
  // For You style-match candidate generation, which only jsonb supports.
  styleTags: jsonb('style_tags').$type<string[]>().notNull().default([]),
  sound: json('sound').$type<{
    soundId: string;
    soundTitle: string;
    artist: string;
    startTime: number;
    volume: number;
  } | null>(),
  visibility: json('visibility').$type<{
    isPublic?: boolean;
    allowComments: boolean;
    allowReposts: boolean;
    showLikeCount: boolean;
    /** Lets viewers save the video to their camera roll. Missing = allowed. */
    allowDownloads?: boolean;
  }>().notNull().default({
    isPublic: true,
    allowComments: true,
    allowReposts: true,
    showLikeCount: true,
  }),
  postStatus: text('post_status').notNull().default('published'), // 'draft' | 'scheduled' | 'published' | 'archived' | 'deleted'
  // 'visible' | 'held' (caption flagged, hidden until reviewed) | 'removed' (moderator)
  moderationStatus: text('moderation_status').notNull().default('visible'),
  moderationReason: text('moderation_reason'),
  moderatedAt: timestamp('moderated_at', { withTimezone: true }),
  scheduledAt: timestamp('scheduled_at', { withTimezone: true }),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  // Quote repost (migration 118): the direct original this post quotes. Set
  // to NULL (not cascaded) if the original is ever hard-deleted; `repostKind`
  // stays 'quote' so readers can tell "original gone" from "not a quote".
  quotedPostId: uuid('quoted_post_id'),
  repostKind: text('repost_kind'), // null | 'quote'
  /** The video post this one remixes (migration 119; FK ON DELETE SET NULL in SQL). */
  remixOfPostId: uuid('remix_of_post_id'),
  // Adaptive streaming copy of a video post (migration 270). Only written when
  // the Mux integration is configured (MUX_* env); the feed plays the HLS URL
  // when present and the original MP4 otherwise.
  videoHlsUrl: text('video_hls_url'),
  videoMuxAssetId: text('video_mux_asset_id'),
  videoHlsStatus: text('video_hls_status'), // null | 'pending' | 'ready' | 'errored'
  // Creator credit (migration 270): "Video: @creditHandle" under the caption
  // on official reposts of other creators' content. Handle stored without @.
  creditHandle: text('credit_handle'),
  creditName: text('credit_name'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  muxAssetIdx: index('posts_video_mux_asset_idx').on(table.videoMuxAssetId).where(sql`${table.videoMuxAssetId} IS NOT NULL`),
  quotedPostFk: foreignKey({ columns: [table.quotedPostId], foreignColumns: [table.id], name: 'posts_quoted_post_id_fkey' }).onDelete('set null'),
  quotedPostIdx: index('posts_quoted_post_idx').on(table.quotedPostId).where(sql`${table.quotedPostId} IS NOT NULL`),
  userCreatedPublishedIdx: index('posts_user_created_published_idx')
    .on(table.userId, table.createdAt)
    .where(sql`${table.postStatus} = 'published'`),
  createdPublishedIdx: index('posts_created_published_idx')
    .on(table.createdAt)
    .where(sql`${table.postStatus} = 'published'`),
  // Migration 262: keyset order for public feed reads (publicPostCondition's
  // published-OR-due-scheduled filter can't use the published-only partials).
  feedKeysetIdx: index('posts_feed_keyset_idx')
    .on(table.createdAt.desc().nullsFirst(), table.id.desc().nullsFirst())
    .where(sql`${table.moderationStatus} = 'visible' AND ${table.postStatus} IN ('published', 'scheduled')`),
  userFeedKeysetIdx: index('posts_user_feed_keyset_idx')
    .on(table.userId, table.createdAt.desc().nullsFirst(), table.id.desc().nullsFirst())
    .where(sql`${table.moderationStatus} = 'visible' AND ${table.postStatus} IN ('published', 'scheduled')`),
}));

// ─── Interactions ─────────────────────────────────────────────────────────────

export const interactions = pgTable('interactions', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id').notNull(),   // Clerk user ID of actor
  postId: uuid('post_id').references(() => posts.id, { onDelete: 'cascade' }),
  // 'like' | 'comment' | 'follow' | 'watch_time' | 'view' | 'repost' | 'share' |
  // 'shop_click' | 'add_to_bag' | 'rewatch' | 'skip' | 'not_interested'
  type: text('type').notNull(),
  value: text('value'),               // e.g. comment text, seconds watched, followed user ID
  // Client-supplied idempotency key for batched event ingestion
  // (POST /api/feed/events). Null for interactions recorded elsewhere.
  clientEventId: text('client_event_id'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  postIdx: index('interactions_post_id_idx').on(table.postId),
  postTypeIdx: index('interactions_post_type_idx').on(table.postId, table.type),
  userCreatedIdx: index('interactions_user_created_idx').on(table.userId, table.createdAt),
  userTypeCreatedIdx: index('interactions_user_type_created_idx').on(table.userId, table.type, table.createdAt),
  userClientEventUnique: uniqueIndex('interactions_user_client_event_unique')
    .on(table.userId, table.clientEventId)
    .where(sql`${table.clientEventId} IS NOT NULL`),
}));

// ─── Checkout Sessions (server-side cart record for Stripe webhook reconstruction)

export const checkoutSessions = pgTable('checkout_sessions', {
  id:              uuid('id').primaryKey().defaultRandom(),
  stripeSessionId: text('stripe_session_id').unique(),  // set after Stripe responds
  buyerId:         text('buyer_id'),                     // Clerk user ID; null for guest checkout
  guestEmail:      text('guest_email'),
  // SHA-256 only. The raw high-entropy token is returned once at creation.
  guestAccessTokenHash: text('guest_access_token_hash'),
  sellerId:        text('seller_id').notNull(),          // Clerk user ID of seller
  // Serialized cart items — single DB row replaces per-field Stripe metadata
  items: json('items').$type<Array<{
    variantId:    string;
    productName:  string;
    variantLabel: string;
    quantity:     number;   // already aggregated by variantId
    priceCents:   number;
    /** Bundle this line counted toward at checkout (migration 301). */
    bundleId?:    string | null;
  }>>().notNull(),
  // Buyer-provided shipping address, persisted before Stripe session is opened.
  // The webhook uses this to attach a fulfillment address to the order.
  shippingAddress: json('shipping_address').$type<{
    name?:    string;
    street:   string;
    line2?:   string | null;
    city:     string;
    state:    string;
    zip:      string;
    country:  string;
  }>(),
  // Per-attempt idempotency key supplied by the client (format: {checkoutId}_{sellerId}).
  // The UNIQUE index on this column guarantees that concurrent duplicate submissions
  // hit a DB constraint rather than creating two Stripe sessions.
  clientIdempotencyKey: text('client_idempotency_key').unique(),
  // Optional loyalty redemption reserved for this Stripe Checkout Session.
  // The paid-order webhook consumes it atomically with order creation.
  loyaltyToken: text('loyalty_token'),
  loyaltyDiscountCents: integer('loyalty_discount_cents').notNull().default(0),
  // Seller discount code reserved for this session; consumed atomically with
  // order creation by the paid-order webhook (see lib/discounts.ts).
  discountCodeId: text('discount_code_id'),
  discountCodeAmountCents: integer('discount_code_amount_cents').notNull().default(0),
  // Optional Thread Cash redemption reserved for this Stripe Checkout Session.
  // Platform-funded (unlike loyalty/discount code above): it discounts the
  // buyer's Stripe charge only — it must never reduce platformFeeCents /
  // processingFeeEstimateCents below, which stay computed on the full price.
  threadCashToken: text('thread_cash_token'),
  threadCashDiscountCents: integer('thread_cash_discount_cents').notNull().default(0),
  // Money decisions fixed when the Stripe session was created.
  chargeModel: text('charge_model'),        // 'destination' | 'held'
  dropId: uuid('drop_id'),                  // server-derived from the products
  platformFeeCents: integer('platform_fee_cents'),
  // Commission rate (bps) from the seller's plan, fixed at checkout creation.
  platformFeeBps: integer('platform_fee_bps'),
  processingFeeEstimateCents: integer('processing_fee_estimate_cents'),
  // One-page checkout (in-app PaymentIntent, chargeModel 'transfer'): this
  // seller group's share of the cart's single PaymentIntent, fixed when the
  // intent was created. The paid webhook builds the order from these instead
  // of a Stripe Checkout Session's totals. NULL for hosted-Checkout rows.
  amountTotalCents: integer('amount_total_cents'),
  // Brandthread-funded first-order discount taken off this group's
  // amountTotalCents (migration 271). Never part of the fee basis.
  firstOrderDiscountCents: integer('first_order_discount_cents').notNull().default(0),
  shippingCents: integer('shipping_cents'),
  taxCents: integer('tax_cents'),
  // Live stream this seller group was bought from (migration 304), validated
  // when the checkout was created and again by the paid webhook before it is
  // copied onto the order (lib/liveAttribution.ts).
  sourceLiveStreamId: uuid('source_live_stream_id'),
  // DDP duties & import taxes for this group (migration 625); part of amountTotalCents.
  dutiesCents: integer('duties_cents').notNull().default(0),
  dutiesQuoteId: text('duties_quote_id'),
  stripeTaxCalculationId: text('stripe_tax_calculation_id'),
  stripeTaxRecordedAt: timestamp('stripe_tax_recorded_at', { withTimezone: true }),
  /** Account that owns the immutable calculation; legacy rows stay seller-owned. */
  stripeTaxLiability: text('stripe_tax_liability').notNull().default('seller'),
  stripePaymentIntentId: text('stripe_payment_intent_id'),
  // The buyer's tip for this seller group (migration 117); included in
  // amountTotalCents and paid out to the seller with the order.
  tipCents: integer('tip_cents').notNull().default(0),
  // Post-purchase offer checkout: the order it adds to (migration 121).
  upsellOfOrderId: uuid('upsell_of_order_id'),
  // Bundle savings decided when this checkout was priced (migration 301).
  bundleDiscountCents: integer('bundle_discount_cents').notNull().default(0),
  bundleLines: jsonb('bundle_lines').$type<OrderBundleLine[]>().notNull().default([]),
  // NULL = online checkout; 'popup' = a pending in-person Pop-up mode sale
  // (no buyer identity; the seller rang it up). Migration 274.
  source: text('source'),
  // "Gift this" (migration 534): copied onto every order this session creates.
  isGift: boolean('is_gift').notNull().default(false),
  giftTo: text('gift_to'),
  giftFrom: text('gift_from'),
  giftMessage: text('gift_message'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => ({
  paymentIntentIdx: index('checkout_sessions_payment_intent_idx').on(t.stripePaymentIntentId),
}));

// ─── Stock reservations ───────────────────────────────────────────────────────
// One-page checkout reserves stock when the PaymentIntent is created, with a
// single conditional UPDATE per variant (stock = stock - n WHERE stock >= n),
// so two buyers can never both pay for the last unit. A reservation is
// committed by the paid webhook (the order then skips its own decrement) or
// released (stock added back) on payment failure, cancel, or expiry.
export const stockReservations = pgTable('stock_reservations', {
  id:                uuid('id').primaryKey().defaultRandom(),
  checkoutSessionId: uuid('checkout_session_id').notNull(),
  variantId:         uuid('variant_id').notNull(),
  quantity:          integer('quantity').notNull(),
  /** 'held' | 'committed' | 'released' */
  status:            text('status').notNull().default('held'),
  stripePaymentIntentId: text('stripe_payment_intent_id'),
  expiresAt:         timestamp('expires_at').notNull(),
  createdAt:         timestamp('created_at').defaultNow().notNull(),
  updatedAt:         timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  checkoutIdx: index('stock_reservations_checkout_idx').on(t.checkoutSessionId),
  statusExpiresIdx: index('stock_reservations_status_expires_idx').on(t.status, t.expiresAt),
}));

// ─── Buyer address book ─────────────────────────────────────────────────────
// Addresses belong to the Clerk buyer ID, never to a caller supplied user ID.
// The partial unique index is also created in the SQL migration, since Drizzle's
// schema DSL does not express a partial unique predicate consistently here.
export const buyerAddresses = pgTable('buyer_addresses', {
  id:            uuid('id').primaryKey().defaultRandom(),
  buyerId:       text('buyer_id').notNull(),
  label:         text('label').notNull().default('Shipping'),
  recipientName: text('recipient_name').notNull(),
  street:        text('street').notNull(),
  line2:         text('line2'),
  city:          text('city').notNull(),
  state:         text('state').notNull(),
  postalCode:    text('postal_code').notNull(),
  country:       text('country').notNull().default('US'),
  phone:         text('phone'),
  isDefault:     boolean('is_default').notNull().default(false),
  createdAt:     timestamp('created_at').defaultNow().notNull(),
  updatedAt:     timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  buyerListIdx: index('buyer_addresses_buyer_list_idx').on(table.buyerId, table.isDefault, table.createdAt),
}));

// ─── Klaviyo Integration ────────────────────────────────────────────────────────

export const klaviyoIntegrations = pgTable('klaviyo_integrations', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: text('owner_id').notNull().unique(), // Clerk user ID of brand owner
  apiKey: text('api_key').notNull(), // Klaviyo Private API Key
  accountId: text('account_id'),
  companyName: text('company_name'),
  emailSubscriberCount: integer('email_subscriber_count').notNull().default(0),
  smsSubscriberCount: integer('sms_subscriber_count').notNull().default(0),
  listCount: integer('list_count').notNull().default(0),
  lastSyncedAt: timestamp('last_synced_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// ─── Push Tokens (Expo push notification device registration) ─────────────────

export const pushTokens = pgTable('push_tokens', {
  id:        uuid('id').primaryKey().defaultRandom(),
  userId:    text('user_id').notNull(),
  // Unique per (token, user) — one device can carry several signed-in accounts (migration 281).
  token:     text('token').notNull(),
  platform:  text('platform').notNull().default('unknown'), // 'ios' | 'android' | 'web'
  // Set false when Expo's push receipt API reports DeviceNotRegistered (app
  // uninstalled, token revoked). Inactive tokens are excluded from sends but
  // kept for audit/debugging rather than deleted outright.
  isActive:      boolean('is_active').notNull().default(true),
  lastSeenAt:    timestamp('last_seen_at').defaultNow().notNull(),
  deactivatedAt: timestamp('deactivated_at'),
  deactivatedReason: text('deactivated_reason'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  tokenUserUnique: uniqueIndex('push_tokens_token_user_unique').on(table.token, table.userId),
  tokenIdx: index('push_tokens_token_idx').on(table.token),
}));

// ─── Seller Quote Requests (seller → manufacturer quote/sample requests) ───────

export const sellerQuoteRequests = pgTable('seller_quote_requests', {
  // Keep the original text-backed UUID contract so Publish never needs an
  // unsupported implicit text-to-uuid conversion of existing quote IDs.
  id:               text('id').primaryKey().default(sql`gen_random_uuid()::text`),
  sellerId:         text('seller_id').notNull(),
  manufacturerId:   uuid('manufacturer_id').notNull().references(() => manufacturers.id, { onDelete: 'cascade' }),
  // Set when this quote request was fanned out from a broadcast RFQ
  // (seller_rfqs); null for a direct 1:1 quote/sample request.
  rfqId:            uuid('rfq_id').references(() => sellerRfqs.id, { onDelete: 'set null' }),
  // 'quote' | 'sample'
  type:             text('type').notNull().default('quote'),
  productName:      text('product_name').notNull(),
  productType:      text('product_type').notNull().default('apparel'),
  quantity:         integer('quantity'),
  colorways:        text('colorways'),
  details:          text('details'),
  // 'submitted' | 'quoted' | 'accepted' | 'declined' | 'cancelled'
  status:           text('status').notNull().default('submitted'),
  quotedPriceCents: integer('quoted_price_cents'),
  quotedTurnaround: text('quoted_turnaround'),
  quoteValidUntil:  timestamp('quote_valid_until'),
  counteroffer:     json('counteroffer').$type<{
    desiredUnitPriceCents?: number;
    desiredMoq?: number;
    desiredProductionDays?: number;
    desiredPaymentTerms?: string;
    notes?: string;
    status: 'pending' | 'accepted' | 'declined';
    createdAt: string;
  }>(),
  notes:            text('notes'),
  createdAt:        timestamp('created_at').defaultNow().notNull(),
  updatedAt:        timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  manufacturerIdx: index('seller_quote_requests_mfr_idx').on(table.manufacturerId),
  sellerIdx: index('seller_quote_requests_seller_idx').on(table.sellerId),
  rfqIdx: index('seller_quote_requests_rfq_idx').on(table.rfqId),
}));

// ─── Relations ────────────────────────────────────────────────────────────────

export const productsRelations = relations(products, ({ many }) => ({
  variants: many(productVariants),
}));

export const productVariantsRelations = relations(productVariants, ({ one, many }) => ({
  product: one(products, { fields: [productVariants.productId], references: [products.id] }),
  orderItems: many(orderItems),
}));

export const shopifyImportJobs = pgTable('shopify_import_jobs', {
  id:              uuid('id').primaryKey().defaultRandom(),
  ownerId:         text('owner_id').notNull(),
  sourceUrl:       text('source_url').notNull(),
  status:          text('status').notNull().default('queued'),
  stage:           text('stage').notNull().default('validating'),
  importedCount:   integer('imported_count').notNull().default(0),
  failedCount:     integer('failed_count').notNull().default(0),
  nextCursor:      text('next_cursor'),
  hasMore:         boolean('has_more').notNull().default(false),
  sourceStoreName: text('source_store_name'),
  errorCode:       text('error_code'),
  errorMessage:    text('error_message'),
  createdAt:       timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt:       timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  ownerCreatedIdx: index('shopify_import_jobs_owner_created_idx').on(table.ownerId, table.createdAt),
}));
export const customersRelations = relations(customers, ({ many }) => ({
  orders: many(orders),
}));

export const dropsRelations = relations(drops, ({ many }) => ({
  orders: many(orders),
}));

export const ordersRelations = relations(orders, ({ one, many }) => ({
  customer: one(customers, { fields: [orders.customerId], references: [customers.id] }),
  drop: one(drops, { fields: [orders.dropId], references: [drops.id] }),
  items: many(orderItems),
}));

export const orderItemsRelations = relations(orderItems, ({ one }) => ({
  order: one(orders, { fields: [orderItems.orderId], references: [orders.id] }),
  variant: one(productVariants, { fields: [orderItems.variantId], references: [productVariants.id] }),
}));

export const postsRelations = relations(posts, ({ many }) => ({
  interactions: many(interactions),
}));

export const interactionsRelations = relations(interactions, ({ one }) => ({
  post: one(posts, { fields: [interactions.postId], references: [posts.id] }),
}));

// ─── Referrals (invite attribution; one inviter per invitee) ─────────────────

export const referrals = pgTable('referrals', {
  id:         uuid('id').primaryKey().defaultRandom(),
  inviterId:  text('inviter_id').notNull(),         // Clerk userId who shared the code
  inviteeId:  text('invitee_id').notNull().unique(), // Clerk userId of the new user
  inviteCode: text('invite_code').notNull(),         // the code that was used
  joinedAt:   timestamp('joined_at').defaultNow().notNull(),
  // Migration 119: reward lifecycle. pending -> qualified (first qualifying paid
  // order) -> rewarded (inviter cash credited) | capped (inviter hit the cap).
  status:              text('status').notNull().default('pending'),
  qualifiedAt:         timestamp('qualified_at', { withTimezone: true }),
  qualifyingOrderId:   text('qualifying_order_id'),
  inviteeRewardCents:  integer('invitee_reward_cents').notNull().default(0),
  inviterRewardCents:  integer('inviter_reward_cents').notNull().default(0),
  inviteeRewardEntryId: uuid('invitee_reward_entry_id'),
  inviterRewardEntryId: uuid('inviter_reward_entry_id'),
  rewardedAt:          timestamp('rewarded_at', { withTimezone: true }),
  source:              text('source').notNull().default('code'), // 'code' | 'link'
});

// ─── Blocks (server-side enforcement; replaces local AsyncStorage blocks) ─────

export const blocks = pgTable('blocks', {
  blockerId:  text('blocker_id').notNull(),
  blockedId:  text('blocked_id').notNull(),
  createdAt:  timestamp('created_at').defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.blockerId, t.blockedId] }),
  blockedIdx: index('blocks_blocked_id_idx').on(t.blockedId),
}));

// ─── Conversations & Messages (buyer ↔ seller DM) ────────────────────────────

export const userMutes = pgTable('user_mutes', {
  muterId: text('muter_id').notNull(),
  mutedId: text('muted_id').notNull(),
  mutePosts: boolean('mute_posts').notNull().default(true),
  muteStories: boolean('mute_stories').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.muterId, t.mutedId] }) }));

export const userRestrictions = pgTable('user_restrictions', {
  restrictorId: text('restrictor_id').notNull(),
  restrictedId: text('restricted_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.restrictorId, t.restrictedId] }),
  restrictedIdx: index('user_restrictions_restricted_id_idx').on(t.restrictedId),
}));

export const conversations = pgTable('conversations', {
  id:                 uuid('id').primaryKey().defaultRandom(),
  type:               text('type').notNull().default('buyer_to_seller'),
  lastMessage:        text('last_message'),
  lastMessageAt:      timestamp('last_message_at'),
  // Follow-based message requests (buyer_to_buyer only)
  isRequest:          boolean('is_request').notNull().default(false),
  requestedBy:        text('requested_by'),  // Clerk userId of the sender awaiting acceptance
  contextOrderId:     text('context_order_id'),
  contextOrderNumber: text('context_order_number'),
  contextOrderStatus: text('context_order_status'),
  contextProductId:   text('context_product_id'),
  contextProductName: text('context_product_name'),
  contextSellerName:  text('context_seller_name'),
  moderationStatus:   text('moderation_status').notNull().default('clear'),
  moderationReason:   text('moderation_reason'),
  reportedAt:         timestamp('reported_at', { withTimezone: true }),
  reportCount:        integer('report_count').notNull().default(0),
  deletedAt:          timestamp('deleted_at', { withTimezone: true }),
  retentionUntil:     timestamp('retention_until', { withTimezone: true }),
  // Brandthread Agent only: set while a reply is being generated so the
  // client can show a "typing…" row (polled, not push-based — see
  // brandthreadAgent.ts). Cleared (set to null / left in the past) once the
  // reply is sent or generation fails.
  agentTypingUntil:   timestamp('agent_typing_until', { withTimezone: true }),
  // Brandthread Agent only: last time a *proactive* (not user-initiated)
  // nudge was sent in this conversation — gates the "at most one nudge every
  // few days" anti-spam rule in brandthreadAgent.ts.
  agentLastNudgeAt:   timestamp('agent_last_nudge_at', { withTimezone: true }),
  // Chat details (DM flows PR 2): per-viewer nicknames for the other
  // participant(s) in this conversation, keyed by "<viewerUserId>:<targetUserId>".
  // A jsonb map here (instead of a join table) keeps a 1:1 DM's nickname a
  // single cheap read/write and still scales to a future group chat.
  nicknames:          json('nicknames').$type<Record<string, string>>().notNull().default({}),
  // Chat details (DM flows PR 3): a conversation-level property, applies to
  // both participants identically — never per-user. Null = the app's
  // default monochrome look; a set id names one of the catalog themes in
  // mobile's lib/conversationThemes.ts.
  themeId:            text('theme_id'),
  // Chat details (DM flows PR 3): also conversation-level, both
  // participants see the same on/off state.
  disappearingEnabled: boolean('disappearing_enabled').notNull().default(false),
  createdAt:          timestamp('created_at').defaultNow().notNull(),
  updatedAt:          timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  updatedAtIdx:  index('conversations_updated_at_idx').on(table.updatedAt),
  moderationIdx: index('conversations_moderation_review_idx').on(table.moderationStatus, table.reportedAt),
  retentionIdx: index('conversations_retention_idx').on(table.retentionUntil),
}));

export const conversationParticipants = pgTable('conversation_participants', {
  conversationId: uuid('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  userId:         text('user_id').notNull(),
  name:           text('name').notNull().default(''),
  handle:         text('handle').notNull().default(''),
  initials:       text('initials').notNull().default(''),
  color:          text('color').notNull().default('#8B5CF6'),
  accountType:    text('account_type').notNull().default('buyer'),
  unreadCount:    integer('unread_count').notNull().default(0),
  lastReadAt:     timestamp('last_read_at'),
  isMuted:        boolean('is_muted').notNull().default(false),
  // Chat details (DM flows PR 2) mute: null = not muted; a timestamp = muted
  // until then (a far-future sentinel represents "Until I turn it back on").
  // Per-membership, like unreadCount/lastReadAt above, since mute is a
  // setting the viewer chose for their own copy of this conversation.
  mutedUntil:     timestamp('muted_until'),
  // Inbox swipe-row > Pin (item 62): null = not pinned, a timestamp = when
  // this viewer pinned it. Per-membership, exactly like mutedUntil above —
  // pinning is personal, each side of a conversation can pin/unpin
  // independently. The value itself is only used as a presence flag today
  // (pinned vs not); it's a timestamp rather than a boolean so a future
  // "most-recently-pinned first" ordering has something to sort by for free.
  pinnedAt:       timestamp('pinned_at'),
  // Real-time "X is typing…" (migration 102): set a few seconds into the
  // future while THIS participant is actively composing in the conversation,
  // cleared (null) on send/blur/timeout. Per-membership, like unreadCount/
  // mutedUntil/pinnedAt above — every participant's own typing state is
  // independent. Polled, same as agentTypingUntil on `conversations` (no
  // websocket layer exists for DMs yet).
  typingUntil:    timestamp('typing_until', { withTimezone: true }),
  // Migration 131 — per-viewer Archive / Delete-for-me (each side's own copy).
  archivedAt:       timestamp('archived_at', { withTimezone: true }),
  hiddenAt:         timestamp('hidden_at', { withTimezone: true }),
  historyClearedAt: timestamp('history_cleared_at', { withTimezone: true }),
  joinedAt:       timestamp('joined_at').defaultNow().notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.conversationId, table.userId] }),
  userUnreadIdx: index('conversation_participants_unread_idx').on(table.userId, table.unreadCount, table.lastReadAt),
}));

// ─── Account mutes (migration 131) ───────────────────────────────────────────
// Instagram-style "Mute": the muted account isn't told; their posts leave my
// Following feed, their stories leave my tray, and their DMs stop notifying me.
export const accountMutes = pgTable('account_mutes', {
  userId:       text('user_id').notNull(),
  mutedUserId:  text('muted_user_id').notNull(),
  mutePosts:    boolean('mute_posts').notNull().default(true),
  muteStories:  boolean('mute_stories').notNull().default(true),
  muteMessages: boolean('mute_messages').notNull().default(true),
  createdAt:    timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.userId, table.mutedUserId] }),
  userIdx: index('account_mutes_user_idx').on(table.userId, table.createdAt),
}));

export const messages = pgTable('messages', {
  id:             uuid('id').primaryKey().defaultRandom(),
  conversationId: uuid('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  senderId:       text('sender_id').notNull(),
  senderName:     text('sender_name').notNull().default(''),
  senderInitials: text('sender_initials').notNull().default(''),
  senderColor:    text('sender_color').notNull().default('#8B5CF6'),
  body:           text('body').notNull(),
  attachment:     json('attachment'),
  attachments:    json('attachments').$type<unknown[]>().notNull().default([]),
  replyToId:      uuid('reply_to_id'),
  status:         text('status').notNull().default('sent'),
  deliveredAt:    timestamp('delivered_at', { withTimezone: true }),
  readAt:         timestamp('read_at', { withTimezone: true }),
  moderationStatus: text('moderation_status').notNull().default('clear'),
  moderationReason: text('moderation_reason'),
  reportedAt:     timestamp('reported_at', { withTimezone: true }),
  deletedAt:      timestamp('deleted_at', { withTimezone: true }),
  deletedBy:      text('deleted_by'),
  retentionUntil: timestamp('retention_until', { withTimezone: true }),
  // Disappearing messages (DM flows PR 3): set once this message has been
  // read AND its conversation has disappearing messages on — 24h from the
  // read time, matching Instagram's own copy. An opportunistic sweep in the
  // messages routes hard-deletes anything past this, in place of a cron job.
  disappearAt:    timestamp('disappear_at', { withTimezone: true }),
  // True for seller away auto-replies (migration 142).
  isAutomated:    boolean('is_automated').notNull().default(false),
  // Client-generated id for an outgoing message (migration 263). A send that
  // is retried after a dropped connection (the mobile offline outbox) carries
  // the same id, so the server returns the already-stored row instead of
  // inserting a duplicate. Null for sends that don't supply one.
  clientMessageId: text('client_message_id'),
  createdAt:      timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  conversationOrderIdx: index('messages_conversation_order_idx').on(table.conversationId, table.createdAt),
  clientMessageIdx:     uniqueIndex('messages_client_message_id_uniq')
    .on(table.conversationId, table.senderId, table.clientMessageId)
    .where(sql`${table.clientMessageId} IS NOT NULL`),
  readWorkIdx:          index('messages_read_work_idx').on(table.conversationId, table.readAt, table.createdAt),
  moderationIdx:        index('messages_moderation_review_idx').on(table.moderationStatus, table.reportedAt),
  retentionIdx:         index('messages_retention_idx').on(table.retentionUntil),
}));

export const messageReports = pgTable('message_reports', {
  id:          uuid('id').primaryKey().defaultRandom(),
  messageId:   uuid('message_id').notNull().references(() => messages.id, { onDelete: 'cascade' }),
  reporterId:  text('reporter_id').notNull(),
  reason:      text('reason').notNull(),
  description: text('description'),
  status:      text('status').notNull().default('pending'),
  reviewedAt:  timestamp('reviewed_at', { withTimezone: true }),
  createdAt:   timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  reporterUnique: unique('message_reports_message_reporter_unique').on(table.messageId, table.reporterId),
  reviewIdx:  index('message_reports_review_idx').on(table.status, table.createdAt),
  messageIdx: index('message_reports_message_idx').on(table.messageId, table.createdAt),
}));

// ─── Message reactions ─────────────────────────────────────────────────────────
// A small fixed reaction bar (no free-form emoji picker). One active reaction
// per user per message — re-reacting replaces the previous one via the unique
// constraint below.
export const messageReactions = pgTable('message_reactions', {
  id:           uuid('id').primaryKey().defaultRandom(),
  messageId:    uuid('message_id').notNull().references(() => messages.id, { onDelete: 'cascade' }),
  userId:       text('user_id').notNull(),
  // 'like' | 'love' | 'haha' | 'wow' | 'sad' | 'fire'
  reactionType: text('reaction_type').notNull(),
  createdAt:    timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  messageUserUnique: unique('message_reactions_message_user_unique').on(table.messageId, table.userId),
  messageIdx:        index('message_reactions_message_idx').on(table.messageId),
}));

// ─── Brandthread Agent welcome conversation (idempotency ledger) ──────────────
// One row per real user, created exactly once the first time the welcome
// conversation is created (onboarding completion, or the one-time backfill
// for pre-existing users). The `userId` primary key is what makes both the
// onboarding hook and the backfill script idempotent under concurrency: a
// second attempt hits `onConflictDoNothing()` and does nothing, instead of a
// race between two lookups on `conversation_participants`.
export const agentConversations = pgTable('agent_conversations', {
  userId:         text('user_id').primaryKey(),
  conversationId: uuid('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  accountType:    text('account_type').notNull(),
  welcomeSentAt:  timestamp('welcome_sent_at', { withTimezone: true }),
  createdAt:      timestamp('created_at').defaultNow().notNull(),
});

// ─── Saved collections (buyer boards, à la Pinterest) ─────────────────────────

export const savedCollections = pgTable('saved_collections', {
  id:            uuid('id').primaryKey().defaultRandom(),
  userId:        text('user_id').notNull(),
  name:          text('name').notNull(),
  // Explicit override; when null the cover is auto-picked (most-recent item) client-side.
  coverImageUrl: text('cover_image_url'),
  isPublic:      boolean('is_public').notNull().default(false),
  sortOrder:     integer('sort_order').notNull().default(0),
  createdAt:     timestamp('created_at').defaultNow().notNull(),
  updatedAt:     timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  userIdx: index('saved_collections_user_id_idx').on(table.userId, table.sortOrder),
}));

// One row per saved-product alert fan-out (back in stock / price drop) and
// how many buyers it reached — the seller's reach counts (migration 302).
export const productSaveAlertRuns = pgTable('product_save_alert_runs', {
  id:             uuid('id').primaryKey().defaultRandom(),
  productId:      uuid('product_id').notNull(),
  ownerId:        text('owner_id').notNull(),
  kind:           text('kind').notNull(), // 'back_in_stock' | 'price_drop'
  recipientCount: integer('recipient_count').notNull().default(0),
  priceCents:     integer('price_cents'),
  createdAt:      timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  productIdx: index('product_save_alert_runs_product_idx').on(table.productId, table.kind, table.createdAt),
}));
// ─── Product price history ────────────────────────────────────────────────────
// One row per change of a product's lowest variant price. Written only by the
// product_variants trigger in migration 271; read by the product page chart.
export const productPriceHistory = pgTable('product_price_history', {
  id:         bigserial('id', { mode: 'number' }).primaryKey(),
  productId:  uuid('product_id').notNull().references(() => products.id, { onDelete: 'cascade' }),
  priceCents: integer('price_cents').notNull(),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  productRecordedIdx: index('product_price_history_product_recorded_idx').on(table.productId, table.recordedAt),
}));

// ─── Saved / wishlisted items ─────────────────────────────────────────────────

export const savedItems = pgTable('saved_items', {
  id:           uuid('id').primaryKey().defaultRandom(),
  userId:       text('user_id').notNull(),
  itemType:     text('item_type').notNull().default('product'),
  targetId:     text('target_id').notNull(),
  title:        text('title').notNull().default(''),
  subtitle:     text('subtitle'),
  accentColor:  text('accent_color'),
  // Nullable — items can live loose in "All" without belonging to a board.
  collectionId: uuid('collection_id').references(() => savedCollections.id, { onDelete: 'set null' }),
  // ── Price / stock tracking (product items only) ─────────────────────────
  // Snapshot of the lowest variant price at save time — the "old price" a
  // price-drop badge strikes through. Never mutated after save.
  savedPriceCents:      integer('saved_price_cents'),
  // Guards re-notifying for the same drop; updated each time a lower price fires a push.
  lastNotifiedPriceCents: integer('last_notified_price_cents'),
  // True once the tracking job has observed zero stock — flips back to false
  // (and fires a "back in stock" push) the next time stock is seen again.
  wasOutOfStock: boolean('was_out_of_stock').notNull().default(false),
  // When the back-in-stock transition last fired — badge shows for a window after this.
  backInStockAt: timestamp('back_in_stock_at'),
  notifyOnPriceDrop:  boolean('notify_on_price_drop').notNull().default(false),
  // Per-item back-in-stock opt-out (migration 302). Off => no Activity row, no push.
  notifyOnBackInStock: boolean('notify_on_back_in_stock').notNull().default(true),
  // Last back-in-stock alert sent to this saver — cooldown guard (lib/savedProductAlerts.ts).
  backInStockNotifiedAt: timestamp('back_in_stock_notified_at'),
  // Saved items alerts dedupe (migration 270): when this buyer was last sent a
  // restock / price-drop alert for this product. At most one of each per 48h.
  restockAlertedAt:   timestamp('restock_alerted_at', { withTimezone: true }),
  priceDropAlertedAt: timestamp('price_drop_alerted_at', { withTimezone: true }),
  createdAt:    timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  productTargetIdx: index('saved_items_product_target_idx').on(table.targetId)
    .where(sql`${table.itemType} = 'product'`),
  collectionIdx: index('saved_items_collection_id_idx').on(table.collectionId),
  // Saved items alerts fan out by product (migration 270).
  targetIdx: index('saved_items_target_id_idx').on(table.targetId),
  userTargetUnique: unique('saved_items_user_id_target_id_key').on(table.userId, table.targetId),
  typeCreatedAtIndex: index('saved_items_type_created_at_idx').on(table.itemType, table.createdAt),
}));

// ─── First-run tips (per-account "seen" tracking) ─────────────────────────────
// One row per (user, tip) once that tip has been shown and dismissed — source
// of truth so reinstalling the app or switching devices never replays a tip
// the account already saw. See artifacts/mobile/lib/firstRunTips for the
// client-side local cache + reconcile logic and
// artifacts/api-server/src/routes/first-run-tips.ts for the API surface.
export const firstRunTipsSeen = pgTable('first_run_tips_seen', {
  id:      uuid('id').primaryKey().defaultRandom(),
  userId:  text('user_id').notNull(),
  tipId:   text('tip_id').notNull(),
  seenAt:  timestamp('seen_at').defaultNow().notNull(),
}, (table) => ({
  userTipUnique: uniqueIndex('first_run_tips_seen_user_tip_unique').on(table.userId, table.tipId),
  userIdIdx:     index('first_run_tips_seen_user_id_idx').on(table.userId),
}));

// "Skip all tips" — a single global per-account setting that suppresses
// every future first-run tip once set. A separate one-row-per-user table
// (rather than a column on `users`) keeps this additive and self-contained.
export const firstRunTipsSettings = pgTable('first_run_tips_settings', {
  userId:    text('user_id').primaryKey(),
  skipAll:   boolean('skip_all').notNull().default(false),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// ─── Recently viewed products ──────────────────────────────────────────────────
// One row per (buyer, product); viewing again bumps viewedAt via upsert
// rather than creating a duplicate.
export const recentlyViewedProducts = pgTable('recently_viewed_products', {
  id:        uuid('id').primaryKey().defaultRandom(),
  userId:    text('user_id').notNull(),
  productId: uuid('product_id').notNull().references(() => products.id, { onDelete: 'cascade' }),
  viewedAt:  timestamp('viewed_at').defaultNow().notNull(),
}, (table) => ({
  userProductUnique: uniqueIndex('recently_viewed_products_user_product_unique').on(table.userId, table.productId),
  userViewedIdx: index('recently_viewed_products_user_viewed_idx').on(table.userId, table.viewedAt),
}));

// ─── Server-side cart (full-replace sync model) ───────────────────────────────

export const cartItems = pgTable('cart_items', {
  id:                    uuid('id').primaryKey().defaultRandom(),
  userId:                text('user_id').notNull(),
  variantId:             text('variant_id').notNull(),
  savedForLater:         boolean('saved_for_later').notNull().default(false),
  itemData:              json('item_data').notNull().default({}),
  updatedAt:             timestamp('updated_at').defaultNow().notNull(),
  notifiedAbandonedAt:   timestamp('notified_abandoned_at'),
  pushRemindedAt:        timestamp('push_reminded_at'),
});

// ─── In-app notification feed ─────────────────────────────────────────────────

export const notificationsFeed = pgTable('notifications_feed', {
  id:            uuid('id').primaryKey().defaultRandom(),
  userId:        text('user_id').notNull(),
  category:      text('category').notNull().default('system'),
  type:          text('type').notNull(),
  title:         text('title').notNull(),
  body:          text('body').notNull().default(''),
  isRead:        boolean('is_read').notNull().default(false),
  isMuted:       boolean('is_muted').notNull().default(false),
  actorName:     text('actor_name'),
  actorHandle:   text('actor_handle'),
  actorInitials: text('actor_initials'),
  actorColor:    text('actor_color'),
  targetId:      text('target_id'),
  targetType:    text('target_type'),
  cta:           text('cta'),
  // Clerk user ID of whoever caused the event (liker, commenter, follower,
  // brand). Lets the Activity Center aggregate distinct actors and lets
  // publishers skip repeat like/unlike toggles from the same person.
  actorId:       text('actor_id'),
  // Thumbnail of the related post/product/order. Either an absolute URL or a
  // private `/objects/…` path that the feed route signs at read time.
  targetImageUrl: text('target_image_url'),
  // The specific comment a post_comment / comment_reply / mention row is
  // about (target_id is the post), so a tap lands on that comment
  // (migration 101). Null for every other type and for older rows.
  commentId:     text('comment_id'),
  createdAt:     timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  userCreatedIdx: index('notifications_feed_user_created_idx')
    .on(table.userId, table.createdAt),
  subscriptionPaymentFailureUnique: uniqueIndex('notifications_feed_subscription_payment_failed_unique')
    .on(table.userId, table.type, table.targetId)
    .where(sql`${table.type} = 'subscription_payment_failed' AND ${table.targetId} IS NOT NULL`),
  newOrderReceivedUnique: uniqueIndex('notifications_feed_new_order_received_unique')
    .on(table.userId, table.type, table.targetId)
    .where(sql`${table.type} = 'new_order_received' AND ${table.targetId} IS NOT NULL`),
  subscriptionTrialDayFourUnique: uniqueIndex('notifications_feed_subscription_trial_day_4_unique')
    .on(table.userId, table.type, table.targetId)
    .where(sql`${table.type} = 'subscription_trial_day_4' AND ${table.targetId} IS NOT NULL`),
  // A follower hears about a brand's new product once, even if the seller
  // toggles the listing between draft and active.
  newProductUnique: uniqueIndex('notifications_feed_new_product_unique')
    .on(table.userId, table.type, table.targetId)
    .where(sql`${table.type} = 'new_product' AND ${table.targetId} IS NOT NULL`),
  storyMentionUnique: uniqueIndex('notifications_feed_story_mention_unique')
    .on(table.userId, table.type, table.targetId)
    .where(sql`${table.type} IN ('story_mention', 'story_reshare') AND ${table.targetId} IS NOT NULL`),
  dropLiveUnique: uniqueIndex('notifications_feed_drop_live_unique')
    .on(table.userId, table.type, table.targetId)
    .where(sql`${table.type} = 'drop_live' AND ${table.targetId} IS NOT NULL`),
  liveStartedUnique: uniqueIndex('notifications_feed_live_started_unique')
    .on(table.userId, table.type, table.targetId)
    .where(sql`${table.type} = 'live_started' AND ${table.targetId} IS NOT NULL`),
  // price_drop / back_in_stock have no lifetime unique index: saved items
  // alerts may repeat after 48 hours, deduped on saved_items (migration 270).
  lowStockUnique: uniqueIndex('notifications_feed_low_stock_unique')
    .on(table.userId, table.type, table.targetId)
    .where(sql`${table.type} = 'low_stock' AND ${table.targetId} IS NOT NULL`),
  // Stripe may redeliver a Connect payout webhook; one alert per payout.
  payoutSentUnique: uniqueIndex('notifications_feed_payout_sent_unique')
    .on(table.userId, table.type, table.targetId)
    .where(sql`${table.type} = 'payout_sent' AND ${table.targetId} IS NOT NULL`),
  returnStatusUnique: uniqueIndex('notifications_feed_return_status_unique')
    .on(table.userId, table.type, table.targetId)
    .where(sql`${table.type} IN ('return_approved', 'return_denied', 'return_refunded', 'return_requested') AND ${table.targetId} IS NOT NULL`),
}));

// Immutable delivery-event payloads, committed with the extension/review flag.
export const deliveryNotificationIntents = pgTable('delivery_notification_intents', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'cascade' }),
  eventKey: text('event_key').notNull(),
  userId: text('user_id').notNull(),
  payload: jsonb('payload').$type<{
    userId: string; category: string; pushCategory: 'order'; type: string;
    title: string; body: string; targetId: string; targetType: string;
    receiptPromptedAt?: string;
  }>().notNull(),
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  recipientEventUnique: uniqueIndex('delivery_notification_intents_recipient_event_unique').on(table.eventKey, table.userId),
  pendingIdx: index('delivery_notification_intents_pending_idx').on(table.nextAttemptAt).where(sql`${table.completedAt} IS NULL`),
}));

export const notificationDeliveries = pgTable('notification_deliveries', {
  id:                 uuid('id').primaryKey().defaultRandom(),
  notificationId:     text('notification_id').notNull(),
  userId:             text('user_id').notNull(),
  ownerId:            text('owner_id').notNull(),
  pushToken:          text('push_token').notNull(),
  status:             text('status').notNull().default('queued'), // queued | sent | provider_error
  providerMessageId:  text('provider_message_id'),
  providerStatus:     text('provider_status'),
  providerError:      text('provider_error'),
  queuedAt:           timestamp('queued_at').defaultNow().notNull(),
  sentAt:             timestamp('sent_at'),
  providerResultAt:   timestamp('provider_result_at'),
  // Set once the Expo push *receipt* (not just the send ticket) has been
  // checked via /getReceipts. Distinguishes "ticket accepted" from
  // "device actually reachable" — see reconcilePushReceipts().
  receiptCheckedAt:   timestamp('receipt_checked_at'),
  createdAt:          timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  notificationTokenUnique: uniqueIndex('notification_deliveries_notification_token_idx')
    .on(table.notificationId, table.pushToken),
  userIdx: index('notification_deliveries_user_idx').on(table.userId),
  ownerIdx: index('notification_deliveries_owner_idx').on(table.ownerId),
  notificationIdx: index('notification_deliveries_notification_idx').on(table.notificationId),
}));
export const reviews = pgTable('reviews', {
  id:        uuid('id').primaryKey().defaultRandom(),
  buyerId:   text('buyer_id').notNull(),
  sellerId:  text('seller_id').notNull(),
  orderId:   uuid('order_id').references(() => orders.id, { onDelete: 'set null' }),
  productId: uuid('product_id').references(() => products.id, { onDelete: 'set null' }),
  rating:    integer('rating').notNull(),
  ratingRemovedAt: timestamp('rating_removed_at', { withTimezone: true }),
  body:      text('body'),
  sellerReply:     text('seller_reply'),
  sellerRepliedAt: timestamp('seller_replied_at', { withTimezone: true }),
  /** Private object paths; signed on read (migration 113). */
  photos:          jsonb('photos').$type<string[]>().notNull().default([]),
  sizeBought:      text('size_bought'),
  fitNote:         text('fit_note'),
  fitScale:        integer('fit_scale'),
  /** Optional 1–5 detail ratings (migration 521): how fast it shipped, and whether it matched the listing. */
  shipSpeedRating: integer('ship_speed_rating'),
  accuracyRating:  integer('accuracy_rating'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  orderIdx: index('reviews_order_id_idx').on(table.orderId),
  productIdx: index('reviews_product_id_idx').on(table.productId),
  buyerOrderUnique: uniqueIndex('reviews_buyer_order_unique')
    .on(table.buyerId, table.orderId)
    .where(sql`${table.orderId} IS NOT NULL`),
}));

export const reviewHelpfulVotes = pgTable('review_helpful_votes', {
  reviewId:  uuid('review_id').notNull().references(() => reviews.id, { onDelete: 'cascade' }),
  userId:    text('user_id').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.reviewId, table.userId] }),
  userIdx: index('review_helpful_votes_user_idx').on(table.userId),
}));

// ─── Product Q&A (migration 114) ──────────────────────────────────────────────

export const productQuestions = pgTable('product_questions', {
  id:        uuid('id').primaryKey().defaultRandom(),
  productId: uuid('product_id').notNull().references(() => products.id, { onDelete: 'cascade' }),
  sellerId:  text('seller_id').notNull(),
  askerId:   text('asker_id').notNull(),
  body:      text('body').notNull(),
  status:    text('status').notNull().default('published'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  productIdx: index('product_questions_product_idx').on(table.productId, table.createdAt),
  sellerIdx:  index('product_questions_seller_idx').on(table.sellerId, table.createdAt),
  askerIdx:   index('product_questions_asker_idx').on(table.askerId, table.createdAt),
}));

export const productAnswers = pgTable('product_answers', {
  id:         uuid('id').primaryKey().defaultRandom(),
  questionId: uuid('question_id').notNull().references(() => productQuestions.id, { onDelete: 'cascade' }),
  sellerId:   text('seller_id').notNull(),
  body:       text('body').notNull(),
  createdAt:  timestamp('created_at').defaultNow().notNull(),
  updatedAt:  timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  questionUnique: uniqueIndex('product_answers_question_unique').on(table.questionId),
}));

// ─── Shoppable post tagging ────────────────────────────────────────────────────

export const postTaggedProducts = pgTable('post_tagged_products', {
  id:        uuid('id').primaryKey().defaultRandom(),
  postId:    uuid('post_id').notNull().references(() => posts.id, { onDelete: 'cascade' }),
  productId: uuid('product_id').notNull().references(() => products.id, { onDelete: 'cascade' }),
  position:  integer('position').notNull().default(0),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  postIdx: index('ptp_post_id_idx').on(table.postId),
  productIdx: index('ptp_product_id_idx').on(table.productId),
}));

// ─── People tags ("Tagged" tab) ───────────────────────────────────────────────
// A post author tagging another account. The tagged account's profile "Tagged"
// tab lists these posts. `source_type` leaves room for story tags.
export const messageHidden = pgTable('message_hidden', {
  messageId: uuid('message_id').notNull().references(() => messages.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.messageId, table.userId] }),
  userIdx: index('message_hidden_user_idx').on(table.userId),
}));

export const postUserTags = pgTable('post_user_tags', {
  id:           uuid('id').primaryKey().defaultRandom(),
  postId:       uuid('post_id').notNull().references(() => posts.id, { onDelete: 'cascade' }),
  taggedUserId: text('tagged_user_id').notNull(), // Clerk user ID of the tagged account
  /** 'approved' | 'pending' (tagged account has "Manually approve tags" on; migration 119). */
  status:       text('status').notNull().default('approved'),
  notifiedAt: timestamp('notified_at', { withTimezone: true }),
  createdAt:    timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  taggedIdx: index('post_user_tags_tagged_idx').on(table.taggedUserId, table.createdAt),
  uniq: uniqueIndex('post_user_tags_unique').on(table.postId, table.taggedUserId),
}));

// ─── Buyer saved sizes / preferences ──────────────────────────────────────────
// One row per Clerk user. `sizes` = {tops, bottoms, outerwear, shoes,
// measurements:{heightCm, weightKg, chestCm, waistCm, hipsCm}}. styleInterests
// mirrors users.buyer_style_interests (which stays the source for ranking).
export type BuyerSizesJson = {
  tops?: string; bottoms?: string; outerwear?: string; shoes?: string;
  measurements?: { heightCm?: number; weightKg?: number; chestCm?: number; waistCm?: number; hipsCm?: number };
};
export const buyerPreferences = pgTable('buyer_preferences', {
  userId:            text('user_id').primaryKey(), // Clerk user ID
  sizes:             jsonb('sizes').$type<BuyerSizesJson>().notNull().default({}),
  likedBrandIds:     jsonb('liked_brand_ids').$type<string[]>().notNull().default([]),
  styleInterests:    jsonb('style_interests').$type<string[]>().notNull().default([]),
  surveyCompletedAt: timestamp('survey_completed_at'),
  updatedAt:         timestamp('updated_at').defaultNow().notNull(),
});

// ─── Account settings (follow the account across devices) ────────────────────
// One row per Clerk user. `settings` is a shallow object of allowlisted keys
// (see artifacts/api-server/src/lib/userSettings.ts); PATCH merges key-by-key.
export const userSettings = pgTable('user_settings', {
  userId:    text('user_id').primaryKey(), // Clerk user ID
  settings:  jsonb('settings').$type<Record<string, unknown>>().notNull().default({}),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// ─── Legal acceptance history ────────────────────────────────────────────────
// One row per (account, legal document set version) the person agreed to, at
// sign-up or from the "updated terms" prompt. users.terms_version /
// terms_accepted_at keep the latest agreement; this table keeps the history.

export const legalAcceptances = pgTable('legal_acceptances', {
  id:         uuid('id').primaryKey().defaultRandom(),
  clerkId:    text('clerk_id').notNull(),
  version:    text('version').notNull(),
  source:     text('source').notNull().default('signup'), // 'signup' | 'update_prompt'
  acceptedAt: timestamp('accepted_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  userVersionUnique: uniqueIndex('legal_acceptances_clerk_version_unique').on(table.clerkId, table.version),
}));

// ─── Server-side stories (buyers + sellers, 24 h TTL) ────────────────────────

export const stories = pgTable('stories', {
  id:                uuid('id').primaryKey().defaultRandom(),
  authorId:          text('author_id').notNull(),
  authorName:        text('author_name').notNull(),
  authorHandle:      text('author_handle'),
  authorInitials:    text('author_initials'),
  authorColor:       text('author_color'),
  authorAccountType: text('author_account_type').notNull().default('buyer'),
  media:             json('media').notNull().default([]),  // StoryMedia[]
  repliesDisabled:   boolean('replies_disabled').notNull().default(false),
  privacyVisibility: text('privacy_visibility').notNull().default('public'),
  privacyReplyPerm:  text('privacy_reply_perm').notNull().default('everyone'),
  /** 'visible' | 'held' | 'removed' */
  moderationStatus:  text('moderation_status').notNull().default('visible'),
  moderationReason:  text('moderation_reason'),
  moderatedAt:       timestamp('moderated_at'),
  likesCount:        integer('likes_count').notNull().default(0),
  viewsCount:        integer('views_count').notNull().default(0),
  // Reshare ("Add to your story") of a story that tagged the resharer. Plain
  // columns, no FK: when the original expires or is deleted the reshare keeps
  // its credit and renders "Story unavailable" (migration 110).
  originalStoryId:   uuid('original_story_id'),
  originalAuthorId:  text('original_author_id'),
  createdAt:         timestamp('created_at').defaultNow().notNull(),
  expiresAt:         timestamp('expires_at').notNull(),
}, (t) => ({
  expiresAtIdx: index('stories_expires_at_idx').on(t.expiresAt),
  authorIdx:    index('stories_author_idx').on(t.authorId),
}));

/**
 * One row per (story, tagged person): the @mention sticker's placement plus
 * the tagged person's handling state. `sticker` holds
 * { overlayId, slide, x, y, scale, rotation, style } so a future product-tag
 * sticker can share the same shape. `handledAt` is set when the tagged person
 * reshares or taps "Not now" (migration 110).
 */
export const storyMentions = pgTable('story_mentions', {
  storyId:         uuid('story_id').notNull().references(() => stories.id, { onDelete: 'cascade' }),
  mentionedUserId: text('mentioned_user_id').notNull(),
  taggerId:        text('tagger_id').notNull(),
  sticker:         jsonb('sticker').$type<Record<string, unknown>>().notNull().default({}),
  handledAt:       timestamp('handled_at'),
  handledAction:   text('handled_action'), // 'reshared' | 'dismissed'
  /** 'approved' | 'pending' (tagged account has "Manually approve tags" on; migration 119). */
  status:          text('status').notNull().default('approved'),
  createdAt:       timestamp('created_at').defaultNow().notNull(),
}, (t) => ({
  pk:           primaryKey({ columns: [t.storyId, t.mentionedUserId] }),
  mentionedIdx: index('story_mentions_mentioned_idx').on(t.mentionedUserId, t.createdAt),
}));

export const storyLikes = pgTable('story_likes', {
  storyId:   uuid('story_id').notNull().references(() => stories.id, { onDelete: 'cascade' }),
  userId:    text('user_id').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.storyId, t.userId] }),
}));

export const storyViews = pgTable('story_views', {
  storyId:  uuid('story_id').notNull().references(() => stories.id, { onDelete: 'cascade' }),
  userId:   text('user_id').notNull(),
  viewedAt: timestamp('viewed_at').defaultNow().notNull(),
}, (t) => ({
  pk:      primaryKey({ columns: [t.storyId, t.userId] }),
  userIdx: index('story_views_user_idx').on(t.userId),
}));

// ─── Notes bubble above story avatars (IG "Notes", 24 h TTL) ─────────────────
// Structurally parallel to `stories` above, but one row per author at most —
// a new note replaces the old one (enforced by the unique index on
// authorId), matching Instagram's real "only one active note" behavior.

export const notes = pgTable('notes', {
  id:             uuid('id').primaryKey().defaultRandom(),
  authorId:       text('author_id').notNull(),
  authorName:     text('author_name').notNull(),
  authorHandle:   text('author_handle'),
  authorInitials: text('author_initials'),
  authorColor:    text('author_color'),
  text:           text('text').notNull(),
  // 'followers' (pre-audience default) | 'friends' (followers you follow
  // back) | 'close_friends' — see api-server lib/noteAudience.ts.
  audience:       text('audience').notNull().default('followers'),
  createdAt:      timestamp('created_at').defaultNow().notNull(),
  expiresAt:      timestamp('expires_at').notNull(),
}, (t) => ({
  authorUniqueIdx: uniqueIndex('notes_author_unique_idx').on(t.authorId),
  expiresAtIdx:    index('notes_expires_idx').on(t.expiresAt),
}));

// ─── Buyer-to-buyer follows (social graph) ────────────────────────────────────

export const follows = pgTable('follows', {
  followerId:  text('follower_id').notNull(),   // Clerk user ID of the follower
  followingId: text('following_id').notNull(),  // Clerk user ID of the person being followed
  createdAt:   timestamp('created_at').defaultNow().notNull(),
  // Migration 642: the followed person tapped "Dismiss" on this follower in
  // Connections > Incoming (the follow-back prompt). The follow itself stays.
  followBackDismissedAt: timestamp('follow_back_dismissed_at'),
}, (t) => ({
  pk:           primaryKey({ columns: [t.followerId, t.followingId] }),
  followingIdx: index('follows_following_idx').on(t.followingId),
  createdAtIdx: index('follows_created_at_idx').on(t.createdAt),
  // Migration 431: follower / following lists, newest first.
  followingCreatedIdx: index('follows_following_created_idx').on(t.followingId, t.createdAt.desc().nullsFirst()),
  followerCreatedIdx: index('follows_follower_created_idx').on(t.followerId, t.createdAt.desc().nullsFirst()),
}));

// Pending follow requests to a private account; approval moves the row into follows.
export const followRequests = pgTable('follow_requests', {
  requesterId: text('requester_id').notNull(),
  targetId:    text('target_id').notNull(),
  createdAt:   timestamp('created_at').defaultNow().notNull(),
}, (t) => ({
  pk:        primaryKey({ columns: [t.requesterId, t.targetId] }),
  targetIdx: index('follow_requests_target_idx').on(t.targetId, t.createdAt),
}));

// Opt-in contact-sync lookup (migration 116). One row per (user, kind, hash);
// present only while the user has opted in to "let friends find me".
export const userContactHashes = pgTable('user_contact_hashes', {
  userId:    text('user_id').notNull(),
  kind:      text('kind').$type<'email' | 'phone'>().notNull(),
  hash:      text('hash').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.userId, t.kind, t.hash] }),
  lookupIdx: index('user_contact_hashes_lookup_idx').on(t.kind, t.hash),
}));

// Dismissed "Suggested for you" rows on the Activity tab — the X on a
// suggestion row keeps that person out of future suggestion pages for this
// viewer (they can still find/follow them by search).
export const suggestionDismissals = pgTable('suggestion_dismissals', {
  userId:          text('user_id').notNull(),
  suggestedUserId: text('suggested_user_id').notNull(),
  createdAt:       timestamp('created_at').defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.userId, t.suggestedUserId] }),
}));

// Dismissed "Follow back" prompts (Activity / followers list) — the X on a
// follow-back suggestion keeps that follower from being suggested back to
// this viewer again, across devices (migration 641).
export const followBackDismissals = pgTable('follow_back_dismissals', {
  userId:          text('user_id').notNull(),
  dismissedUserId: text('dismissed_user_id').notNull(),
  createdAt:       timestamp('created_at').defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.userId, t.dismissedUserId] }),
}));

// "See less" on an Activity row (Instagram's "..." menu) — a persisted,
// per-user mute of either a whole notification type ("type:new_follower") or
// a specific actor ("actor:<clerkId>"), stored as one opaque key so a single
// unique index covers both shapes without nullable partial-unique columns.
// The Activity feed query (notifications-feed.ts) and publishNotification()
// both consult this so the preference sticks across devices and future
// events, not just the rows already on screen.
export const activityMutes = pgTable('activity_mutes', {
  userId:    text('user_id').notNull(),
  muteKey:   text('mute_key').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.userId, t.muteKey] }),
}));

// ─── Discount codes ───────────────────────────────────────────────────────────

export const discountCodes = pgTable('discount_codes', {
  id:             text('id').primaryKey().default(''),
  sellerId:       text('seller_id').notNull(),
  code:           text('code').notNull(),
  /** 'percentage' | 'fixed' | 'free_shipping' | 'free_item' */
  type:           text('type').notNull().default('percentage'),
  /** Percentage 0-100, or fixed amount in dollars. Unused for free_shipping/free_item. */
  value:          numeric('value', { precision: 10, scale: 2 }).notNull().default('0'),
  minOrderCents:  integer('min_order_cents').notNull().default(0),
  maxUses:        integer('max_uses'),
  usesCount:      integer('uses_count').notNull().default(0),
  expiresAt:      timestamp('expires_at'),
  /** 'entire_store' | 'specific_products' | 'collections' */
  appliesTo:      text('applies_to').notNull().default('entire_store'),
  /** Product ids the code applies to when appliesTo === 'specific_products' */
  productIds:     jsonb('product_ids').$type<string[]>().notNull().default([]),
  oneUsePerCustomer: boolean('one_use_per_customer').notNull().default(false),
  /** Only buyers with no prior paid order from this seller may use the code. */
  firstOrderOnly: boolean('first_order_only').notNull().default(false),
  /** shopify_import_collections ids the code applies to when appliesTo === 'collections' */
  collectionIds:  jsonb('collection_ids').$type<string[]>().notNull().default([]),
  /** Generalises oneUsePerCustomer: max redemptions per customer (null = unlimited). */
  maxUsesPerCustomer: integer('max_uses_per_customer'),
  /** Minimum number of eligible items in the cart (0 = none). */
  minQuantity:    integer('min_quantity').notNull().default(0),
  startsAt:       timestamp('starts_at'),
  /** IANA zone the seller picked startsAt / expiresAt in (migration 270). NULL = legacy date-only values. */
  scheduleTimeZone: text('schedule_time_zone'),
  active:         boolean('active').notNull().default(true),
  /** Live-only code (migration 122): valid only for this stream, only while it is live. */
  liveStreamId:   uuid('live_stream_id'),
  createdAt:      timestamp('created_at').defaultNow().notNull(),
}, (t) => ({
  sellerIdx: index('discount_codes_seller_idx').on(t.sellerId),
  codeIdx:   index('discount_codes_code_idx').on(t.code),
}));

/** One real redemption of a discount code — enforces one-use-per-customer and audits usage. */
export const discountCodeUses = pgTable('discount_code_uses', {
  id:               uuid('id').primaryKey().defaultRandom(),
  discountCodeId:   text('discount_code_id').notNull(),
  sellerId:         text('seller_id').notNull(),
  /** Buyer clerk id, or "guest:<email>" for guest checkout */
  customerKey:      text('customer_key').notNull(),
  orderId:          uuid('order_id'),
  appliedAmountCents: integer('applied_amount_cents').notNull().default(0),
  usedAt:           timestamp('used_at').defaultNow().notNull(),
}, (t) => ({
  codeIdx: index('discount_code_uses_code_idx').on(t.discountCodeId),
  customerIdx: index('discount_code_uses_customer_idx').on(t.discountCodeId, t.customerKey),
}));

// ─── Returns ──────────────────────────────────────────────────────────────────

export const returns = pgTable('returns', {
  id:                  text('id').primaryKey().default(''),
  orderId:             uuid('order_id').notNull(),
  buyerId:             text('buyer_id').notNull(),
  sellerId:            text('seller_id').notNull(),
  reason:              text('reason').notNull(),
  notes:               text('notes'),
  /**
   * 'refund' | 'exchange' | 'store_credit' | 'replacement' | 'thread_cash'.
   * Approval pays a refund the way the buyer picked: 'refund' → original
   * payment, 'thread_cash' → Thread Cash, 'store_credit' → a store gift card.
   */
  resolutionRequested: text('resolution_requested').notNull().default('refund'),
  /** 'pending' | 'approved' | 'denied' | 'refunded' */
  status:              text('status').notNull().default('pending'),
  stripeRefundId:      text('stripe_refund_id'),
  refundAmountCents:   integer('refund_amount_cents'),
  sellerResponse:      text('seller_response'),
  evidenceUrls:        json('evidence_urls').$type<string[]>().notNull().default([]),
  requestedItems:      json('requested_items').$type<Array<{
    lineItemId?: string;
    productName?: string;
    variantTitle?: string;
    quantity?: number;
    unitPriceCents?: number;
  }>>().notNull().default([]),
  createdAt:           timestamp('created_at').defaultNow().notNull(),
  /** Prepaid return label (migration 241). */
  returnLabelId:         uuid('return_label_id'),
  returnLabelUrl:        text('return_label_url'),
  returnCarrier:         text('return_carrier'),
  returnTrackingNumber:  text('return_tracking_number'),
  returnTrackingStatus:  text('return_tracking_status'),
  /** When true the refund is issued at the carrier's first scan instead of at approval. */
  refundOnScan:          boolean('refund_on_scan').notNull().default(false),
  firstScanAt:           timestamp('first_scan_at'),
  updatedAt:           timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  orderIdx:  index('returns_order_idx').on(t.orderId),
  sellerIdx: index('returns_seller_idx').on(t.sellerId),
  buyerIdx:  index('returns_buyer_idx').on(t.buyerId),
}));

// ─── Shipping rates ────────────────────────────────────────────────────────────

export const shippingRates = pgTable('shipping_rates', {
  id:             text('id').primaryKey().default(''),
  sellerId:       text('seller_id').notNull(),
  name:           text('name').notNull().default('Standard Shipping'),
  /** Base shipping cost in cents; 0 = free */
  flatRateCents:  integer('flat_rate_cents').notNull().default(0),
  /** When order subtotal >= this value, shipping is free; NULL = never auto-free */
  freeAboveCents: integer('free_above_cents'),
  active:         boolean('active').notNull().default(true),
  createdAt:      timestamp('created_at').defaultNow().notNull(),
  updatedAt:      timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  sellerIdx: index('shipping_rates_seller_idx').on(t.sellerId),
}));

// ─── Shipping zones (worldwide shipping settings) ──────────────────────────────
// Supersedes the single flat-rate `shippingRates` table above with per-zone
// rules: domestic / named countries / rest-of-world, each either flat-rate or
// weight-tiered, with its own free-shipping threshold, processing time, and
// an informational carrier/service label (no live rate shopping). This table
// is additive — `shippingRates` is kept for backward compatibility and as the
// fallback when a seller has configured no zones yet.
export const shippingZones = pgTable('shipping_zones', {
  id:       text('id').primaryKey().default(''),
  sellerId: text('seller_id').notNull(),
  name:     text('name').notNull(),
  /** 'domestic' | 'country' | 'rest_of_world'. Exactly one 'rest_of_world' zone
   *  per seller acts as the catch-all; 'domestic' matches the seller's home
   *  country; 'country' matches the ISO-3166 alpha-2 codes in `countries`. */
  zoneType: text('zone_type').notNull().default('country'),
  /** ISO-3166 alpha-2 country codes this zone covers. Empty for 'rest_of_world'
   *  (matches anything not covered by another zone) and for 'domestic' when
   *  falling back to the seller's own country. */
  countries: json('countries').$type<string[]>().notNull().default([]),
  /** 'flat' | 'weight_tiered'. Weight-tiered rates live in shippingZoneWeightTiers. */
  pricingModel:  text('pricing_model').notNull().default('flat'),
  flatRateCents: integer('flat_rate_cents').notNull().default(0),
  /** Order subtotal (cents) at/above which shipping is free in this zone. NULL = never auto-free. */
  freeAboveCents: integer('free_above_cents'),
  /** Business days before the seller ships an order in this zone. */
  processingDays: integer('processing_days').notNull().default(2),
  /** Informational label only, e.g. "USPS Priority", "DHL Express" — not a live carrier integration. */
  carrierLabel: text('carrier_label'),
  /** Whether this zone ships outside the seller's home country at all. Always true for 'domestic'. */
  shipsInternationally: boolean('ships_internationally').notNull().default(true),
  /** 'ddp' (seller/platform prepays duties) | 'dap' (buyer pays duties/customs on delivery). Informational; coordinates with the Taxes settings slice. */
  dutiesHandling: text('duties_handling').notNull().default('dap'),
  active:    boolean('active').notNull().default(true),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  sellerIdx: index('shipping_zones_seller_idx').on(t.sellerId),
  sellerActiveOrderIdx: index('shipping_zones_seller_active_order_idx').on(t.sellerId, t.active, t.sortOrder),
}));

// Weight-based rate brackets for a zone with pricingModel = 'weight_tiered'.
// Tiers are matched by cart weight in grams; a NULL maxWeightGrams means "and up".
export const shippingZoneWeightTiers = pgTable('shipping_zone_weight_tiers', {
  id:             text('id').primaryKey().default(''),
  zoneId:         text('zone_id').notNull().references(() => shippingZones.id, { onDelete: 'cascade' }),
  minWeightGrams: integer('min_weight_grams').notNull().default(0),
  maxWeightGrams: integer('max_weight_grams'),
  rateCents:      integer('rate_cents').notNull(),
  sortOrder:      integer('sort_order').notNull().default(0),
  createdAt:      timestamp('created_at').defaultNow().notNull(),
}, (t) => ({
  zoneIdx: index('shipping_zone_weight_tiers_zone_idx').on(t.zoneId, t.sortOrder),
}));

// ─── Content reports ──────────────────────────────────────────────────────────

export const reports = pgTable('reports', {
  id:          uuid('id').primaryKey().defaultRandom(),
  reporterId:  text('reporter_id').notNull(),
  targetType:  text('target_type').notNull(),  // 'post'|'product'|'profile'|'story'|'message'|'seller'
  targetId:    text('target_id').notNull(),
  targetLabel: text('target_label'),
  reason:      text('reason').notNull(),
  description: text('description'),
  // 'pending' | 'reviewed' | 'actioned' | 'dismissed'
  status:      text('status').notNull().default('pending'),
  /** Clerk ID of the person responsible for the reported content. */
  targetOwnerId:    text('target_owner_id'),
  /** Server-captured snapshot so moderators see what was reported. */
  contentExcerpt:   text('content_excerpt'),
  /** 'user' for member reports, 'auto_filter' for content held by the abuse filter. */
  source:           text('source').notNull().default('user'),
  /** 'dismiss' | 'remove_content' | 'suspend_user' */
  resolutionAction: text('resolution_action'),
  resolutionNote:   text('resolution_note'),
  resolvedBy:       text('resolved_by'),
  resolvedAt:       timestamp('resolved_at', { withTimezone: true }),
  /** Set once by the hourly escalation job (migration 262) when a report waited 12h+. */
  escalatedAt:      timestamp('escalated_at', { withTimezone: true }),
  createdAt:   timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  statusCreatedIdx: index('reports_status_created_idx').on(table.status, table.createdAt),
  targetIdx: index('reports_target_idx').on(table.targetType, table.targetId),
  reporterTargetIdx: index('reports_reporter_target_idx').on(table.reporterId, table.targetType, table.targetId),
}));

// ─── Thread comments (server-side, moderated) ────────────────────────────────

export const postComments = pgTable('post_comments', {
  id:               uuid('id').primaryKey().defaultRandom(),
  postId:           uuid('post_id').notNull().references(() => posts.id, { onDelete: 'cascade' }),
  authorId:         text('author_id').notNull(),
  parentId:         uuid('parent_id'),
  body:             text('body').notNull(),
  // 'visible' | 'held' (hidden until reviewed; author-only) | 'removed'
  moderationStatus: text('moderation_status').notNull().default('visible'),
  moderationReason: text('moderation_reason'),
  moderatedAt:      timestamp('moderated_at', { withTimezone: true }),
  moderatedBy:      text('moderated_by'),
  // Set while the post owner has this top-level comment pinned (migration 116).
  pinnedAt:         timestamp('pinned_at', { withTimezone: true }),
  // Hidden by the post owner's Hidden Words (migration 524): shown only to
  // the person who wrote it, like Instagram's hidden comments.
  hiddenByOwner:    boolean('hidden_by_owner').notNull().default(false),
  createdAt:        timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt:        timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  parentFk: foreignKey({ columns: [table.parentId], foreignColumns: [table.id] }).onDelete('cascade'),
  onePinnedPerPost: uniqueIndex('post_comments_one_pinned_per_post').on(table.postId).where(sql`${table.pinnedAt} IS NOT NULL`),
  postCreatedIdx: index('post_comments_post_created_idx').on(table.postId, table.createdAt),
  authorIdx: index('post_comments_author_idx').on(table.authorId),
}));

export const postCommentLikes = pgTable('post_comment_likes', {
  commentId: uuid('comment_id').notNull().references(() => postComments.id, { onDelete: 'cascade' }),
  userId:    text('user_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.commentId, table.userId] }),
  userIdx: index('post_comment_likes_user_idx').on(table.userId),
}));

// ─── Muted words (per-user feed/comment filter) ──────────────────────────────

export const mutedWords = pgTable('muted_words', {
  userId:    text('user_id').notNull(),
  phrase:    text('phrase').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.userId, table.phrase] }),
}));

// ─── Pre-order reserves (demand signal, no charge) ────────────────────────────

export const productReserves = pgTable('product_reserves', {
  id:         uuid('id').primaryKey().defaultRandom(),
  productId:  uuid('product_id').notNull().references(() => products.id, { onDelete: 'cascade' }),
  userId:     text('user_id').notNull(),
  createdAt:  timestamp('created_at').defaultNow().notNull(),
}, (t) => ({
  uniq: unique().on(t.productId, t.userId),
}));

// ─── Waitlist entries (out-of-stock variant interest) ─────────────────────────

export const waitlistEntries = pgTable('waitlist_entries', {
  id:           uuid('id').primaryKey().defaultRandom(),
  productId:    uuid('product_id').notNull().references(() => products.id, { onDelete: 'cascade' }),
  variantId:    uuid('variant_id'),
  userId:       text('user_id').notNull(),
  sellerId:     text('seller_id').notNull(),
  productName:  text('product_name').notNull().default(''),
  variantLabel: text('variant_label').notNull().default(''),
  notifiedAt:   timestamp('notified_at'),
  createdAt:    timestamp('created_at').defaultNow().notNull(),
}, (t) => ({
  uniq: unique().on(t.productId, t.variantId, t.userId),
  variantIdx: index('waitlist_entries_variant_id').on(t.variantId),
}));

// ─── Product bundles ──────────────────────────────────────────────────────────

export const productBundles = pgTable('product_bundles', {
  id:                uuid('id').primaryKey().defaultRandom(),
  ownerId:           text('owner_id').notNull(),
  name:              text('name').notNull(),
  description:       text('description'),
  bundlePriceCents:  integer('bundle_price_cents').notNull().default(0),
  compareAtCents:    integer('compare_at_cents').notNull().default(0),
  status:            text('status').notNull().default('draft'), // 'draft' | 'active' | 'archived'
  images:            json('images').$type<string[]>().notNull().default([]),
  createdAt:         timestamp('created_at').defaultNow().notNull(),
  updatedAt:         timestamp('updated_at').defaultNow().notNull(),
});

export const bundleItems = pgTable('bundle_items', {
  id:         uuid('id').primaryKey().defaultRandom(),
  bundleId:   uuid('bundle_id').notNull().references(() => productBundles.id, { onDelete: 'cascade' }),
  productId:  uuid('product_id').notNull().references(() => products.id, { onDelete: 'cascade' }),
  variantId:  uuid('variant_id'),
  quantity:   integer('quantity').notNull().default(1),
}, (table) => ({
  bundleIdx: index('bundle_items_bundle_id_idx').on(table.bundleId),
  productIdx: index('bundle_items_product_id_idx').on(table.productId),
  variantIdx: index('bundle_items_variant_id_idx').on(table.variantId),
}));

// ─── Storefronts ─────────────────────────────────────────────────────────────
export const storefronts = pgTable('storefronts', {
  id:            uuid('id').primaryKey().defaultRandom(),
  ownerId:       text('owner_id').notNull().unique(),
  slug:          text('slug').notNull().unique(),
  title:         text('title').notNull().default(''),
  subtitle:      text('subtitle'),
  description:   text('description'),
  status:        text('status').notNull().default('draft'),
  theme:         json('theme').$type<Record<string, unknown>>().notNull().default({}),
  branding:      json('branding').$type<Record<string, unknown>>().notNull().default({}),
  sections:      json('sections').$type<unknown[]>().notNull().default([]),
  seo:           json('seo').$type<Record<string, unknown>>().notNull().default({}),
  socialLinks:   json('social_links').$type<Record<string, unknown>>().notNull().default({}),
  analyticsCode: text('analytics_code'),
  // Store Builder state (migration 270). Shapes are validated in the
  // api-server store route; JSON here so the builder can evolve additively.
  collections:    json('collections').$type<unknown[]>().notNull().default([]),
  pages:          json('pages').$type<unknown[]>().notNull().default([]),
  navigation:     json('navigation').$type<unknown[]>().notNull().default([]),
  storeSettings:  json('store_settings').$type<Record<string, unknown>>().notNull().default({}),
  brandAssets:    json('brand_assets').$type<Record<string, unknown>>().notNull().default({}),
  setupChecklist: json('setup_checklist').$type<Record<string, unknown>>().notNull().default({}),
  onboarding:     json('onboarding').$type<Record<string, unknown>>().notNull().default({}),
  // Migration 272: store policies (seller-settings route) and the salted
  // scrypt hash of the optional storefront password (never the plaintext;
  // never returned to clients — GET /api/store exposes hasStorePassword).
  policies:          json('policies').$type<unknown[]>().notNull().default([]),
  storePasswordHash: text('store_password_hash'),
  publishedAt:          timestamp('published_at'),
  sharePreviewRevokedAt: timestamp('share_preview_revoked_at', { withTimezone: true }),
  // SHA-256 fingerprint of the one currently valid public preview token.
  // The raw bearer token is never stored in the database.
  sharePreviewTokenHash: text('share_preview_token_hash'),
  // Set when the seller claims `slug` as their <slug>.brandthread.app
  // subdomain (PUT /api/store/subdomain). Null = still the auto-assigned slug.
  // Case-insensitive uniqueness: UNIQUE INDEX on lower(slug), migration 270.
  subdomainClaimedAt: timestamp('subdomain_claimed_at', { withTimezone: true }),
  createdAt:     timestamp('created_at').defaultNow().notNull(),
  updatedAt:     timestamp('updated_at').defaultNow().notNull(),
});

export const storefrontSlugAliases = pgTable('storefront_slug_aliases', {
  slug: text('slug').primaryKey(),
  storefrontId: uuid('storefront_id').notNull().references(() => storefronts.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
}, (table) => ({
  storeIdx: index('storefront_slug_aliases_store_idx').on(table.storefrontId),
  expiryIdx: index('storefront_slug_aliases_expiry_idx').on(table.expiresAt),
}));

export const storefrontVersions = pgTable('storefront_versions', {
  id:           uuid('id').primaryKey().defaultRandom(),
  storefrontId: uuid('storefront_id').notNull().references(() => storefronts.id, { onDelete: 'cascade' }),
  label:        text('label').notNull().default(''),
  snapshot:     json('snapshot').$type<Record<string, unknown>>().notNull().default({}),
  createdBy:    text('created_by').notNull(),
  createdAt:    timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  storefrontIdx: index('storefront_versions_storefront_id_idx').on(table.storefrontId),
}));

// ─── Design Studio cloud projects ────────────────────────────────────────────
export const designStudioProjects = pgTable('design_studio_projects', {
  id:        text('id').primaryKey(),
  ownerId:   text('owner_id').notNull(),
  snapshot:  json('snapshot').$type<Record<string, unknown>>().notNull().default({}),
  revision:  integer('revision').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  ownerIdx: index('design_studio_projects_owner_id_idx').on(table.ownerId),
  idOwnerUnique: unique('design_studio_projects_id_owner_unique').on(table.id, table.ownerId),
}));

export const designStudioAssets = pgTable('design_studio_assets', {
  id:         uuid('id').primaryKey().defaultRandom(),
  projectId:  text('project_id').notNull().references(() => designStudioProjects.id, { onDelete: 'cascade' }),
  ownerId:    text('owner_id').notNull(),
  uploadId:   text('upload_id'),
  kind:       text('kind').notNull(), // 'master' | 'thumbnail' | 'source' (never interchangeable)
  objectPath: text('object_path').notNull(),
  width:      integer('width').notNull(),
  height:     integer('height').notNull(),
  mimeType:   text('mime_type').notNull(),
  format:     text('format').notNull(),
  lossless:   boolean('lossless').notNull(),
  quality:    integer('quality'),
  byteSize:   integer('byte_size').notNull(),
  createdAt:  timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  projectIdx: index('design_studio_assets_project_id_idx').on(table.projectId),
  ownerIdx: index('design_studio_assets_owner_id_idx').on(table.ownerId),
  uploadIdUnique: uniqueIndex('design_studio_assets_upload_id_unique')
    .on(table.ownerId, table.projectId, table.uploadId)
    .where(sql`${table.uploadId} IS NOT NULL`),
  projectOwnerFk: foreignKey({
    columns: [table.projectId, table.ownerId],
    foreignColumns: [designStudioProjects.id, designStudioProjects.ownerId],
    name: 'design_studio_assets_project_owner_fk',
  }).onDelete('cascade'),
}));

export const designStudioObjectCleanup = pgTable('design_studio_object_cleanup', {
  objectPath:    text('object_path').primaryKey(),
  attemptCount:  integer('attempt_count').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).defaultNow().notNull(),
  claimedAt:     timestamp('claimed_at', { withTimezone: true }),
  lastError:     text('last_error'),
  createdAt:     timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  dueIdx: index('design_studio_object_cleanup_due_idx').on(table.nextAttemptAt),
}));

export const storefrontCustomDomains = pgTable('storefront_custom_domains', {
  id:           uuid('id').primaryKey().defaultRandom(),
  storefrontId: uuid('storefront_id').notNull().references(() => storefronts.id, { onDelete: 'cascade' }),
  domain:       text('domain').notNull().unique(),
  verified:     boolean('verified').notNull().default(false),
  verifyToken:  text('verify_token'),
  createdAt:    timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  storefrontIdx: index('storefront_custom_domains_storefront_id_idx').on(table.storefrontId),
}));

// ─── Team Members ─────────────────────────────────────────────────────────────
export const teamMembers = pgTable('team_members', {
  id:           uuid('id').primaryKey().defaultRandom(),
  ownerId:      text('owner_id').notNull(),
  /** Clerk userId of the invitee — set when they accept the invite. Drives role enforcement. */
  memberClerkId: text('member_clerk_id'),
  email:        text('email').notNull(),
  name:         text('name'),
  /** 'owner' | 'manager' | 'staff' */
  role:         text('role').notNull().default('staff'),
  /** 'pending' | 'active' | 'removed' */
  status:       text('status').notNull().default('pending'),
  inviteToken:  text('invite_token').unique(),
  invitedAt:    timestamp('invited_at').defaultNow().notNull(),
  /** NULL = legacy invite (no expiry); otherwise the token is invalid after this time. */
  expiresAt:    timestamp('expires_at'),
  /** Set after the one-time reminder email is successfully sent. */
  reminderSentAt: timestamp('reminder_sent_at', { withTimezone: true }),
  /** Short-lived delivery lease for a reminder currently being sent. */
  reminderClaimedAt: timestamp('reminder_claimed_at', { withTimezone: true }),
  acceptedAt:   timestamp('accepted_at'),
  lastActiveAt: timestamp('last_active_at'),
  createdAt:    timestamp('created_at').defaultNow().notNull(),
  updatedAt:    timestamp('updated_at').defaultNow().notNull(),
});

export const teamActivityLogs = pgTable('team_activity_logs', {
  id:        uuid('id').primaryKey().defaultRandom(),
  ownerId:   text('owner_id').notNull(),
  memberId:  uuid('member_id').references(() => teamMembers.id, { onDelete: 'set null' }),
  /** Clerk userId of who performed the action (owner or team member). */
  actorClerkId: text('actor_clerk_id'),
  /** 'owner' | 'manager' | 'staff' at the time of the action. */
  actorRole:    text('actor_role'),
  actorName: text('actor_name'),
  action:    text('action').notNull(),
  /** 'product' | 'order' | 'inventory' | 'team' */
  resourceType: text('resource_type'),
  resourceId:   text('resource_id'),
  target:    text('target'),
  metadata:  json('metadata').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  memberIdx: index('team_activity_logs_member_id_idx').on(table.memberId),
}));

// ─── Disputes / Chargebacks ───────────────────────────────────────────────────
export const disputes = pgTable('disputes', {
  id:                     uuid('id').primaryKey().defaultRandom(),
  stripeDisputeId:        text('stripe_dispute_id').notNull().unique(),
  stripeChargeId:         text('stripe_charge_id'),
  stripePaymentIntentId:  text('stripe_payment_intent_id'),
  orderId:                uuid('order_id').references(() => orders.id, { onDelete: 'set null' }),
  sellerId:               text('seller_id').notNull(),
  amountCents:            integer('amount_cents').notNull().default(0),
  currency:               text('currency').notNull().default('usd'),
  reason:                 text('reason'),
  status:                 text('status').notNull().default('needs_response'),
  evidenceDueBy:          timestamp('evidence_due_by'),
  evidenceJson:           json('evidence_json').$type<Record<string, unknown>[]>().notNull().default([]),
  stripeEvidenceDetails:  json('stripe_evidence_details').$type<Record<string, unknown>>().notNull().default({}),
  isChargeRefundable:     boolean('is_charge_refundable').notNull().default(true),
  networkReasonCode:      text('network_reason_code'),
  customerClaim:          text('customer_claim').notNull().default(''),
  /** Set once evidence is sent to Stripe for review (migration 114); Stripe allows one submission. */
  evidenceSubmittedAt:    timestamp('evidence_submitted_at'),
  /** B2B chargebacks (migration 452): the sample/bulk card or freelancer job disputed. */
  sampleOrderId:          uuid('sample_order_id'),
  freelancerJobId:        uuid('freelancer_job_id'),
  /** Recovered from the payee by transfer reversal when a B2B dispute is lost. */
  clawbackCents:          integer('clawback_cents').notNull().default(0),
  stripeTransferReversalId: text('stripe_transfer_reversal_id'),
  createdAt:              timestamp('created_at').defaultNow().notNull(),
  updatedAt:              timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  orderIdx: index('disputes_order_idx').on(table.orderId),
  sampleOrderIdx: index('disputes_sample_order_idx').on(table.sampleOrderId),
  freelancerJobIdx: index('disputes_freelancer_job_idx').on(table.freelancerJobId),
}));

export const DISPUTE_EVENT_KINDS = [
  'created', 'evidence_due_soon', 'updated', 'funds_withdrawn', 'funds_reinstated',
  'evidence_submitted', 'accepted', 'won', 'lost', 'warning_closed',
] as const;
export type DisputeEventKind = (typeof DISPUTE_EVENT_KINDS)[number];

// Status timeline for a dispute (migration 114). stripe_event_id is unique so a
// replayed webhook never writes twice; events raised by our own API use a
// deterministic synthetic id.
export const disputeEvents = pgTable('dispute_events', {
  id:            uuid('id').primaryKey().defaultRandom(),
  disputeId:     uuid('dispute_id').notNull().references(() => disputes.id, { onDelete: 'cascade' }),
  stripeEventId: text('stripe_event_id').notNull(),
  kind:          text('kind').$type<DisputeEventKind>().notNull(),
  /** Safe summary only (status, amounts, fee) — never the raw Stripe payload. */
  payload:       jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
  occurredAt:    timestamp('occurred_at').defaultNow().notNull(),
  notifiedAt:    timestamp('notified_at'),
  createdAt:     timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  stripeEventUnique: uniqueIndex('dispute_events_stripe_event_unique').on(table.stripeEventId),
  disputeIdx: index('dispute_events_dispute_idx').on(table.disputeId, table.occurredAt),
}));

// Files a seller uploaded as dispute evidence (migration 114). evidence_type is
// the Stripe evidence field the file is sent under, so one live file per type.
export const disputeEvidenceFiles = pgTable('dispute_evidence_files', {
  id:           uuid('id').primaryKey().defaultRandom(),
  disputeId:    uuid('dispute_id').notNull().references(() => disputes.id, { onDelete: 'cascade' }),
  sellerId:     text('seller_id').notNull(),
  evidenceType: text('evidence_type').notNull(),
  fileName:     text('file_name').notNull().default(''),
  objectKey:    text('object_key').notNull(),
  contentType:  text('content_type').notNull(),
  sizeBytes:    integer('size_bytes').notNull(),
  stripeFileId: text('stripe_file_id'),
  createdAt:    timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  disputeIdx: index('dispute_evidence_files_dispute_idx').on(table.disputeId),
  typeUnique: uniqueIndex('dispute_evidence_files_type_unique').on(table.disputeId, table.evidenceType),
}));

// ─── Paid Promotion Boosts ────────────────────────────────────────────────────
export const boosts = pgTable('boosts', {
  id:                      uuid('id').primaryKey().defaultRandom(),
  sellerId:                text('seller_id').notNull(),
  targetType:              text('target_type').notNull(),             // 'post'
  targetId:                text('target_id').notNull(),
  objective:               text('objective').notNull().default('views'), // 'views' | 'likes' | 'followers' | 'profile_visits'
  budgetCents:             integer('budget_cents').notNull(),
  spentCents:              integer('spent_cents').notNull().default(0),
  durationDays:            integer('duration_days').notNull().default(7),
  /** Legacy PaymentIntent id — kept for rows created before migration 080. Read-only after migration. */
  stripePaymentIntentId:   text('stripe_payment_intent_id'),
  /** Stripe Checkout Session ID — set after /pay; reused while still-open, rotated when expired. */
  stripeCheckoutSessionId: text('stripe_checkout_session_id').unique(),
  /** Incremented each time an expired session is rotated out; used for versioned idempotency keys. */
  checkoutSessionVersion:  integer('checkout_session_version').notNull().default(0),
  /** 'pending_payment' | 'in_review' | 'active' | 'paused' | 'completed' | 'cancelled' | 'rejected' | 'failed' */
  status:                  text('status').notNull().default('pending_payment'),
  impressionsCount:        integer('impressions_count').notNull().default(0),
  /** Set only after Stripe confirms payment — null for pending/failed/cancelled boosts. */
  paidAt:                  timestamp('paid_at', { withTimezone: true }),
  startsAt:                timestamp('starts_at', { withTimezone: true }),
  endsAt:                  timestamp('ends_at').notNull(),
  createdAt:               timestamp('created_at').defaultNow().notNull(),
  /** 'pending' | 'approved' | 'rejected' — admin review (migration 114). Legacy rows are 'approved'. */
  reviewStatus:            text('review_status').notNull().default('approved'),
  reviewedBy:              text('reviewed_by'),
  reviewedAt:              timestamp('reviewed_at', { withTimezone: true }),
  rejectionReason:         text('rejection_reason'),
  refundId:                text('refund_id'),
  /** 'none' | 'refunded' | 'failed' */
  refundStatus:            text('refund_status').notNull().default('none'),
  refundedAt:              timestamp('refunded_at', { withTimezone: true }),
  /** Spend delivered through the Sponsored placement; never exceeds budgetCents. */
  deliveredSpendCents:     integer('delivered_spend_cents').notNull().default(0),
}, (table) => ({
  csStatusIdx: index('boosts_cs_status_idx').on(table.stripeCheckoutSessionId, table.status),
}));

// ─── Loyalty / Rewards Points Ledger ─────────────────────────────────────────
export const loyaltyPoints = pgTable('loyalty_points', {
  id:          uuid('id').primaryKey().defaultRandom(),
  buyerId:     text('buyer_id').notNull(),
  points:      integer('points').notNull(),                            // +earned / -redeemed
  source:      text('source').notNull(),                               // 'order_earn' | legacy 'purchase' | 'referral' | 'signup' | 'redemption' | 'bonus'
  referenceId: text('reference_id'),
  note:        text('note'),
  // Redemption rows are first attached to one checkout, then marked used only
  // after the corresponding order has been successfully created.
  checkoutSessionId: text('checkout_session_id'),
  usedAt:      timestamp('used_at'),
  usedOrderId: uuid('used_order_id'),
  createdAt:   timestamp('created_at').defaultNow().notNull(),
});

// ─── Drop Broadcast Throttle ──────────────────────────────────────────────────
export const dropBroadcasts = pgTable('drop_broadcasts', {
  id:        uuid('id').primaryKey().defaultRandom(),
  dropId:    uuid('drop_id').notNull().unique(),
  sellerId:  text('seller_id').notNull(),
  sentAt:    timestamp('sent_at').defaultNow().notNull(),
  sentCount: integer('sent_count').notNull().default(0),
});

// ─── Trending Cache — pre-computed daily list ─────────────────────────────────
// Written once/day by the computeTrending background job; read by GET /api/public/trending.
export const trendingCache = pgTable('trending_cache', {
  id:          uuid('id').primaryKey().defaultRandom(),
  computedAt:  timestamp('computed_at').defaultNow().notNull(),
  cacheDate:   text('cache_date').notNull().unique(),   // 'YYYY-MM-DD' UTC
  results:     json('results').$type<any[]>().notNull().default([]),
  itemCount:   integer('item_count').notNull().default(0),
});

// ─── Seller Ranking Cache (Discover feed) ─────────────────────────────────────
// Stores the pre-computed daily seller ranking so GET /api/public/discover/feed
// is a simple cache read rather than an expensive live aggregation. One row
// per calendar day (UTC). Upserted by the computeSellerRanking job. Shape
// mirrors trending_cache exactly.
export const sellerRankingCache = pgTable('seller_ranking_cache', {
  id:          uuid('id').primaryKey().defaultRandom(),
  computedAt:  timestamp('computed_at').defaultNow().notNull(),
  cacheDate:   text('cache_date').notNull().unique(),   // 'YYYY-MM-DD' UTC
  results:     json('results').$type<any[]>().notNull().default([]),
  itemCount:   integer('item_count').notNull().default(0),
});

// ─── For You feed (per-user ranking) ──────────────────────────────────────────

/** Incrementally-updated per-user taste vector driving the For You feed. */
export const buyerTasteProfiles = pgTable('buyer_taste_profiles', {
  userId:            text('user_id').primaryKey(),
  categoryAffinity:  jsonb('category_affinity').$type<Record<string, number>>().notNull().default({}),
  styleTagAffinity:  jsonb('style_tag_affinity').$type<Record<string, number>>().notNull().default({}),
  sellerAffinity:    jsonb('seller_affinity').$type<Record<string, number>>().notNull().default({}),
  eventCount:        integer('event_count').notNull().default(0),
  updatedAt:         timestamp('updated_at').defaultNow().notNull(),
  createdAt:         timestamp('created_at').defaultNow().notNull(),
});

/** Short-TTL per-user cache of the last computed For You ranking (mirrors
 *  trending_cache / seller_ranking_cache's shape, one row per user instead
 *  of one row per day). */
export const forYouFeedCache = pgTable('for_you_feed_cache', {
  id:          uuid('id').primaryKey().defaultRandom(),
  userId:      text('user_id').notNull().unique(),
  computedAt:  timestamp('computed_at').defaultNow().notNull(),
  results:     jsonb('results').$type<any[]>().notNull().default([]),
  itemCount:   integer('item_count').notNull().default(0),
});

// ─── Search query log ──────────────────────────────────────────────────────────

export const searchLog = pgTable('search_log', {
  id:           uuid('id').primaryKey().defaultRandom(),
  userId:       text('user_id'),
  query:        text('query').notNull(),
  normalized:   text('normalized').notNull(),
  resultCount:  integer('result_count').notNull().default(0),
  createdAt:    timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  userCreatedIdx: index('search_log_user_created_idx').on(table.userId, table.createdAt)
    .where(sql`${table.userId} IS NOT NULL`),
  normalizedCreatedIdx: index('search_log_normalized_created_idx').on(table.normalized, table.createdAt),
}));

// ─── Live shopping ─────────────────────────────────────────────────────────────

export const liveStreams = pgTable('live_streams', {
  id:               uuid('id').primaryKey().defaultRandom(),
  sellerId:         text('seller_id').notNull(),
  channelName:      text('channel_name').notNull().unique(),
  title:            text('title').notNull(),
  description:      text('description'),
  status:           text('status').notNull().default('live'), // 'live' | 'ended'
  productTags:      jsonb('product_tags').$type<any[]>().notNull().default([]),
  agoraUid:         integer('agora_uid'),
  thumbnailUrl:     text('thumbnail_url'),
  viewerCount:      integer('viewer_count').notNull().default(0),
  peakViewerCount:  integer('peak_viewer_count').notNull().default(0),
  startedAt:        timestamp('started_at', { withTimezone: true }).defaultNow().notNull(),
  endedAt:          timestamp('ended_at', { withTimezone: true }),
  replayPostId:     uuid('replay_post_id').references(() => posts.id, { onDelete: 'set null' }),
  replayUrl:        text('replay_url'),
  // Agora Cloud Recording bookkeeping (migration 106) — see that file for
  // the recording_status state machine and idempotency notes.
  recordingStatus:      text('recording_status').notNull().default('none'),
  recordingResourceId:  text('recording_resource_id'),
  recordingSid:         text('recording_sid'),
  recordingUid:         integer('recording_uid'),
  recordingStartedAt:   timestamp('recording_started_at', { withTimezone: true }),
  recordingStoppedAt:   timestamp('recording_stopped_at', { withTimezone: true }),
  recordingError:       text('recording_error'),
  // Migration 130 — owner controls for the saved replay.
  replayVisibility:     text('replay_visibility').notNull().default('public'), // 'public' | 'hidden'
  replayDeletedAt:      timestamp('replay_deleted_at', { withTimezone: true }),
  // Pinned product (migration 120): the on-screen Buy card.
  pinnedProductId:      text('pinned_product_id'),
  pinUpdatedAt:         timestamp('pin_updated_at', { withTimezone: true }),
  // Migration 272 — host heartbeat (stale-stream sweep) and heart reactions.
  hostLastSeenAt:   timestamp('host_last_seen_at', { withTimezone: true }),
  likeCount:        integer('like_count').notNull().default(0),
  createdAt:        timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  liveHostSeenIdx: index('live_streams_live_host_seen_idx')
    .on(table.hostLastSeenAt)
    .where(sql`${table.status} = 'live'`),
  statusViewerIdx: index('live_streams_status_viewer_idx')
    .on(table.status, table.viewerCount, table.startedAt)
    .where(sql`${table.status} = 'live'`),
  sellerStatusIdx: index('live_streams_seller_status_idx').on(table.sellerId, table.status),
}));

export const liveComments = pgTable('live_comments', {
  id:           uuid('id').primaryKey().defaultRandom(),
  streamId:     uuid('stream_id').notNull().references(() => liveStreams.id, { onDelete: 'cascade' }),
  userId:       text('user_id').notNull(),
  displayName:  text('display_name').notNull().default('Viewer'),
  avatarUrl:    text('avatar_url'),
  message:      text('message').notNull(),
  createdAt:    timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  /** Set when the host removes the comment (migration 125). */
  removedAt:    timestamp('removed_at', { withTimezone: true }),
}, (table) => ({
  streamCreatedIdx: index('live_comments_stream_created_idx').on(table.streamId, table.createdAt),
}));

// Presence-based viewer tracking (migration 105) — see that file for why
// this replaced the old increment/decrement counter on
// live_streams.viewer_count. One row per (stream_id, viewer); refreshed by
// a WebSocket heartbeat (preferred) or an HTTP heartbeat fallback every
// ~15s. viewer_count/peak_viewer_count are derived from this table by
// jobs/liveViewersPresence.ts, not written here directly.
export const liveViewers = pgTable('live_viewers', {
  streamId:           uuid('stream_id').notNull().references(() => liveStreams.id, { onDelete: 'cascade' }),
  userIdOrSessionId:  text('user_id_or_session_id').notNull(),
  lastSeen:           timestamp('last_seen', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.streamId, table.userIdOrSessionId] }),
  streamLastSeenIdx: index('live_viewers_stream_last_seen_idx').on(table.streamId, table.lastSeen),
}));

// Everyone who was ever present in a live (migration 304). live_viewers only
// holds who is watching right now (rows go on leave and on end), so unique
// viewers for the seller's live summary are kept here. Filled by a trigger
// on live_viewers inserts, so every presence path (join, WebSocket, HTTP
// heartbeat) counts without each one writing it.
export const liveStreamUniqueViewers = pgTable('live_stream_unique_viewers', {
  streamId:     uuid('stream_id').notNull().references(() => liveStreams.id, { onDelete: 'cascade' }),
  viewerId:     text('viewer_id').notNull(),
  firstSeenAt:  timestamp('first_seen_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.streamId, table.viewerId] }),
}));

// ─── Seller Tax Configuration ─────────────────────────────────────────────────
export const sellerTaxConfig = pgTable('seller_tax_config', {
  id:                  uuid('id').primaryKey().defaultRandom(),
  sellerId:            text('seller_id').notNull().unique(),
  stripeTaxEnabled:    boolean('stripe_tax_enabled').notNull().default(false),
  collectDuties:       boolean('collect_duties').notNull().default(false),
  chargeShippingTax:   boolean('charge_shipping_tax').notNull().default(false),
  chargeVat:           boolean('charge_vat').notNull().default(false),
  taxCalculationMode:  text('tax_calculation_mode').notNull().default('automatic'),
  // Migration 644: set only when the seller explicitly switched tax off; checkout
  // collects tax (and tax on shipping) unless these are true.
  automaticTaxOptedOut: boolean('automatic_tax_opted_out').notNull().default(false),
  shippingTaxOptedOut:  boolean('shipping_tax_opted_out').notNull().default(false),
  stripeTaxSettings:   json('stripe_tax_settings').$type<Record<string, unknown>>().notNull().default({}),
  createdAt:           timestamp('created_at').defaultNow().notNull(),
  updatedAt:           timestamp('updated_at').defaultNow().notNull(),
});

// One immutable payment record per physical-goods order. A paid order remains
// in this ledger even if it is later refunded; 1099-K preparation reports gross
// payment volume rather than net-after-refund proceeds.
export const sellerTaxLedger = pgTable('seller_tax_ledger', {
  id:                     uuid('id').primaryKey().defaultRandom(),
  sellerId:               text('seller_id').notNull(),
  orderId:                uuid('order_id').notNull().references(() => orders.id, { onDelete: 'cascade' }).unique(),
  calendarYear:           integer('calendar_year').notNull(),
  grossPaymentCents:      integer('gross_payment_cents').notNull(),
  taxCents:               integer('tax_cents').notNull().default(0),
  shippingCents:          integer('shipping_cents').notNull().default(0),
  currency:               text('currency').notNull().default('usd'),
  stripePaymentIntentId:  text('stripe_payment_intent_id'),
  stripeCheckoutSessionId: text('stripe_checkout_session_id'),
  paidAt:                 timestamp('paid_at').notNull(),
  paidAtSource:           text('paid_at_source').notNull().default('stripe_event'),
  createdAt:              timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  sellerYearIdx: index('seller_tax_ledger_seller_year_idx').on(table.sellerId, table.calendarYear),
  checkoutIdx: index('seller_tax_ledger_checkout_idx').on(table.stripeCheckoutSessionId),
}));

export const shopifyImportCollections = pgTable('shopify_import_collections', {
  id:                 uuid('id').primaryKey().defaultRandom(),
  ownerId:            text('owner_id').notNull(),
  sourceUrl:          text('source_url').notNull(),
  importJobId:        uuid('import_job_id').notNull().references(() => shopifyImportJobs.id, { onDelete: 'cascade' }),
  sourceCollectionId: text('source_collection_id').notNull(),
  title:              text('title').notNull(),
  handle:             text('handle'),
  sourceProductIds:   json('source_product_ids').notNull().default([]),
  createdAt:          timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  sourceCollectionUnique: uniqueIndex('shopify_import_source_collection_unique')
    .on(table.ownerId, table.sourceUrl, table.sourceCollectionId),
}));

export const shopifyImportProductMappings = pgTable('shopify_import_product_mappings', {
  id:              uuid('id').primaryKey().defaultRandom(),
  ownerId:         text('owner_id').notNull(),
  sourceUrl:       text('source_url').notNull(),
  sourceProductId: text('source_product_id').notNull(),
  importJobId:     uuid('import_job_id').notNull().references(() => shopifyImportJobs.id, { onDelete: 'cascade' }),
  productId:       uuid('product_id').notNull().references(() => products.id, { onDelete: 'cascade' }),
  createdAt:       timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  sourceProductUnique: uniqueIndex('shopify_import_source_product_unique')
    .on(table.ownerId, table.sourceUrl, table.sourceProductId),
  jobIdx: index('shopify_import_product_mappings_job_idx').on(table.importJobId),
}));

export const notificationEvents = pgTable('notification_events', {
  id:             uuid('id').primaryKey().defaultRandom(),
  notificationId: text('notification_id').notNull(),
  userId:         text('user_id').notNull(),
  ownerId:        text('owner_id').notNull(),
  deliveryId:     uuid('delivery_id').references(() => notificationDeliveries.id, { onDelete: 'set null' }),
  eventType:      text('event_type').notNull(), // receipt | open | tap
  eventKey:       text('event_key').notNull().unique(),
  occurredAt:     timestamp('occurred_at').defaultNow().notNull(),
  createdAt:      timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  userIdx: index('notification_events_user_idx').on(table.userId),
  ownerIdx: index('notification_events_owner_idx').on(table.ownerId),
  notificationIdx: index('notification_events_notification_idx').on(table.notificationId),
}));

// ─── Notification batch queue ──────────────────────────────────────────────
// Collapses high-frequency, low-priority events (e.g. product likes) into a
// single notification per (userId, category, type, targetId) window instead
// of one push per event. A periodic job flushes rows older than the batch
// window into one publishNotification() call, then deletes them.
export const notificationBatchQueue = pgTable('notification_batch_queue', {
  id:         uuid('id').primaryKey().defaultRandom(),
  userId:     text('user_id').notNull(),
  category:   text('category').notNull(),
  type:       text('type').notNull(),
  targetId:   text('target_id'),
  targetType: text('target_type'),
  // Running count of collapsed events and a rolling sample of actor names,
  // used to compose the eventual "X and 4 others liked your item" copy.
  count:        integer('count').notNull().default(1),
  // jsonb, not json: lib/push.ts's enqueueBatchedNotification uses
  // jsonb_array_length()/|| on this column, which only jsonb supports.
  actorNames:   jsonb('actor_names').notNull().default([]).$type<string[]>(),
  cta:          text('cta'),
  firstEventAt: timestamp('first_event_at').defaultNow().notNull(),
  lastEventAt:  timestamp('last_event_at').defaultNow().notNull(),
  createdAt:    timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  windowUnique: uniqueIndex('notification_batch_queue_window_unique')
    .on(table.userId, table.category, table.type, table.targetId),
  firstEventIdx: index('notification_batch_queue_first_event_idx').on(table.firstEventAt),
}));

export const shippingLabels = pgTable('shipping_labels', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'cascade' }),
  ownerId: text('owner_id').notNull(),
  idempotencyKey: text('idempotency_key').notNull(),
  provider: text('provider').notNull().default('shippo'),
  providerShipmentId: text('provider_shipment_id'),
  providerTransactionId: text('provider_transaction_id'),
  providerRateId: text('provider_rate_id').notNull(),
  /** order_items.id values this label covers; null = the whole order (migration 112). */
  itemIds: uuid('item_ids').array(),
  /** 'outbound' (to the buyer) | 'return' (prepaid, buyer to seller; migration 241). */
  direction: text('direction').notNull().default('outbound'),
  returnId: text('return_id'),
  carrier: text('carrier'),
  service: text('service'),
  trackingNumber: text('tracking_number'),
  labelUrl: text('label_url'),
  priceCents: integer('price_cents').notNull(),
  status: text('status').notNull().default('purchasing'), // purchasing|active|failed|void_pending|voided
  failureReason: text('failure_reason'),
  previousOrderStatus: text('previous_order_status'),
  refundedAt: timestamp('refunded_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  orderIdx: index('shipping_labels_order_idx').on(table.orderId),
  ownerIdx: index('shipping_labels_owner_idx').on(table.ownerId),
  idempotencyUnique: uniqueIndex('shipping_labels_owner_idempotency_unique')
    .on(table.ownerId, table.idempotencyKey),
}));

export const orderFundReservations = pgTable('order_fund_reservations', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'cascade' }),
  ownerId: text('owner_id').notNull(),
  shippingLabelId: uuid('shipping_label_id').notNull().references(() => shippingLabels.id, { onDelete: 'cascade' }),
  amountCents: integer('amount_cents').notNull(),
  status: text('status').notNull().default('reserved'), // reserved|spent|released|refunded
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  orderIdx: index('order_fund_reservations_order_idx').on(table.orderId),
  ownerIdx: index('order_fund_reservations_owner_idx').on(table.ownerId),
  labelUnique: uniqueIndex('order_fund_reservations_label_unique').on(table.shippingLabelId),
}));

// Saved box/parcel presets a seller can reuse across the fulfillment wizard.
// Units: ounces for weight, inches for dimensions — kept consistent with the
// shipping-label rate request body (`weight` in lb string, but presets store
// the finer-grained oz here and the fulfillment screen converts to lb before
// calling /rates, matching shipping-label.tsx's existing lb-based inputs).
export const sellerPackagePresets = pgTable('seller_package_presets', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: text('owner_id').notNull(),
  name: text('name').notNull(),
  weightOz: integer('weight_oz').notNull(),
  lengthIn: numeric('length_in', { precision: 6, scale: 2 }).notNull(),
  widthIn: numeric('width_in', { precision: 6, scale: 2 }).notNull(),
  heightIn: numeric('height_in', { precision: 6, scale: 2 }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  ownerIdx: index('seller_package_presets_owner_idx').on(table.ownerId),
}));

// Dedup ledger for Shippo tracking webhook deliveries — a delivery's
// (transaction id + tracking status) pair is claimed once so a retried or
// duplicate delivery from the carrier is a no-op.
export const shippoWebhookEvents = pgTable('shippo_webhook_events', {
  id: text('id').primaryKey(), // `${transactionId}:${status}`
  orderId: uuid('order_id'),
  receivedAt: timestamp('received_at').defaultNow().notNull(),
});

export const sellerCashoutAttempts = pgTable('seller_cashout_attempts', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: text('owner_id').notNull(),
  idempotencyKey: text('idempotency_key').notNull(),
  amountCents: integer('amount_cents').notNull(),
  currency: text('currency').notNull(),
  stripeAccountId: text('stripe_account_id'),
  bankDestinationId: text('bank_destination_id'),
  status: text('status').notNull().default('processing'), // processing|succeeded|failed
  method: text('method').notNull().default('standard'), // standard|instant
  stripePayoutId: text('stripe_payout_id'),
  responseStatus: text('response_status'),
  responseArrivalDate: timestamp('response_arrival_date', { withTimezone: true }),
  errorHttpStatus: integer('error_http_status'),
  errorCode: text('error_code'),
  errorMessage: text('error_message'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  ownerIdx: index('seller_cashout_attempts_owner_idx').on(table.ownerId),
  ownerIdempotencyUnique: uniqueIndex('seller_cashout_attempts_owner_idempotency_unique')
    .on(table.ownerId, table.idempotencyKey),
}));

// ─── Ad Campaigns ─────────────────────────────────────────────────────────────
// Owner-scoped ad campaign drafts. Media is stored as object-storage paths,
// never as base64 or local URIs. Payment lifecycle: draft → pending_payment →
// active (verified payment only); a failed/expired checkout returns to draft.
export const adCampaigns = pgTable('ad_campaigns', {
  id:                     uuid('id').primaryKey().defaultRandom(),
  sellerId:               text('seller_id').notNull(),

  // ── Media ────────────────────────────────────────────────────────────────
  /** 'video' | 'photos' — never mixed */
  mediaKind:              text('media_kind').notNull().default('photos'),
  /** Ordered object-storage paths (1 video or 1–5 photos) */
  mediaObjectPaths:       jsonb('media_object_paths').$type<string[]>().notNull().default([]),
  /** Parallel MIME type array aligned with mediaObjectPaths */
  mediaMimeTypes:         jsonb('media_mime_types').$type<string[]>().notNull().default([]),

  // ── Details ───────────────────────────────────────────────────────────────
  headline:               text('headline'),
  description:            text('description'),
  /** 'shop_now' | 'learn_more' | 'view_product' | 'sign_up' | 'contact_us' */
  ctaKind:                text('cta_kind'),
  /** 'product' | 'store' | 'profile' | 'contact' */
  ctaDestinationKind:     text('cta_destination_kind'),
  /** product UUID, or null for store/profile/contact targets */
  ctaDestinationId:       text('cta_destination_id'),

  // ── Formats ────────────────────────────────────────────────────────────────
  /** JSON array of format keys: 'story_9x16' | 'square_1x1' | 'portrait_4x5' | 'landscape_16x9' */
  formats:                jsonb('formats').$type<string[]>().notNull().default([]),

  // ── Budget / Duration / Reach ─────────────────────────────────────────────
  /** TOTAL integer cents charged and paced: daily × days when dailyBudgetCents is set ($5 – $30,000) */
  budgetCents:            integer('budget_cents').notNull().default(500),
  /** Seller-chosen daily budget in cents ($5 – $1,000/day); null for legacy/total-only campaigns (migration 645) */
  dailyBudgetCents:       integer('daily_budget_cents'),
  /** Whole days: 1–30 */
  durationDays:           integer('duration_days').notNull().default(1),
  /** Pre-computed estimate range — never reported as delivered impressions */
  estimatedReachLow:      integer('estimated_reach_low').notNull().default(0),
  estimatedReachHigh:     integer('estimated_reach_high').notNull().default(0),

  // ── Payment / Lifecycle ───────────────────────────────────────────────────
  /** 'draft' | 'pending_payment' | 'active' | 'paused' | 'completed' | 'failed' | 'cancelled' */
  status:                   text('status').notNull().default('draft'),
  /** Stripe Checkout Session ID — persisted after /pay so retries reuse the open session */
  stripeCheckoutSessionId:  text('stripe_checkout_session_id').unique(),
  /** Checkout session version — incremented when an expired session is rotated out */
  checkoutSessionVersion:   integer('checkout_session_version').notNull().default(0),
  /** Set only after webhook confirms checkout.session.completed with payment_status=paid */
  paidAt:                   timestamp('paid_at', { withTimezone: true }),
  startsAt:                 timestamp('starts_at', { withTimezone: true }),
  endsAt:                   timestamp('ends_at', { withTimezone: true }),

  // ── Creative Config ────────────────────────────────────────────────────────
  /** { slideshow: { paths: string[] }, formatConfigs: { [format]: { w, h, ar } } } */
  creativeConfig:         json('creative_config').$type<Record<string, unknown>>(),

  // ── Delivery (migration 303) ───────────────────────────────────────────────
  // Status gains 'paused' | 'completed'. Spend is billed per confirmed
  // viewable impression (artifacts/api-server/src/lib/ads/adDelivery.ts).
  /** Integer cents billed so far — never exceeds budgetCents */
  spentCents:             integer('spent_cents').notNull().default(0),
  impressionsCount:       integer('impressions_count').notNull().default(0),
  clicksCount:            integer('clicks_count').notNull().default(0),
  pausedAt:               timestamp('paused_at', { withTimezone: true }),
  completedAt:            timestamp('completed_at', { withTimezone: true }),
  /** 'budget_spent' | 'ended' | 'seller_stopped' */
  completionReason:       text('completion_reason'),
  /** Feed surfaces the ad may run on: 'following' | 'for_you' | 'discover' */
  surfaces:               jsonb('surfaces').$type<string[]>().notNull().default(['following', 'for_you', 'discover']),

  // ── Payment record + refunds (migration 645) ──────────────────────────────
  /** 'stripe' (Checkout, refundable pro-rata) | 'store' (App Store / Play purchase) */
  paymentRail:            text('payment_rail'),
  /** What the seller was actually charged, in cents */
  paidAmountCents:        integer('paid_amount_cents'),
  stripePaymentIntentId:  text('stripe_payment_intent_id'),
  /** Undelivered budget returned to the seller so far */
  refundedCents:          integer('refunded_cents').notNull().default(0),
  /** null | 'processing' | 'succeeded' | 'pending' | 'failed' */
  refundStatus:           text('refund_status'),
  stripeRefundId:         text('stripe_refund_id'),
  refundedAt:             timestamp('refunded_at', { withTimezone: true }),

  createdAt:              timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt:              timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  sellerCreatedIdx:  index('ad_campaigns_seller_id_idx').on(table.sellerId, table.createdAt),
  csStatusIdx:       index('ad_campaigns_cs_status_idx').on(table.stripeCheckoutSessionId, table.status),
  statusEndsIdx:     index('ad_campaigns_status_ends_idx').on(table.status, table.endsAt),
}));

// ─── Ad delivery: serves / impressions (migration 303) ───────────────────────
// One row per ad served into a buyer feed. `serveToken` is the one-time token
// the client confirms a viewable impression with; `viewedAt` set = billed.
// Unique (campaign, viewer, session) keeps a campaign from repeating within a
// session even under concurrent serve requests.
export const adImpressions = pgTable('ad_impressions', {
  id:          uuid('id').primaryKey().defaultRandom(),
  campaignId:  uuid('campaign_id').notNull().references(() => adCampaigns.id, { onDelete: 'cascade' }),
  sellerId:    text('seller_id').notNull(),
  viewerId:    text('viewer_id').notNull(),
  /** 'following' | 'for_you' | 'discover' */
  surface:     text('surface').notNull(),
  sessionId:   text('session_id').notNull(),
  serveToken:  text('serve_token').notNull().unique(),
  /** Price quoted at serve time (cents per impression) */
  costCents:   integer('cost_cents').notNull(),
  /** Cents actually billed (0 until the viewable impression is confirmed) */
  billedCents: integer('billed_cents').notNull().default(0),
  servedAt:    timestamp('served_at', { withTimezone: true }).defaultNow().notNull(),
  viewedAt:    timestamp('viewed_at', { withTimezone: true }),
}, (table) => ({
  sessionUnique:     uniqueIndex('ad_impressions_campaign_viewer_session_unique').on(table.campaignId, table.viewerId, table.sessionId),
  viewerServedIdx:   index('ad_impressions_viewer_served_idx').on(table.viewerId, table.servedAt),
  campaignViewedIdx: index('ad_impressions_campaign_viewed_idx').on(table.campaignId, table.viewedAt),
}));

// One click per impression (unique impressionId).
export const adClicks = pgTable('ad_clicks', {
  id:           uuid('id').primaryKey().defaultRandom(),
  campaignId:   uuid('campaign_id').notNull().references(() => adCampaigns.id, { onDelete: 'cascade' }),
  impressionId: uuid('impression_id').notNull().references(() => adImpressions.id, { onDelete: 'cascade' }).unique(),
  viewerId:     text('viewer_id').notNull(),
  surface:      text('surface').notNull(),
  createdAt:    timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  campaignCreatedIdx: index('ad_clicks_campaign_created_idx').on(table.campaignId, table.createdAt),
  viewerCreatedIdx:   index('ad_clicks_viewer_created_idx').on(table.viewerId, table.createdAt),
}));
export * from './sellerPaymentSettings';
export { loginAlertSessions } from './userAppSettings';
export * from './sellerMessaging';
export * from './aiCredits';
export * from './liveModeration';
export * from './popup';
export * from './liveAuctions';

// ─── Automatic media screening results (migration 115) ───────────────────────
// Held / rejected uploads only. No raw images are stored.
export const mediaModerationResults = pgTable('media_moderation_results', {
  id:            uuid('id').primaryKey().defaultRandom(),
  /** 'post' | 'story' | 'comment' | 'upload' */
  targetType:    text('target_type').notNull(),
  targetId:      text('target_id').notNull(),
  ownerId:       text('owner_id'),
  provider:      text('provider').notNull(),
  /** 'hold' | 'reject' */
  verdict:       text('verdict').notNull(),
  categories:    jsonb('categories').$type<string[]>().notNull().default([]),
  scores:        jsonb('scores').$type<Record<string, number>>().notNull().default({}),
  maxScore:      real('max_score').notNull().default(0),
  framesChecked: integer('frames_checked').notNull().default(0),
  /** 'normal' | 'high' */
  priority:      text('priority').notNull().default('normal'),
  mediaRefs:     jsonb('media_refs').$type<string[]>().notNull().default([]),
  surface:       text('surface'),
  reviewedBy:    text('reviewed_by'),
  reviewedAt:    timestamp('reviewed_at', { withTimezone: true }),
  /** 'approve' | 'remove' */
  reviewAction:  text('review_action'),
  createdAt:     timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  targetIdx: index('media_moderation_results_target_idx').on(table.targetType, table.targetId),
  reviewIdx: index('media_moderation_results_review_idx').on(table.verdict, table.reviewedAt, table.createdAt),
}));

export * from './storyHighlights';
export * from './storyStickers';
export * from './ranking';
export * from './comments';
export * from './commentMedia';
export * from './hashtags';
export * from './fits';
export * from './captions';
export * from './postPolls';
export * from './postPins';
export * from './postMentionsLabels';
export * from './places';
export * from './productDrafts';
export * from './liveActivities';
export * from './reviewRequests';

// Seller lifecycle messages (migration 511).
export * from './sellerLifecycle';
export * from './mysteryBoxes';
export * from './dropSmsWaitlist';
export * from './sms';

// ─── FX reference rates (intl #107, migration 625) ────────────────────────────
// Display-only conversion of USD prices. Cached from an ECB-based feed.
export const fxRates = pgTable('fx_rates', {
  baseCurrency: text('base_currency').notNull(),
  currency: text('currency').notNull(),
  rate: numeric('rate', { precision: 20, scale: 10 }).notNull(),
  rateDate: text('rate_date'),
  fetchedAt: timestamp('fetched_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.baseCurrency, t.currency] }),
}));
export * from './sellerMilestones';
export * from './closet';
export * from './firstWeek';
export * from './orderProblems';
export * from './threadCashExpirySchedule';
export * from './creditOperations';

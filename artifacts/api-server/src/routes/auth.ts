import { summarizeProfile } from "../lib/safety";
import { Router, type Request, type Response } from "express";
import { clerkClient } from "@clerk/express";
import { revokeAppleSignInAfterDeletion } from "../lib/appleSignInRevoke";
import {
  db, users, orders, orderItems, conversationParticipants, conversations, messages,
  passwordResetCodes,
} from "@workspace/db";
import { eq, sql, inArray, or, asc, desc, and, isNull } from "drizzle-orm";
import { applyPrivateAccountToggle } from "../lib/privateAccount";
import crypto from "node:crypto";
import { requireAuth } from "../middlewares/requireAuth";
import { RATE_LIMIT_POLICIES, consumeRateLimitBucket, rateLimit } from "../middlewares/rateLimit";
import { awardLoyaltyPointsOnce } from "./loyalty";
import { eraseUnderageAccount, isUnderageEmailBlocked, UNDER_13_MESSAGE } from "../lib/underagePrivacy";
import { passwordPolicyMessage } from "../lib/security/passwordPolicy";
import { isMailerConfigured, sendPasswordResetEmail } from "../lib/mailer";
import {
  DELETION_GRACE_DAYS,
  recentDeletionCancellation,
  getDeletionBlockers,
  getReauthMethod,
  getReauthOptions,
  graceSyncUpdates,
  hasDeletionConfirmation,
  isPendingDeletion,
  issueDeletionCode,
  restoreAccount,
  revokeAllSessions,
  scheduleAccountDeletion,
  verifyDeletionReauth,
} from "../lib/accountDeletion";
import { getAuth } from "@clerk/express";
import { reauthContext } from "../lib/deletionReauthContext";
import {
  deletionSubscriptionCopy,
  getDeletionSubscription,
  resumeRenewalAfterRestore,
  stopRenewalForDeletion,
} from "../lib/accountDeletionBilling";

/** Undo the renewal stop that scheduling deletion applied (never throws). */
async function resumeSubscriptionAfterRestore(clerkUserId: string, log: { warn: (...a: any[]) => void }) {
  try {
    const sub = await getDeletionSubscription(clerkUserId);
    if (sub?.provider === "stripe") await resumeRenewalAfterRestore(sub.subscriptionId);
  } catch (err) {
    log.warn({ err, clerkUserId }, "Could not resume subscription renewal after restoring account");
  }
}
import { z } from "@workspace/api-zod";
import { accountPrivacyPatchSchema, mirrorAccountPrivacy, privacySettingsOf } from "../lib/privacySettings";
import { requestPrimitives, validateRequest } from "../middlewares/validateRequest";
import { cappedList, cappedUnknown, looseBody } from "../middlewares/bodySchemas";
import {
  getClerkEmailAddress,
  normalizeProfileName,
  preserveExistingEmail,
} from "../lib/authProfile";
import { isUniqueViolation, isUsernameUniqueViolation, violatedConstraint } from "../lib/dbErrors";
import { validateApprovedHandle } from "../lib/publicIdentityApproval";
import { isEmailUniqueViolation, releaseStaleEmailClaims } from "../lib/staleEmailClaim";
import { ProfileRoleTakenError, activeSiblingIds, assertRoleAvailable, isLoginWithLiveSiblings, recordProfileRole } from "../lib/accountProfiles";
import {
  pronounsForStorage,
  pronounsSchema,
  styleBadgeForStorage,
  styleBadgeSchema,
  type StyleBadge,
} from "../lib/profileExtras";
import { createWelcomeConversationOnce } from "../lib/brandthreadAgent";
import { AGE_RESTRICTED_MESSAGE, bandMaySellOrEarn, denyIfAgeRestricted } from "../lib/ageGate";
import { LEGAL_ACCEPTANCE_SOURCES, recordLegalAcceptance, type LegalAcceptanceSource } from "../lib/legalAcceptance";
import { buildAccountDataExport } from "../lib/dataExport";
import { decideUsernameChange, usernameNextChangeAt, USERNAME_COOLDOWN_MESSAGE } from "../lib/usernameCooldown";
import { isPlatformImpersonationHandle } from "../lib/storeIdentity";
import { publicProfileProblem } from "../lib/publicProfilePolicy";
import { hasRedeemedAccessCode, isInviteOnlyEnabled } from "../lib/access/inviteOnly";
import { dbSignInDeps, recordSignIn } from "../lib/security/signInAlerts";
import { assignFoundingSellerNumber } from "../lib/foundingSellers";
import { UNLOCKABLE_ICON_IDS, canUseAppIcon } from "../lib/unlockableIcons";

const router = Router();

const usernameSchema = z.string().trim().regex(/^[a-zA-Z0-9_]{3,30}$/);
const optionalProfileText = z.string().trim().max(160).optional();
const syncBodySchema = z.object({
  name: requestPrimitives.shortText.optional(),
}).passthrough();
const onboardingBodySchema = z.object({
  brandName: requestPrimitives.shortText,
  brandType: optionalProfileText,
  brandStage: optionalProfileText,
  sellModel: optionalProfileText,
  username: usernameSchema.optional(),
}).passthrough();
const completeOnboardingBodySchema = z.object({
  accountType: z.enum(["buyer", "seller"]),
  expectedClerkId: z.string().min(1).optional(),
}).passthrough();
const buyerPreferencesBodySchema = z.object({
  styleInterests: z.array(z.string().trim().min(1).max(80)).max(24),
  expectedClerkId: z.string().min(1),
}).passthrough();
const profileBodySchema = z.object({
  displayName: optionalProfileText,
  brandName: optionalProfileText,
  bio: z.string().trim().max(5_000).optional(),
  website: z.union([z.literal(""), requestPrimitives.url]).optional(),
  name: optionalProfileText,
  username: usernameSchema.optional(),
  accountType: z.enum(["buyer", "seller"]).optional(),
  appThemeId: z.enum(["monochrome", "purple", "olive", "navy", "champagne", "black", "silver", "black-gold", "emerald-gold", "leopard-red", "maroon", "gold"]).optional(),
  appIconId: z.enum(["monochrome", "purple", "olive", "navy", "champagne", "black", "silver", "black-gold", "emerald-gold", "leopard-red", "maroon", "gold", ...UNLOCKABLE_ICON_IDS]).nullable().optional(),
  expectedClerkId: z.string().min(1).optional(),
  // Seller storefront metadata (Edit Profile — Store Details section)
  category: optionalProfileText,
  location: optionalProfileText,
  contactEmail: z.union([z.literal(""), requestPrimitives.email]).optional(),
  tags: z.array(z.string().trim().min(1).max(30)).max(20).optional(),
  socialLinks: z.record(z.string(), z.string().trim().max(300)).optional(),
  // Optional pronouns shown next to the name; "" or null clears them.
  pronouns: z.string().trim().max(40, "Pronouns can be up to 40 characters.").nullable().optional(),
  styleBadge: styleBadgeSchema.optional(),
}).passthrough();
const privacyBodySchema = z.object({
  dmPrivacy: z.enum(["requests", "followers_only"]).optional(),
  isPrivate: z.boolean().optional(),
  readReceipts: z.boolean().optional(),
  showActivityStatus: z.boolean().optional(),
  showSavesToFollowers: z.boolean().optional(),
  // Privacy-screen choices, enforced server-side (lib/privacySettings.ts).
  settings: accountPrivacyPatchSchema.optional(),
}).passthrough();
const feedGesturesTipBodySchema = z.object({
  version: z.number().int().min(1),
}).passthrough();
const passwordResetRequestSchema = z.object({
  email: requestPrimitives.email,
}).passthrough();
const passwordResetConfirmSchema = z.object({
  email: requestPrimitives.email,
  code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code."),
  newPassword: z.string().min(1),
}).passthrough();

const PASSWORD_RESET_CODE_TTL_MS = 15 * 60_000;
const MIN_PASSWORD_LENGTH = 8;
/**
 * Guesses allowed against one 6-digit code before it is burned. The IP-keyed
 * "authentication" limiter alone lets many addresses share the million-code
 * space within the 15-minute TTL; this caps guesses per code wherever they
 * come from.
 */
const PASSWORD_RESET_MAX_ATTEMPTS = 5;

/** A single query-string value; repeated keys (?a=1&a=2) arrive as arrays. */
function queryText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function hashResetCode(code: string): string {
  return crypto.createHash("sha256").update(code).digest("hex");
}

function generateResetCode(): string {
  return crypto.randomInt(0, 1_000_000).toString().padStart(6, "0");
}

// ─── Username validation ──────────────────────────────────────────────────────
const USERNAME_REGEX = /^[a-zA-Z0-9_]{3,30}$/;

function validateUsername(u: string): string | null {
  if (!u || u.trim() === "") return "Username is required.";
  if (/\s/.test(u)) return "Username cannot contain spaces.";
  if (!USERNAME_REGEX.test(u))
    return "Username may only contain letters, numbers, and underscores (3–30 characters).";
  return null; // valid
}

/**
 * Content rules for a buyer/seller @username: the same reserved-handle and
 * profanity screening store handles get (lib/storeIdentity.ts). Format is
 * checked by validateUsername above, so only RESERVED / BLOCKED surface here.
 * Callers skip this when the requested name is the account's CURRENT username,
 * so an existing handle chosen before these rules keeps working.
 */
async function usernameContentProblem(u: string, ownerId: string): Promise<{ code: "USERNAME_RESERVED" | "USERNAME_NOT_ALLOWED" | "USERNAME_APPROVAL_REQUIRED"; error: string } | null> {
  const { problem } = await validateApprovedHandle(ownerId, u);
  if (problem?.code === "APPROVAL_REQUIRED") return { code: "USERNAME_APPROVAL_REQUIRED", error: problem.error };
  if (problem?.code === "RESERVED") return { code: "USERNAME_RESERVED", error: "That username is reserved." };
  if (problem?.code === "BLOCKED") return { code: "USERNAME_NOT_ALLOWED", error: "That username is not allowed." };
  return null;
}

async function currentUsername(clerkId: string): Promise<string | null> {
  const [row] = await db.select({ username: users.username }).from(users).where(eq(users.clerkId, clerkId)).limit(1);
  return row?.username ?? null;
}

const USERNAME_RESERVED = { error: "That username is reserved.", code: "USERNAME_RESERVED" } as const;

/** @brandthread and its look-alikes are reserved — unless the caller already holds that handle. */
function isReservedForCaller(uname: string, holderClerkId: string | null | undefined, callerClerkId: string): boolean {
  return holderClerkId !== callerClerkId && isPlatformImpersonationHandle(uname);
}

// ─── POST /api/auth/sync ──────────────────────────────────────────────────────
// Create or update the user record from Clerk data.
router.post("/sync", requireAuth, validateRequest({ body: syncBodySchema }), async (req, res) => {
  const clerkUserId = (req as any).clerkUserId as string;
  try {
    const preferredName = normalizeProfileName(req.body?.name);
    if (req.body?.name !== undefined && !preferredName) {
      res.status(400).json({ error: "name must not be blank" });
      return;
    }

    const clerkUser = await clerkClient.users.getUser(clerkUserId);
    const email = getClerkEmailAddress(clerkUser);
    for (const address of clerkUser.emailAddresses) {
      if (await isUnderageEmailBlocked(address.emailAddress)) {
        await eraseUnderageAccount(clerkUserId).catch(() => {
          req.log?.error("Underage erasure pending retry");
        });
        res.status(403).json({ error: UNDER_13_MESSAGE, code: "AGE_UNDER_13" });
        return;
      }
    }
    const clerkName =
      [clerkUser.firstName, clerkUser.lastName].filter(Boolean).join(" ") ||
      email.split("@")[0];
    // OAuth providers can leave a generated or incomplete display name. The
    // onboarding value belongs to the authenticated person and is therefore the
    // authoritative value for this initial local profile.
    const name = preferredName ?? clerkName;
    const avatarUrl = clerkUser.imageUrl;

    // Sync runs both during app startup and explicitly during onboarding. Use a
    // conflict-safe insert so concurrent first requests cannot turn a real
    // account into a transient 500/error screen.
    const syncOnce = () => db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(users)
        .values({
          clerkId: clerkUserId,
          email,
          name,
          displayName: name,
          accountType: null,
          avatarUrl,
          role: "owner",
        })
        .onConflictDoNothing({ target: users.clerkId })
        .returning();

      if (inserted) {
        await awardLoyaltyPointsOnce({
          buyerId: clerkUserId,
          points: 100,
          source: "signup",
          referenceId: clerkUserId,
          note: "Welcome to Brandthread",
        }, tx);
        return { user: inserted, created: true, deletionCancelled: false };
      }

      const [existing] = await tx
        .select()
        .from(users)
        .where(eq(users.clerkId, clerkUserId))
        .limit(1);
      if (!existing) throw new Error("User sync conflict did not yield a user record");
      // Inside the 30-day grace window the person may still sign in (to
      // restore); only a purged tombstone is gone for good.
      if (existing.deletedAt) {
        const error = new Error("This account has been deleted");
        (error as any).statusCode = 410;
        throw error;
      }

      const updates: Record<string, unknown> = {
        email: preserveExistingEmail(email, existing.email),
        avatarUrl,
        updatedAt: new Date(),
      };
      // Signing back in during the grace period cancels the deletion, except
      // for a login whose other profile is still in use: signing in is how
      // the person reaches that profile (restore stays explicit).
      const cancellation = existing.deletionRequestedAt && await isLoginWithLiveSiblings(clerkUserId)
        ? null
        : graceSyncUpdates(existing);
      const cancelledDeletion = cancellation !== null;
      if (cancellation) Object.assign(updates, cancellation);
      if (preferredName) {
        updates.name = preferredName;
        // Preserve a deliberately edited display name, but initialize it for
        // legacy/local rows that only had the raw name field.
        if (!existing.displayName || existing.displayName === existing.name) {
          updates.displayName = preferredName;
        }
      }
      const [updated] = await tx
        .update(users)
        .set(updates)
        .where(eq(users.clerkId, clerkUserId))
        .returning();
      if (!updated) throw new Error("User record disappeared during sync");
      return { user: updated, created: false, deletionCancelled: cancelledDeletion };
    });
    let synced: Awaited<ReturnType<typeof syncOnce>>;
    try {
      synced = await syncOnce();
    } catch (err) {
      // The email may still sit on a local row whose Clerk user was deleted or
      // moved to another email. Clerk verified this person owns it, so free a
      // stale claim and retry once; a live owner still gets EMAIL_TAKEN below.
      if (
        isEmailUniqueViolation(err)
        && await releaseStaleEmailClaims(email, clerkUserId, (id) => clerkClient.users.getUser(id))
      ) {
        req.log.warn({ clerkUserId }, "Released a stale local email claim during sync");
        synced = await syncOnce();
      } else {
        throw err;
      }
    }
    const { user, created, deletionCancelled } = synced;
    if (deletionCancelled) void resumeSubscriptionAfterRestore(clerkUserId, req.log);
    res.status(created ? 201 : 200).json({ ...user, deletionCancelled });
    // New-device sign-in alert (lib/security/signInAlerts.ts); never delays or fails sync.
    if (user.ageBand === "13_17" || user.ageBand === "18_plus") {
      void noteSignIn(clerkUserId, getAuth(req).sessionId ?? null, req.log);
    }
  } catch (err) {
    if ((err as any)?.statusCode === 410) {
      // A deleted profile whose login still owns another profile: the app
      // switches there instead of signing the person out.
      const otherProfiles = await activeSiblingIds(clerkUserId).catch(() => [] as string[]);
      res.status(410).json({ error: "This account has been deleted.", hasOtherProfiles: otherProfiles.length > 0 });
      return;
    }
    // A brand-new Clerk user (different clerkId) whose email collides,
    // case-insensitively, with an existing local account — Clerk itself
    // allows this in some configurations (e.g. two verified addresses that
    // only differ by case). Never silently attach this session to the
    // other account; the person must log into the account that already
    // owns that email.
    if (isEmailUniqueViolation(err)) {
      res.status(409).json({
        error: "An account with this email already exists. Log in instead.",
        code: "EMAIL_TAKEN",
      });
      return;
    }
    req.log.error({ err, clerkUserId }, "Failed to sync user");
    res.status(500).json({ error: "Failed to sync user" });
  }
});

// ─── POST /api/auth/data-export ─────────────────────────────────────────────
// Immediate authenticated portability export. The server derives ownership
// from Clerk and never accepts a user ID from the client.
// Account / security bodies. Endpoints that take no input accept only an empty
// object (the mobile client sends `{}`), so stray fields are rejected.
const emptyBodySchema = z.preprocess((value) => value ?? {}, z.object({}).strict());
const dataExportBodySchema = looseBody({
  include: cappedList(50, 100),
});
const accountDeletionBodySchema = looseBody({
  confirmation: cappedUnknown(100),
  password:     cappedUnknown(1_024),
  code:         cappedUnknown(100),
});

router.post("/data-export", requireAuth, rateLimit("expensive"), validateRequest({ body: dataExportBodySchema }), async (req, res) => {
  const clerkUserId = (req as any).clerkUserId as string;
  const requested = Array.isArray(req.body?.include) ? req.body.include : ["profile", "orders", "messages"];
  const allowed = new Set(["profile", "orders", "messages"]);
  const include = [...new Set(requested.filter((key: unknown): key is string => typeof key === "string" && allowed.has(key)))];
  if (include.length === 0) {
    res.status(400).json({ error: "Select at least one export category." });
    return;
  }

  try {
    const result = await buildAccountDataExport(clerkUserId, include as string[]);

    const exportedAt = new Date().toISOString();
    res.setHeader("Content-Disposition", `attachment; filename="brandthread-my-data-${Date.now()}.json"`);
    res.json({ exportedAt, include, ...result });
  } catch (err) {
    req.log.error({ err, clerkUserId }, "Failed to export account data");
    res.status(500).json({ error: "Could not generate your data export." });
  }
});

// ─── GET /api/auth/account/deletion-check ───────────────────────────────────
// Tells the app, before the person confirms, whether anything must be settled
// first (open orders, held drop funds, disputes…) and exactly what deletion
// removes versus what the law requires us to keep.
router.get("/account/deletion-check", requireAuth, async (req, res) => {
  const clerkUserId = (req as any).clerkUserId as string;
  try {
    const [account] = await db.select({ accountType: users.accountType, deletedAt: users.deletedAt, deletionCancelledAt: users.deletionCancelledAt })
      .from(users).where(eq(users.clerkId, clerkUserId)).limit(1);
    if (!account) {
      res.status(404).json({ error: "Account record was not found." });
      return;
    }
    const [blockers, reauth, reauthOptions, subscription] = await Promise.all([
      getDeletionBlockers(clerkUserId),
      getReauthMethod(clerkUserId),
      getReauthOptions(clerkUserId, reauthContext(req)),
      getDeletionSubscription(clerkUserId),
    ]);
    const isSeller = account.accountType === "seller";
    const subscriptionCopy = deletionSubscriptionCopy(subscription);
    res.json({
      canDelete: blockers.length === 0,
      accountType: account.accountType,
      graceDays: DELETION_GRACE_DAYS,
      reauth,
      // Password-less accounts: every way they can confirm it's them (QA-0074).
      reauthOptions: reauth === "password" ? null : reauthOptions,
      // Store-billed plans keep renewing unless the person cancels in the store (QA-0073).
      subscriptionNotice: subscriptionCopy.notice,
      deletionCancelledAt: recentDeletionCancellation(account.deletionCancelledAt),
      blockers,
      willDelete: [
        "Your profile, posts, comments and messages",
        "Your saved items, addresses and settings",
        ...(isSeller ? ["Your storefront and product listings"] : []),
        ...subscriptionCopy.willDelete,
        "Your sign-in",
      ],
      willRetain: [
        "Order, payment and tax records, without your name and address, as the law requires",
      ],
    });
  } catch (err) {
    req.log.error({ err, clerkUserId }, "Deletion eligibility check failed");
    res.status(500).json({ error: "We couldn't check your account right now. Try again." });
  }
});

// ─── POST /api/auth/account/deletion-code ───────────────────────────────────
// Re-auth for accounts without a password (Google/Apple sign-in): emails a
// hashed, single-use, 15-minute code that DELETE /account then requires.
router.post("/account/deletion-code", requireAuth, rateLimit("authentication"), validateRequest({ body: emptyBodySchema }), async (req, res) => {
  const clerkUserId = (req as any).clerkUserId as string;
  try {
    const [account] = await db.select({ email: users.email, deletedAt: users.deletedAt })
      .from(users).where(eq(users.clerkId, clerkUserId)).limit(1);
    if (!account || account.deletedAt) {
      res.status(404).json({ error: "Account record was not found." });
      return;
    }
    const result = await issueDeletionCode(clerkUserId, account.email);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error, code: result.code });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err, clerkUserId }, "Account deletion code request failed");
    res.status(502).json({ error: "We couldn't send the code. Try again in a moment.", code: "MAIL_SEND_FAILED" });
  }
});

// ─── DELETE /api/auth/account ───────────────────────────────────────────────
// Schedules deletion with a 30-day grace period. Needs the typed confirmation
// AND fresh proof of identity (password, or an emailed code for password-less
// accounts). The account is hidden immediately and every session is revoked;
// the hard delete happens in jobs/accountPurge.ts (purgeAccount), which keeps
// the user row as a tombstone so an old app cannot re-create it via /sync.
// Exported so the public email-link flow can use the same scheduling, blocker,
// and notification behavior after verifying ownership of the email address.
export async function accountDeletionHandler(req: Request, res: Response) {
  const clerkUserId = (req as any).clerkUserId as string;
  if (!hasDeletionConfirmation(req.body)) {
    res.status(400).json({ error: 'Type DELETE exactly to delete your account.' });
    return;
  }

  try {
    const [account] = await db.select({
      id: users.id, deletedAt: users.deletedAt,
      deletionRequestedAt: users.deletionRequestedAt, deletionScheduledFor: users.deletionScheduledFor,
    }).from(users).where(eq(users.clerkId, clerkUserId)).limit(1);
    if (!account) {
      res.status(404).json({ error: "Account record was not found." });
      return;
    }

    // Already purged but Clerk removal failed earlier: finish it.
    if (account.deletedAt) {
      await clerkClient.users.deleteUser(clerkUserId);
      res.json({ ok: true, purged: true });
      return;
    }
    // Idempotent: a repeated request keeps the original date.
    if (isPendingDeletion(account)) {
      res.json({ ok: true, scheduledFor: account.deletionScheduledFor?.toISOString() ?? null, graceDays: DELETION_GRACE_DAYS });
      return;
    }

    const emailLinkVerified = (req as Request & { deletionEmailVerified?: boolean }).deletionEmailVerified === true;
    const reauth = emailLinkVerified
      ? { ok: true as const }
      : await verifyDeletionReauth(clerkUserId, req.body ?? {}, reauthContext(req));
    if (!reauth.ok) {
      res.status(reauth.status).json({ error: reauth.error, code: reauth.code });
      return;
    }

    // Never strand a buyer or a seller's customers: open orders, held drop
    // funds, disputes and in-flight payouts must be settled first. Checked
    // again when the grace period ends.
    const blockers = await getDeletionBlockers(clerkUserId);
    if (blockers.length > 0) {
      res.status(409).json({
        error: "Settle the items below before deleting your account.",
        code: "DELETION_BLOCKED",
        blockers,
      });
      return;
    }

    // A deleted account is never charged again (QA-0073): stop Stripe renewal
    // before scheduling, so a Stripe failure leaves nothing half-done.
    const subscription = await getDeletionSubscription(clerkUserId);
    if (subscription?.provider === "stripe") {
      try {
        await stopRenewalForDeletion(subscription.subscriptionId);
      } catch (err) {
        req.log.error({ err, clerkUserId }, "Could not stop subscription renewal for account deletion");
        res.status(502).json({
          error: "We couldn't cancel your Brandthread plan, so your account wasn't deleted. Try again in a moment.",
          code: "SUBSCRIPTION_CANCEL_FAILED",
        });
        return;
      }
    }

    const keepsLogin = await isLoginWithLiveSiblings(clerkUserId);
    const scheduledFor = await scheduleAccountDeletion(clerkUserId);
    try {
      // Deleting one profile keeps the other: the login's sessions are how
      // the person still reaches their remaining profile.
      if (!keepsLogin) await revokeAllSessions(clerkUserId);
    } catch (err) {
      // The account is already hidden and scheduled; a failed revoke must not
      // report the whole request as failed.
      req.log.warn({ err, clerkUserId }, "Could not revoke sessions after scheduling account deletion");
    }
    res.json({ ok: true, scheduledFor: scheduledFor?.toISOString() ?? null, graceDays: DELETION_GRACE_DAYS });
    // The DB's conditional update is the cross-request claim. Repeats and
    // concurrent requests which did not schedule anything never revoke again.
    if (scheduledFor) {
      const revoke = () => { void revokeAppleSignInAfterDeletion(clerkUserId, req.body?.appleAuthorizationCode); };
      // The public email-link adapter captures this handler's response. It
      // must finish its own request bookkeeping before running side effects.
      const deferred = (req as Request & { deletionSuccessEffects?: (() => void)[] }).deletionSuccessEffects;
      if (deferred) deferred.push(revoke);
      else revoke();
    }
  } catch (err) {
    req.log.error({ err, clerkUserId }, "Account deletion failed");
    res.status(502).json({
      error: "We couldn't schedule your account deletion. Try again or contact support.",
    });
  }
}
router.delete("/account", requireAuth, rateLimit("authentication"), validateRequest({ body: accountDeletionBodySchema }), accountDeletionHandler);

// ─── POST /api/auth/account/restore ─────────────────────────────────────────
// Explicit cancel for API clients; signing back in (POST /auth/sync) also cancels.
router.post("/account/restore", requireAuth, validateRequest({ body: emptyBodySchema }), async (req, res) => {
  const clerkUserId = (req as any).clerkUserId as string;
  try {
    const restored = await restoreAccount(clerkUserId);
    if (!restored) {
      res.status(409).json({ error: "This account isn't scheduled for deletion.", code: "NOT_PENDING_DELETION" });
      return;
    }
    await resumeSubscriptionAfterRestore(clerkUserId, req.log);
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err, clerkUserId }, "Account restore failed");
    res.status(502).json({ error: "We couldn't restore your account. Try again." });
  }
});

// ─── POST /api/auth/legal-acceptance ─────────────────────────────────────────
// Records that the person agreed to the Terms of Service, Community Guidelines
// and Privacy Policy version shown to them (sign-up checkbox or update prompt).
const legalAcceptanceSchema = z.object({
  version: z.string().trim().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:\.[0-9]+)?$/),
  source: z.enum(LEGAL_ACCEPTANCE_SOURCES).optional(),
}).passthrough();

router.post("/legal-acceptance", requireAuth, validateRequest({ body: legalAcceptanceSchema }), async (req, res) => {
  const clerkUserId = (req as any).clerkUserId as string;
  const { version, source } = req.body as { version: string; source?: LegalAcceptanceSource };
  const acceptedAt = new Date();
  // Latest agreement on the user row, plus one history row per version.
  const found = await db.transaction((tx) =>
    recordLegalAcceptance(tx, { clerkId: clerkUserId, version, source, acceptedAt }));
  if (!found) {
    res.status(404).json({ error: "User not found — call POST /auth/sync first" });
    return;
  }
  res.json({ termsVersion: version, termsAcceptedAt: acceptedAt.toISOString() });
});

async function noteSignIn(userId: string, sessionId: string | null, log?: { warn(o: object, m: string): void }) {
  if (!sessionId) return;
  try {
    const session = await clerkClient.sessions.getSession(sessionId);
    await recordSignIn(dbSignInDeps, { userId, sessionId, activity: session.latestActivity ?? null });
  } catch (err) {
    log?.warn({ err, userId }, "New-device sign-in check failed");
  }
}

// ─── Sessions (Login Activity) ───────────────────────────────────────────────
// Real Clerk sessions for the signed-in person, with the device, browser and
// approximate location Clerk recorded for each one.
function describeSession(session: Awaited<ReturnType<typeof clerkClient.sessions.getSessionList>>["data"][number], currentSessionId: string | null) {
  const activity = session.latestActivity;
  const deviceType = activity?.deviceType?.trim() || null;
  const browser = [activity?.browserName, activity?.browserVersion?.split(".")[0]].filter(Boolean).join(" ") || null;
  const location = [activity?.city, activity?.country].filter(Boolean).join(", ") || null;
  const isMobile = !!activity?.isMobile;
  return {
    id: session.id,
    current: session.id === currentSessionId,
    status: session.status,
    device: deviceType ?? (isMobile ? "Mobile device" : browser ? "Computer" : "Unknown device"),
    browser,
    isMobile,
    location,
    ipAddress: activity?.ipAddress ?? null,
    lastActiveAt: new Date(session.lastActiveAt).toISOString(),
    createdAt: new Date(session.createdAt).toISOString(),
  };
}

router.get("/sessions", requireAuth, async (req, res) => {
  const clerkUserId = (req as any).clerkUserId as string;
  const currentSessionId = getAuth(req).sessionId ?? null;
  try {
    const list = await clerkClient.sessions.getSessionList({ userId: clerkUserId, status: "active", limit: 50 });
    const sessions = list.data
      .map((session) => describeSession(session, currentSessionId))
      .sort((a, b) => Number(b.current) - Number(a.current) || b.lastActiveAt.localeCompare(a.lastActiveAt));
    res.json({ sessions });
  } catch (err) {
    req.log.error({ err, clerkUserId }, "Failed to list sessions");
    res.status(502).json({ error: "We couldn't load your sign-in activity. Try again." });
  }
});

router.delete("/sessions/:sessionId", requireAuth, async (req, res) => {
  const clerkUserId = (req as any).clerkUserId as string;
  const sessionId = String(req.params.sessionId);
  try {
    const session = await clerkClient.sessions.getSession(sessionId);
    if (session.userId !== clerkUserId) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    await clerkClient.sessions.revokeSession(sessionId);
    res.json({ ok: true, revoked: 1 });
  } catch (err) {
    req.log.error({ err, clerkUserId, sessionId }, "Failed to revoke session");
    res.status(502).json({ error: "We couldn't sign out that device. Try again." });
  }
});

router.post("/sessions/revoke-others", requireAuth, validateRequest({ body: emptyBodySchema }), async (req, res) => {
  const clerkUserId = (req as any).clerkUserId as string;
  const currentSessionId = getAuth(req).sessionId ?? null;
  try {
    const list = await clerkClient.sessions.getSessionList({ userId: clerkUserId, status: "active", limit: 100 });
    const others = list.data.filter((session) => session.id !== currentSessionId);
    await Promise.all(others.map((session) => clerkClient.sessions.revokeSession(session.id)));
    res.json({ ok: true, revoked: others.length });
  } catch (err) {
    req.log.error({ err, clerkUserId }, "Failed to revoke other sessions");
    res.status(502).json({ error: "We couldn't sign out your other devices. Try again." });
  }
});

// ─── PATCH /api/auth/onboarding ───────────────────────────────────────────────
// Save brand setup answers. Completion is committed separately only after every
// required role-specific write succeeds.
// Accepts optional username; validates format and uniqueness if provided.
router.patch("/onboarding", requireAuth, validateRequest({ body: onboardingBodySchema }), async (req, res) => {
  const clerkUserId = (req as any).clerkUserId as string;
  const profileProblem = await publicProfileProblem(clerkUserId, req.body);
  if (profileProblem) { res.status(400).json(profileProblem); return; }
  const { brandName, brandType, brandStage, sellModel, username } = req.body;

  if (!brandName || typeof brandName !== "string" || brandName.trim() === "") {
    res.status(400).json({ error: "brandName required" });
    return;
  }

  const updates: Record<string, any> = {
    brandName: brandName.trim(),
    ...(brandType && { brandType }),
    ...(brandStage && { brandStage }),
    ...(sellModel && { sellModel }),
    updatedAt: new Date(),
  };

  // Validate and persist username if provided
  if (username !== undefined) {
    const uname = String(username).trim().toLowerCase();
    const fmtErr = validateUsername(uname);
    if (fmtErr) {
      res.status(400).json({ error: fmtErr });
      return;
    }
    if ((await currentUsername(clerkUserId))?.toLowerCase() !== uname) {
      const contentProblem = await usernameContentProblem(uname, clerkUserId);
      if (contentProblem) {
        res.status(400).json({ error: contentProblem.error, code: contentProblem.code });
        return;
      }
    }
    const [taken] = await db
      .select({ clerkId: users.clerkId })
      .from(users)
      .where(eq(sql`lower(${users.username})`, uname))
      .limit(1);
    if (taken && taken.clerkId !== clerkUserId) {
      res.status(409).json({ error: "Username is already taken.", code: "USERNAME_TAKEN" });
      return;
    }
    if (isReservedForCaller(uname, taken?.clerkId, clerkUserId)) {
      res.status(400).json(USERNAME_RESERVED);
      return;
    }
    updates.username = uname;
  }

  try {
    const [updated] = await db
      .update(users)
      .set(updates)
      .where(eq(users.clerkId, clerkUserId))
      .returning();

    if (!updated) {
      res.status(404).json({ error: "User not found — call POST /auth/sync first" });
      return;
    }
    res.json(updated);
  } catch (err) {
    // The pre-check above has a race window (two requests picking the same
    // free username concurrently); the DB's own unique index is the real
    // guarantee. Map its violation to the same 409 the pre-check gives.
    if (isUsernameUniqueViolation(err)) {
      res.status(409).json({ error: "Username is already taken.", code: "USERNAME_TAKEN" });
      return;
    }
    req.log.error({ err, clerkUserId }, "Failed to save onboarding");
    res.status(500).json({ error: "Failed to save onboarding" });
  }
});

// ─── POST /api/auth/onboarding/complete ───────────────────────────────────────
// This is deliberately separate from profile writes. Mobile calls it only after
// every required role-specific server write succeeds, so a username collision
// or interrupted brand save can never make a later login skip unfinished setup.
router.post(
  "/onboarding/complete",
  requireAuth,
  validateRequest({ body: completeOnboardingBodySchema }),
  async (req, res) => {
    const clerkUserId = (req as any).clerkUserId as string;
    const accountType = req.body.accountType as "buyer" | "seller";
    const expectedClerkId = req.body.expectedClerkId as string | undefined;
    if (expectedClerkId && expectedClerkId !== clerkUserId) {
      (req as any).log?.warn(
        { requestedAccountType: accountType },
        "onboarding completion rejected after account context changed",
      );
      res.status(409).json({
        error: "The signed-in account changed before onboarding could be saved.",
        code: "ACCOUNT_CONTEXT_CHANGED",
      });
      return;
    }
    const result = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(users)
        .where(eq(users.clerkId, clerkUserId))
        .limit(1)
        .for("update");
      if (!existing) {
        return {
          status: 404,
          body: { error: "User not found — call POST /auth/sync first" },
        } as const;
      }
      if (existing.onboardingComplete && existing.accountType === accountType) {
        return {
          status: 200,
          body: existing,
          firstCompletion: false,
        } as const;
      }
      if (existing.onboardingComplete) {
        return {
          status: 409,
          body: {
            error: "The requested role does not match the completed onboarding role.",
            code: "ONBOARDING_ROLE_MISMATCH",
          },
        } as const;
      }
      if (existing.accountType !== accountType) {
        return {
          status: 409,
          body: {
            error: existing.accountType
              ? "The requested role does not match the saved onboarding role."
              : "Save the onboarding role before completing setup.",
            code: "ONBOARDING_ROLE_MISMATCH",
          },
        } as const;
      }
      if (accountType === "seller" && !bandMaySellOrEarn(existing.ageBand)) {
        return {
          status: 403,
          body: { error: AGE_RESTRICTED_MESSAGE, code: "AGE_RESTRICTED" },
        } as const;
      }
      const hasIdentity =
        existing.name.trim().length >= 2 &&
        (existing.displayName?.trim().length ?? 0) >= 2 &&
        (existing.username?.trim().length ?? 0) >= 3;
      const hasSellerBrand =
        accountType !== "seller" ||
        ((existing.brandName?.trim().length ?? 0) > 0 &&
          (existing.brandStage?.trim().length ?? 0) > 0);
      if (!hasIdentity || !hasSellerBrand) {
        return {
          status: 409,
          body: {
            error: "Required onboarding profile fields are incomplete.",
            code: "ONBOARDING_PROFILE_INCOMPLETE",
          },
        } as const;
      }

      // Invite-only launch mode (feature flag `inviteOnlySignup`, off by
      // default). Accounts that already finished onboarding returned above
      // (grandfathered); platform staff bypass.
      if (
        existing.role !== "admin" &&
        (await isInviteOnlyEnabled(tx)) &&
        !(await hasRedeemedAccessCode(clerkUserId, tx))
      ) {
        return {
          status: 403,
          body: {
            error: "An invite code is required to finish creating your account.",
            code: "INVITE_REQUIRED",
          },
        } as const;
      }

      // Founding Seller badge: the first 100 sellers get #1..#100 (no-op once full).
      if (accountType === "seller") await assignFoundingSellerNumber(tx, clerkUserId);

      const [updated] = await tx
        .update(users)
        .set({ onboardingComplete: true, updatedAt: new Date() })
        .where(eq(users.clerkId, clerkUserId))
        .returning();
      return { status: 200, body: updated, firstCompletion: true } as const;
    });
    if (result.status >= 400) {
      (req as any).log?.warn(
        {
          code: "code" in result.body ? result.body.code : undefined,
          requestedAccountType: accountType,
        },
        "onboarding completion rejected",
      );
    }
    // Brandthread Agent welcome — hooked here (not /auth/sync, which fires
    // before the user has picked buyer vs seller) so the welcome copy can be
    // role-specific from the first message. `createWelcomeConversationOnce`
    // is itself idempotent, so this is safe even if the client retries this
    // call. Fired after responding: it must never slow down or fail
    // onboarding completion.
    if (result.status === 200 && "firstCompletion" in result && result.firstCompletion) {
      const body = result.body as typeof users.$inferSelect;
      const profile = summarizeProfile({ ...body, brandName: null });
      void createWelcomeConversationOnce(clerkUserId, accountType, {
        name: profile.name,
        handle: body.username ? `@${body.username}` : "",
        initials: profile.initials,
        color: "#3D3D42",
      }).catch((err) => {
        (req as any).log?.error({ err, clerkUserId }, "Failed to send Brandthread Agent welcome");
      });
    }
    res.status(result.status).json(result.body);
  },
);

// ─── PATCH /api/auth/onboarding/buyer-preferences ─────────────────────────────
// Buyer preferences belong to the authenticated account, not the seller router.
router.patch(
  "/onboarding/buyer-preferences",
  requireAuth,
  validateRequest({ body: buyerPreferencesBodySchema }),
  async (req, res) => {
    const clerkUserId = (req as any).clerkUserId as string;
    const styleInterests = req.body.styleInterests as string[];
    const expectedClerkId = req.body.expectedClerkId as string;
    if (expectedClerkId !== clerkUserId) {
      (req as any).log?.warn(
        "buyer onboarding preferences rejected after account context changed",
      );
      res.status(409).json({
        error: "The signed-in account changed before preferences could be saved.",
        code: "ACCOUNT_CONTEXT_CHANGED",
      });
      return;
    }
    const [existing] = await db
      .select({ accountType: users.accountType })
      .from(users)
      .where(eq(users.clerkId, clerkUserId))
      .limit(1);
    if (!existing) {
      res.status(404).json({ error: "User not found — call POST /auth/sync first" });
      return;
    }
    if (existing.accountType !== "buyer") {
      (req as any).log?.warn(
        { savedAccountType: existing.accountType },
        "buyer onboarding preferences rejected",
      );
      res.status(409).json({
        error: "Save the buyer onboarding role before saving buyer preferences.",
        code: "ONBOARDING_ROLE_MISMATCH",
      });
      return;
    }
    await db.execute(sql`
      UPDATE users
      SET buyer_style_interests = ${JSON.stringify(styleInterests)}::jsonb,
          updated_at = now()
      WHERE clerk_id = ${clerkUserId}
    `);
    res.json({ ok: true });
  },
);

// ─── PATCH /api/auth/profile ──────────────────────────────────────────────────
// Update editable profile fields. Validates and enforces uniqueness on username.
router.patch("/profile", requireAuth, validateRequest({ body: profileBodySchema }), async (req, res) => {
  const clerkId = (req as any).clerkUserId as string;
  const profileProblem = await publicProfileProblem(clerkId, req.body);
  if (profileProblem) { res.status(400).json(profileProblem); return; }
  const {
    displayName, brandName, bio, website, name, username, accountType, appThemeId, appIconId, expectedClerkId,
    category, location, contactEmail, tags, socialLinks, pronouns, styleBadge,
  } = req.body as {
    displayName?: string;
    brandName?:   string;
    bio?:         string;
    website?:     string;
    name?:        string;
    username?:    string;
    accountType?: "buyer" | "seller";
    appThemeId?: string;
    appIconId?: string | null;
    expectedClerkId?: string;
    category?:     string;
    location?:     string;
    contactEmail?: string;
    tags?:         string[];
    socialLinks?:  Record<string, string>;
    pronouns?:     string | null;
    styleBadge?:   StyleBadge | null;
  };
  if (expectedClerkId && expectedClerkId !== clerkId) {
    (req as any).log?.warn("profile update rejected after account context changed");
    res.status(409).json({
      error: "The signed-in account changed before the profile could be saved.",
      code: "ACCOUNT_CONTEXT_CHANGED",
    });
    return;
  }

  const updates: Record<string, any> = { updatedAt: new Date() };
  if (displayName !== undefined) updates.displayName = displayName;
  if (brandName !== undefined) {
    const trimmedBrandName = String(brandName).trim();
    if (!trimmedBrandName) {
      res.status(400).json({ error: "brandName cannot be empty" });
      return;
    }
    updates.brandName = trimmedBrandName;
  }
  if (bio         !== undefined) updates.bio         = bio;
  if (website     !== undefined) updates.website     = website;
  if (name        !== undefined) updates.name        = name;
  if (accountType !== undefined) {
    if (accountType !== "buyer" && accountType !== "seller") {
      res.status(400).json({ error: "accountType must be buyer or seller" });
      return;
    }
    if (accountType === "seller" && await denyIfAgeRestricted(clerkId, res)) return;
    // One login = at most one buyer + one seller profile.
    try {
      await assertRoleAvailable(clerkId, accountType);
      await recordProfileRole(clerkId, accountType);
    } catch (err) {
      if (err instanceof ProfileRoleTakenError) {
        res.status(409).json({ error: `${err.message} Switch to it.`, code: err.code, role: err.role, profileClerkId: err.profileClerkId });
        return;
      }
      throw err;
    }
    updates.accountType = accountType;
  }
  if (appThemeId !== undefined) updates.appThemeId = appThemeId;
  if (appIconId !== undefined) {
    // Brushed silver / Chrome are earned with brand membership levels (lib/unlockableIcons.ts).
    if (appIconId && !(await canUseAppIcon(clerkId, appIconId))) {
      res.status(403).json({ error: "This icon unlocks with a higher membership level.", code: "ICON_LOCKED" });
      return;
    }
    updates.appIconId = appIconId;
  }
  if (category     !== undefined) updates.category     = category;
  if (location     !== undefined) updates.location     = location;
  if (contactEmail !== undefined) updates.contactEmail = contactEmail;
  if (tags         !== undefined) updates.tags         = tags;
  if (socialLinks  !== undefined) updates.socialLinks   = socialLinks;
  if (pronouns     !== undefined) updates.pronouns     = pronouns?.trim() || null;
  if (styleBadge   !== undefined) updates.styleBadge    = styleBadgeForStorage(styleBadge);

  // Username: format + uniqueness check + 14-day change cooldown
  if (username !== undefined) {
    const uname = String(username).trim().toLowerCase();
    if (uname !== "") {
      const fmtErr = validateUsername(uname);
      if (fmtErr) {
        res.status(400).json({ error: fmtErr });
        return;
      }
    }
    const [existingHandle] = await db
      .select({ username: users.username, usernameChangedAt: users.usernameChangedAt })
      .from(users)
      .where(eq(users.clerkId, clerkId))
      .limit(1);
    if (uname !== "" && (existingHandle?.username ?? "").toLowerCase() !== uname) {
      const contentProblem = await usernameContentProblem(uname, clerkId);
      if (contentProblem) {
        res.status(400).json({ error: contentProblem.error, code: contentProblem.code });
        return;
      }
    }
    const decision = decideUsernameChange({
      current: existingHandle?.username ?? null,
      requested: uname,
      changedAt: existingHandle?.usernameChangedAt ?? null,
    });
    if (decision.kind === "blocked") {
      const retryAfterSec = Math.max(1, Math.ceil((decision.nextChangeAt.getTime() - Date.now()) / 1000));
      res.setHeader("Retry-After", String(retryAfterSec));
      res.status(429).json({
        error: USERNAME_COOLDOWN_MESSAGE,
        code: "USERNAME_COOLDOWN",
        nextChangeAt: decision.nextChangeAt.toISOString(),
      });
      return;
    }
    if (decision.kind === "allowed") {
      if (uname === "") {
        // Allow clearing username
        updates.username = null;
      } else {
        // Check uniqueness — skip if this user already owns it
        const [taken] = await db
          .select({ clerkId: users.clerkId })
          .from(users)
          .where(eq(sql`lower(${users.username})`, uname))
          .limit(1);
        if (taken && taken.clerkId !== clerkId) {
          res.status(409).json({ error: "Username is already taken.", code: "USERNAME_TAKEN" });
          return;
        }
        if (isReservedForCaller(uname, taken?.clerkId, clerkId)) {
          res.status(400).json(USERNAME_RESERVED);
          return;
        }
        updates.username = uname;
      }
      if (decision.stamp) updates.usernameChangedAt = new Date();
    }
  }

  try {
    const updated = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(users)
        .set(updates)
        .where(eq(users.clerkId, clerkId))
        .returning();
      // Switching to selling here (not via onboarding/complete) still counts
      // toward the first 100 Founding Sellers.
      if (row && updates.accountType === "seller" && row.foundingSellerNumber == null) {
        const n = await assignFoundingSellerNumber(tx, clerkId);
        if (n != null) return { ...row, foundingSellerNumber: n };
      }
      return row;
    });

    if (!updated) {
      res.status(404).json({ error: "User not found" });
      return;
    }
    res.json({ ...updated, usernameNextChangeAt: usernameNextChangeAt(updated.usernameChangedAt)?.toISOString() ?? null });
  } catch (err) {
    // The pre-check above has a race window; the DB's own unique index is
    // the real guarantee. Map its violation to the same 409 the pre-check gives.
    if (isUsernameUniqueViolation(err)) {
      res.status(409).json({ error: "Username is already taken.", code: "USERNAME_TAKEN" });
      return;
    }
    req.log.error({ err, clerkId }, "Failed to update profile");
    res.status(500).json({ error: "Failed to update profile" });
  }
});

// ─── GET /api/auth/username/check ─────────────────────────────────────────────
// Real-time availability check. Returns { available: boolean, error?: string }.
// Requires auth so the current user's own username is never flagged as taken.
router.get("/username/check", requireAuth, async (req, res) => {
  const clerkUserId = (req as any).clerkUserId as string;
  const raw = queryText(req.query.username).trim().toLowerCase();

  const fmtErr = validateUsername(raw);
  if (fmtErr) {
    res.json({ available: false, error: fmtErr });
    return;
  }

  // The 14-day @handle change cooldown surfaces here so the edit screens can
  // explain it inline before anyone taps Save.
  const [ownHandle] = await db
    .select({ username: users.username, usernameChangedAt: users.usernameChangedAt })
    .from(users)
    .where(eq(users.clerkId, clerkUserId))
    .limit(1);
  if ((ownHandle?.username ?? "").toLowerCase() !== raw) {
    const contentProblem = await usernameContentProblem(raw, clerkUserId);
    if (contentProblem) {
      res.json({ available: false, code: contentProblem.code, error: contentProblem.error });
      return;
    }
  }
  const cooldown = decideUsernameChange({
    current: ownHandle?.username ?? null,
    requested: raw,
    changedAt: ownHandle?.usernameChangedAt ?? null,
  });
  if (cooldown.kind === "blocked") {
    res.json({
      available: false,
      code: "USERNAME_COOLDOWN",
      nextChangeAt: cooldown.nextChangeAt.toISOString(),
      error: USERNAME_COOLDOWN_MESSAGE,
    });
    return;
  }

  const [existing] = await db
    .select({ clerkId: users.clerkId })
    .from(users)
    .where(eq(sql`lower(${users.username})`, raw))
    .limit(1);

  if (existing && existing.clerkId !== clerkUserId) {
    res.json({ available: false, error: "Username is already taken." });
  } else if (isReservedForCaller(raw, existing?.clerkId, clerkUserId)) {
    res.json({ available: false, code: USERNAME_RESERVED.code, error: USERNAME_RESERVED.error });
  } else {
    res.json({ available: true });
  }
});

// ─── GET /api/auth/email/check ────────────────────────────────────────────────
// Proactive, case-insensitive email-availability check — used before starting
// a new account's signup (e.g. the account switcher's "Create new account"),
// so the person sees "An account with this email already exists. Log in
// instead." before burning a Clerk signup attempt, rather than only after.
// This never reveals which account owns the email, only that one does.
router.get("/email/check", requireAuth, rateLimit("authentication"), async (req, res) => {
  const raw = queryText(req.query.email).trim().toLowerCase();
  const parsed = requestPrimitives.email.safeParse(raw);
  if (!parsed.success) {
    res.json({ available: false, error: "Enter a valid email address." });
    return;
  }

  const [existing] = await db
    .select({ clerkId: users.clerkId })
    .from(users)
    .where(eq(sql`lower(${users.email})`, raw))
    .limit(1);

  if (existing) {
    res.json({
      available: false,
      error: "An account with this email already exists. Log in instead.",
      code: "EMAIL_TAKEN",
    });
  } else {
    res.json({ available: true });
  }
});

// ─── GET /api/auth/account-types ──────────────────────────────────────────────
// Bulk accountType lookup by Clerk user id, for the account switcher: Clerk's
// own session/user object carries no buyer/seller signal (that's local to
// this app), so an inactive signed-in session can't otherwise show its real
// role. Returns only the ids that exist locally; unknown ids are omitted.
router.get("/account-types", requireAuth, async (req, res) => {
  const raw = queryText(req.query.clerkIds).split(",").map((id) => id.trim()).filter(Boolean);
  if (raw.length === 0) {
    res.json({ accountTypes: {} });
    return;
  }
  const rows = await db
    .select({ clerkId: users.clerkId, accountType: users.accountType, username: users.username, avatarUrl: users.avatarUrl, displayName: users.displayName })
    .from(users)
    .where(inArray(users.clerkId, raw.slice(0, 8)));

  const accountTypes: Record<string, { accountType: string | null; username: string | null; avatarUrl: string | null; displayName: string | null; name: string }> = {};
  for (const row of rows) {
    accountTypes[row.clerkId] = {
      accountType: row.accountType,
      username: row.username,
      avatarUrl: row.avatarUrl,
      displayName: row.displayName,
      name: row.displayName?.trim() || (row.username ? `@${row.username}` : ""),
    };
  }
  res.json({ accountTypes });
});

// ─── GET /api/auth/privacy ────────────────────────────────────────────────────
// Returns the caller's server-side privacy settings.
router.get("/privacy", requireAuth, async (req, res) => {
  const clerkUserId = (req as any).clerkUserId as string;
  const [user] = await db
    .select({ dmPrivacy: users.dmPrivacy, isPrivate: users.isPrivate, accountType: users.accountType, readReceipts: users.readReceiptsEnabled, showActivityStatus: users.showActivityStatus, showSavesToFollowers: users.showSavesToFollowers, privacySettings: users.privacySettings })
    .from(users)
    .where(eq(users.clerkId, clerkUserId))
    .limit(1);
  res.json({
    dmPrivacy: user?.dmPrivacy ?? "requests",
    isPrivate: user?.isPrivate ?? false,
    readReceipts: user?.readReceipts ?? true,
    showActivityStatus: user?.showActivityStatus ?? true,
    showSavesToFollowers: user?.showSavesToFollowers ?? true,
    canBePrivate: user?.accountType === "buyer",
    settings: await privacySettingsOf(clerkUserId),
  });
});

// ─── PATCH /api/auth/privacy ─────────────────────────────────────────────────
// Update server-side privacy settings. Currently exposes dmPrivacy; extensible
// — add more fields here as the product grows.
router.patch("/privacy", requireAuth, validateRequest({ body: privacyBodySchema }), async (req, res) => {
  const clerkUserId = (req as any).clerkUserId as string;
  const { dmPrivacy, isPrivate, readReceipts, showActivityStatus, showSavesToFollowers, settings } = req.body as {
    dmPrivacy?: string; isPrivate?: boolean; readReceipts?: boolean; showActivityStatus?: boolean; showSavesToFollowers?: boolean; settings?: Record<string, unknown>;
  };

  const validDmPrivacy = ["requests", "followers_only"];
  if (dmPrivacy !== undefined && !validDmPrivacy.includes(dmPrivacy)) {
    res.status(400).json({ error: `dmPrivacy must be one of: ${validDmPrivacy.join(", ")}` });
    return;
  }

  const updates: Record<string, any> = { updatedAt: new Date() };
  const privacyPatch = { ...settings,
    ...(readReceipts !== undefined ? { readReceiptsEnabled: readReceipts } : {}),
    ...(showActivityStatus !== undefined ? { activityStatusVisible: showActivityStatus } : {}),
  };
  if (dmPrivacy !== undefined) updates.dmPrivacy = dmPrivacy;
  if (readReceipts !== undefined) updates.readReceiptsEnabled = readReceipts;
  if (showActivityStatus !== undefined) updates.showActivityStatus = showActivityStatus;
  if (showSavesToFollowers !== undefined) updates.showSavesToFollowers = showSavesToFollowers;
  if (Object.keys(privacyPatch).length > 0) {
    // Merge only the keys sent, so two screens saving different keys never clobber each other.
    updates.privacySettings = sql`COALESCE(${users.privacySettings}, '{}'::jsonb) || ${JSON.stringify(privacyPatch)}::jsonb`;
    if (typeof privacyPatch.readReceiptsEnabled === "boolean") updates.readReceiptsEnabled = privacyPatch.readReceiptsEnabled;
    if (typeof privacyPatch.activityStatusVisible === "boolean") updates.showActivityStatus = privacyPatch.activityStatusVisible;
  }

  if (isPrivate !== undefined) {
    const outcome = await applyPrivateAccountToggle(clerkUserId, isPrivate, updates,
      tx => mirrorAccountPrivacy(tx, clerkUserId, privacyPatch));
    if (outcome.status === "forbidden") {
      res.status(403).json({ error: "Only buyer accounts can be private.", code: "PRIVATE_NOT_ALLOWED" });
      return;
    }
    if (outcome.status === "opened") {
      const [after] = await db.select({ privacySettings: users.privacySettings }).from(users)
        .where(eq(users.clerkId, clerkUserId)).limit(1);
      res.json({
        dmPrivacy: outcome.row?.dmPrivacy ?? "requests",
        isPrivate: outcome.row?.isPrivate ?? false,
        settings: await privacySettingsOf(clerkUserId),
      });
      return;
    }
  }

  const [updated] = await db.transaction(async tx => {
    const rows = await tx
    .update(users)
    .set(updates)
    .where(eq(users.clerkId, clerkUserId))
    .returning({ dmPrivacy: users.dmPrivacy, isPrivate: users.isPrivate, readReceipts: users.readReceiptsEnabled, showActivityStatus: users.showActivityStatus, showSavesToFollowers: users.showSavesToFollowers, privacySettings: users.privacySettings });
    await mirrorAccountPrivacy(tx, clerkUserId, privacyPatch);
    return rows;
  });

  res.json({
    dmPrivacy: updated?.dmPrivacy ?? "requests",
    isPrivate: updated?.isPrivate ?? false,
    readReceipts: updated?.readReceipts ?? true,
    showActivityStatus: updated?.showActivityStatus ?? true,
    showSavesToFollowers: updated?.showSavesToFollowers ?? true,
    settings: await privacySettingsOf(clerkUserId),
  });
});

// ─── GET /api/auth/feed-gestures-tip ──────────────────────────────────────────
// Server-side source of truth for the buyer "Watching Threads" gesture coach
// mark: the version of the tip this user has already seen (0 = never).
router.get("/feed-gestures-tip", requireAuth, async (req, res) => {
  const clerkUserId = (req as any).clerkUserId as string;
  const [user] = await db
    .select({ seenVersion: users.feedGesturesTipSeenVersion })
    .from(users)
    .where(eq(users.clerkId, clerkUserId))
    .limit(1);
  res.json({ seenVersion: user?.seenVersion ?? 0 });
});

// ─── PATCH /api/auth/feed-gestures-tip ────────────────────────────────────────
// Records that the user has now seen a given version of the tip. Never
// lowers the stored version (a stale/older client can't un-mark it seen).
router.patch(
  "/feed-gestures-tip",
  requireAuth,
  validateRequest({ body: feedGesturesTipBodySchema }),
  async (req, res) => {
    const clerkUserId = (req as any).clerkUserId as string;
    const { version } = req.body as { version: number };

    const [updated] = await db
      .update(users)
      .set({
        feedGesturesTipSeenVersion: sql`GREATEST(${users.feedGesturesTipSeenVersion}, ${version})`,
        updatedAt: new Date(),
      })
      .where(eq(users.clerkId, clerkUserId))
      .returning({ seenVersion: users.feedGesturesTipSeenVersion });

    res.json({ seenVersion: updated?.seenVersion ?? version });
  },
);

// ─── GET /api/auth/me ────────────────────────────────────────────────────────
router.get("/me", requireAuth, async (req, res) => {
  const clerkUserId = (req as any).clerkUserId as string;
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.clerkId, clerkUserId))
    .limit(1);
  if (!user) {
    res.status(404).json({ error: "User not found — call POST /auth/sync first" });
    return;
  }
  res.json({ ...user, usernameNextChangeAt: usernameNextChangeAt(user.usernameChangedAt)?.toISOString() ?? null });
});

// ─── POST /api/auth/password-reset/request ──────────────────────────────────
// Server-issued, Resend-backed forgot-password code (Clerk remains the
// system of record for the credential itself — see /confirm below). Always
// responds with the same generic shape whether or not the account exists, so
// the endpoint can never be used to enumerate registered emails. The one
// exception is when mail isn't configured at all: nothing was sent, so we
// say so with a typed error rather than claim success.
router.post(
  "/password-reset/request",
  rateLimit("authentication"),
  validateRequest({ body: passwordResetRequestSchema }),
  async (req, res) => {
    const { email } = req.body as { email: string };

    if (!isMailerConfigured()) {
      req.log.warn(
        "Password reset requested but RESEND_API_KEY is not set — no email was sent",
      );
      // 422, not 503/500: the request itself is fine and nothing failed on the
      // server's end — mail is just not configured — so the mobile client's
      // generic "server unavailable" banner (triggered for >=500) shouldn't
      // fire; this screen shows its own inline copy for the typed code.
      res.status(422).json({
        error: "We can't send emails right now. Please try again shortly or contact support.",
        code: "MAIL_NOT_CONFIGURED",
      });
      return;
    }

    try {
      const emailBucket = await consumeRateLimitBucket(`password-reset-email:${hashResetCode(email.toLowerCase())}`, {
        ...RATE_LIMIT_POLICIES.authentication, windowMs: PASSWORD_RESET_CODE_TTL_MS, limit: 3,
      });
      if (emailBucket.count > 3) {
        res.json({ ok: true, message: "If an account exists with that email, we sent a password reset code." });
        return;
      }
      const list = await clerkClient.users.getUserList({ emailAddress: [email] });
      const clerkUser = list.data[0];
      if (clerkUser) {
        const code = generateResetCode();
        const issued = await db.transaction(async (tx) => {
          // Serialize issuance with completion for this email only, so a
          // concurrent resend cannot escape successful-reset invalidation.
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`password-reset:${hashResetCode(email)}`}))`);
          const recent = await tx.select({ id: passwordResetCodes.id }).from(passwordResetCodes)
            .where(and(eq(passwordResetCodes.email, email), sql`${passwordResetCodes.createdAt} > now() - interval '15 minutes'`));
          const active = await tx.select({ id: passwordResetCodes.id }).from(passwordResetCodes)
            .where(and(eq(passwordResetCodes.email, email), isNull(passwordResetCodes.usedAt), sql`${passwordResetCodes.expiresAt} > now()`))
            .orderBy(desc(passwordResetCodes.createdAt), desc(passwordResetCodes.id));
          const canIssue = recent.length < 3;
          for (const old of active.slice(canIssue ? 2 : 3)) {
            await tx.update(passwordResetCodes).set({ expiresAt: new Date() }).where(eq(passwordResetCodes.id, old.id));
          }
          if (!canIssue) return false;
          await tx.insert(passwordResetCodes).values({
            email,
            clerkId: clerkUser.id,
            codeHash: hashResetCode(code),
            expiresAt: new Date(Date.now() + PASSWORD_RESET_CODE_TTL_MS),
          });
          return true;
        });
        const sent = issued ? await sendPasswordResetEmail({ to: email, code }) : true;
        if (!sent) {
          req.log.warn({ email }, "Password reset email failed to send after code was issued");
        }
      }
    } catch (err) {
      req.log.error({ err, email }, "Password reset request failed");
      // Fall through to the generic response — never leak whether the
      // failure was account-existence-related or a transient error.
    }

    res.json({
      ok: true,
      message: "If an account exists with that email, we sent a password reset code.",
    });
  },
);

// ─── POST /api/auth/password-reset/confirm ───────────────────────────────────
// Verifies the caller's own hashed, single-use, 15-minute code, then — only
// after that check passes — sets the new password through Clerk's backend
// API. Clerk remains the sole holder of the credential; this route never
// stores or compares a plaintext password against anything but Clerk.
router.post(
  "/password-reset/confirm",
  rateLimit("authentication"),
  validateRequest({ body: passwordResetConfirmSchema }),
  async (req, res) => {
    const { email, code, newPassword } = req.body as {
      email: string;
      code: string;
      newPassword: string;
    };

    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      res.status(400).json({
        error: `Use at least ${MIN_PASSWORD_LENGTH} characters.`,
        code: "WEAK_PASSWORD",
      });
      return;
    }

    try {
      const now = new Date();
      const cutoff = new Date(now.getTime() - PASSWORD_RESET_CODE_TTL_MS);
      const codeHash = hashResetCode(code);
      // Include the submitted hash even outside the window to return an
      // explicit expiry error, without loading the email's whole history.
      const issued = await db
        .select()
        .from(passwordResetCodes)
        .where(sql`${passwordResetCodes.email} = ${email} AND
          (${passwordResetCodes.createdAt} >= ${cutoff} OR ${passwordResetCodes.codeHash} = ${codeHash})`)
        .orderBy(desc(passwordResetCodes.createdAt));
      const active = issued.filter((row) =>
        !row.usedAt && row.expiresAt.getTime() > now.getTime() && row.createdAt.getTime() >= cutoff.getTime());
      const matching = active.find((row) => row.codeHash === codeHash);

      if (!active.length) {
        const expired = issued.some((row) => !row.usedAt &&
          (row.expiresAt.getTime() <= now.getTime() || row.createdAt.getTime() < cutoff.getTime()));
        res.status(400).json({
          error: expired ? "That code has expired. Tap Resend to get a new one." : "That code isn't valid. Request a new one.",
          code: expired ? "CODE_EXPIRED" : "INVALID_CODE",
        });
        return;
      }
      // An earlier expired code must not be misreported as a typo just
      // because a newer, still-valid email has also been sent.
      if (!matching && issued.some((row) => !row.usedAt && row.codeHash === codeHash)) {
        res.status(400).json({
          error: "That code has expired. Tap Resend to get a new one.",
          code: "CODE_EXPIRED",
        });
        return;
      }
      // Only wrong code guesses spend the code budget. A correct code with
      // a rejected password (or a provider outage) is not a failed guess.
      if (!matching) {
        let anyAllowed = false;
        for (const row of active) {
          const attempts = await consumeRateLimitBucket(
            `password-reset-attempt:${row.id}`,
            { ...RATE_LIMIT_POLICIES.authentication, limit: PASSWORD_RESET_MAX_ATTEMPTS, windowMs: PASSWORD_RESET_CODE_TTL_MS },
          );
          if (attempts.count <= PASSWORD_RESET_MAX_ATTEMPTS) anyAllowed = true;
        }
        res.status(400).json({
          error: anyAllowed ? "That code isn't right. Check your email and try again." : "That code has expired. Tap Resend to get a new one.",
          code: anyAllowed ? "INVALID_CODE" : "TOO_MANY_ATTEMPTS",
        });
        return;
      }

      const claimed = await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`password-reset:${hashResetCode(email)}`}))`);
        const [fresh] = await tx.select().from(passwordResetCodes).where(sql`
          ${passwordResetCodes.id} = ${matching.id}
          AND ${passwordResetCodes.usedAt} IS NULL
        `).limit(1);
        if (!fresh) return false;
        const checkedAt = Date.now();
        if (fresh.expiresAt.getTime() <= checkedAt ||
          fresh.createdAt.getTime() < checkedAt - PASSWORD_RESET_CODE_TTL_MS) return "expired";
        const budget = await tx.execute(sql`SELECT request_count FROM rate_limit_buckets
          WHERE bucket_key = ${`password-reset-attempt:${fresh.id}`} AND expires_at > now()`);
        if (Number(budget.rows[0]?.request_count ?? 0) >= PASSWORD_RESET_MAX_ATTEMPTS) return "exhausted";
        await clerkClient.users.updateUser(fresh.clerkId, { password: newPassword, signOutOfOtherSessions: true });
        // All codes, not only the submitted one. The per-email lock prevents
        // two different codes from changing the password concurrently.
        await tx.update(passwordResetCodes).set({ usedAt: new Date() })
          .where(sql`${passwordResetCodes.email} = ${email} AND ${passwordResetCodes.usedAt} IS NULL`);
        return true;
      });
      if (claimed === "expired" || claimed === "exhausted") {
        res.status(400).json({
          error: "That code has expired. Tap Resend to get a new one.",
          code: claimed === "expired" ? "CODE_EXPIRED" : "TOO_MANY_ATTEMPTS",
        });
        return;
      }
      if (!claimed) {
        res.status(400).json({
          error: "That code isn't valid. Request a new one.",
          code: "INVALID_CODE",
        });
        return;
      }

      res.json({ ok: true });
    } catch (err) {
      const policyMessage = passwordPolicyMessage(err);
      if (policyMessage) {
        res.status(400).json({ error: policyMessage, code: "PASSWORD_REJECTED" });
        return;
      }
      req.log.error({ err, email }, "Password reset confirmation failed");
      res.status(502).json({
        error: "We couldn't reset your password right now. Try again.",
        code: "PASSWORD_RESET_FAILED",
      });
    }
  },
);

export default router;

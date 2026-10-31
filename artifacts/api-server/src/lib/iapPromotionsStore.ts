/**
 * Drizzle implementation of PromoStore plus the RevenueCat purchase lookup.
 * Kept apart from iapPromotions.ts so the rules there stay DB-free.
 */
import { ReplitConnectors } from "@replit/connectors-sdk";
import { and, desc, eq, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { adCampaigns, boosts, db, featuredSlots, iapPromotionPurchases, posts } from "@workspace/db";
import { checkPostMediaEligibility } from "../routes/boosts";
import { confirmFeaturedSlotPaidById } from "../routes/featured-slots";
import { estimateCampaignReach } from "./ads/reachEstimate";
import { loadReachModel } from "./ads/reachAudience";
import { promotionTransaction, type PromotionTx } from "./promotionTransaction";
import {
  findPurchaseInPayload,
  type ActivateResult,
  type PromoKind,
  type PromoStore,
  type PurchaseRow,
} from "./iapPromotions";

const AD_CAMPAIGN_BUDGET_MIN_CENTS = 500;
type PromoDb = Pick<typeof db, "select" | "insert" | "update" | "execute">;
/**
 * A purchase only becomes reusable credit once its own grant attempt has had
 * time to finish, so a credit can never be spent while the webhook / verify
 * call for that same transaction is still activating something with it.
 */
export const CREDIT_SETTLE_MS = 5 * 60_000;

function toRow(r: typeof iapPromotionPurchases.$inferSelect): PurchaseRow {
  return {
    transactionId: r.transactionId,
    appUserId: r.appUserId,
    ownerId: r.ownerId,
    productId: r.productId,
    kind: r.kind as PromoKind,
    amountCents: r.amountCents,
    targetId: r.targetId,
    grantedAt: r.grantedAt,
    refundedAt: r.refundedAt,
  };
}

async function activateBoost(id: string, paidAt: Date, executor: PromoDb): Promise<ActivateResult> {
  const [boost] = await executor.select().from(boosts).where(eq(boosts.id, id)).limit(1);
  if (!boost) return "ineligible";
  if (boost.status === "active" || boost.status === "in_review") return "already_active";
  if (boost.status !== "pending_payment" && boost.status !== "failed") return "ineligible";

  const [post] = await executor.select({
    userId: posts.userId, mediaType: posts.mediaType, mediaUrl: posts.mediaUrl,
    mediaUrls: posts.mediaUrls, mediaPaths: posts.mediaPaths, postStatus: posts.postStatus,
    scheduledAt: posts.scheduledAt, visibility: posts.visibility,
  }).from(posts).where(eq(posts.id, boost.targetId)).limit(1);
  if (!post) return "ineligible";
  const eligibility = checkPostMediaEligibility({
    ...post,
    mediaUrls: post.mediaUrls as string[] | null,
    mediaPaths: post.mediaPaths as string[] | null,
    visibility: post.visibility as { isPublic?: boolean } | null,
  });
  if (!eligibility.eligible) return "ineligible";

  // Same review gate as the Stripe rail: paid, but nothing serves until approved.
  if (boost.reviewStatus !== "approved") {
    const [inReview] = await executor.update(boosts).set({ status: "in_review", paidAt })
      .where(and(eq(boosts.id, id), inArray(boosts.status, ["pending_payment", "failed"]))).returning({ id: boosts.id });
    return inReview ? "activated" : "already_active";
  }

  const [updated] = await executor.update(boosts).set({
    status: "active",
    paidAt,
    startsAt: paidAt,
    endsAt: new Date(paidAt.getTime() + boost.durationDays * 86_400_000),
    spentCents: boost.budgetCents,
  }).where(and(eq(boosts.id, id), inArray(boosts.status, ["pending_payment", "failed"]))).returning({ id: boosts.id });
  // Lost the race to another delivery: it is active now.
  return updated ? "activated" : "already_active";
}

async function activateCampaign(id: string, paidAt: Date, executor: PromoDb): Promise<ActivateResult> {
  const [campaign] = await executor.select().from(adCampaigns).where(eq(adCampaigns.id, id)).limit(1);
  if (!campaign) return "ineligible";
  if (campaign.status === "active") return "already_active";
  if (!["draft", "pending_payment", "failed"].includes(campaign.status)) return "ineligible";
  // Same readiness rules as POST /ad-campaigns/:id/pay.
  if (campaign.mediaObjectPaths.length === 0 || !campaign.ctaKind
    || !campaign.formats || (campaign.formats as string[]).length === 0
    || campaign.budgetCents < AD_CAMPAIGN_BUDGET_MIN_CENTS) return "ineligible";

  const reach = estimateCampaignReach({
    totalBudgetCents: campaign.budgetCents, durationDays: campaign.durationDays, model: await loadReachModel(),
  });
  const [updated] = await executor.update(adCampaigns).set({
    status: "active",
    // Store purchases are refunded by Apple/Google, never pro-rata by us.
    paymentRail: "store",
    paidAmountCents: campaign.budgetCents,
    paidAt,
    startsAt: paidAt,
    endsAt: new Date(paidAt.getTime() + campaign.durationDays * 86_400_000),
    estimatedReachLow: reach.low,
    estimatedReachHigh: reach.high,
    updatedAt: new Date(),
  }).where(and(eq(adCampaigns.id, id), inArray(adCampaigns.status, ["draft", "pending_payment", "failed"])))
    .returning({ id: adCampaigns.id });
  return updated ? "activated" : "already_active";
}

async function activateFeatured(id: string, paidAt: Date, executor: PromoDb): Promise<ActivateResult> {
  const result = await confirmFeaturedSlotPaidById(id, paidAt, executor === db ? undefined : executor as PromotionTx);
  if (!result) return "ineligible";
  if (result.transitioned) return "activated";
  return result.slot.status === "in_review" || result.slot.status === "approved" ? "already_active" : "ineligible";
}

function makePromoStore(executor: PromoDb): PromoStore {
 const store: PromoStore = {
  async claimPurchase(row) {
    const [inserted] = await executor.insert(iapPromotionPurchases).values({
      transactionId: row.transactionId,
      appUserId: row.appUserId,
      ownerId: row.ownerId,
      productId: row.productId,
      kind: row.kind,
      amountCents: row.amountCents,
      source: row.source,
    }).onConflictDoNothing().returning();
    if (inserted) return { created: true, purchase: toRow(inserted) };
    const [existing] = await executor.select().from(iapPromotionPurchases)
      .where(eq(iapPromotionPurchases.transactionId, row.transactionId)).limit(1);
    return { created: false, purchase: toRow(existing) };
  },

  async findTarget(kind, ownerId, explicitId) {
    if (kind === "featured_slot") {
      const where = explicitId
        ? and(eq(featuredSlots.id, explicitId), eq(featuredSlots.sellerId, ownerId))
        : and(eq(featuredSlots.sellerId, ownerId), eq(featuredSlots.status, "pending_payment"));
      const [row] = await executor.select({ id: featuredSlots.id, budgetCents: featuredSlots.priceCents })
        .from(featuredSlots).where(where).orderBy(desc(featuredSlots.createdAt)).limit(1);
      return row ?? null;
    }
    if (kind === "boost") {
      const where = explicitId
        ? and(eq(boosts.id, explicitId), eq(boosts.sellerId, ownerId))
        : and(eq(boosts.sellerId, ownerId), eq(boosts.status, "pending_payment"));
      const [row] = await executor.select({ id: boosts.id, budgetCents: boosts.budgetCents })
        .from(boosts).where(where).orderBy(desc(boosts.createdAt)).limit(1);
      return row ?? null;
    }
    const where = explicitId
      ? and(eq(adCampaigns.id, explicitId), eq(adCampaigns.sellerId, ownerId))
      : and(eq(adCampaigns.sellerId, ownerId), eq(adCampaigns.status, "pending_payment"));
    const [row] = await executor.select({ id: adCampaigns.id, budgetCents: adCampaigns.budgetCents })
      .from(adCampaigns).where(where).orderBy(desc(adCampaigns.createdAt)).limit(1);
    return row ?? null;
  },

  activate: (kind, targetId, paidAt) => (
    kind === "boost" ? activateBoost(targetId, paidAt, executor)
      : kind === "featured_slot" ? activateFeatured(targetId, paidAt, executor)
        : activateCampaign(targetId, paidAt, executor)),

  async markGranted(transactionId, targetId, at) {
    await executor.update(iapPromotionPurchases)
      .set({ targetId, grantedAt: at })
      .where(and(eq(iapPromotionPurchases.transactionId, transactionId), isNull(iapPromotionPurchases.grantedAt), isNull(iapPromotionPurchases.refundedAt)));
  },

  async claimCredit(appUserId, kind, amountCents, targetId, at) {
    const settledBefore = new Date(at.getTime() - CREDIT_SETTLE_MS);
    const [row] = await executor.update(iapPromotionPurchases)
      .set({ targetId, grantedAt: at })
      .where(sql`${iapPromotionPurchases.id} = (
        SELECT id FROM iap_promotion_purchases
        WHERE app_user_id = ${appUserId} AND kind = ${kind} AND amount_cents = ${amountCents}
           AND granted_at IS NULL AND refunded_at IS NULL AND created_at < ${settledBefore}
        ORDER BY created_at ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )`)
      .returning({ transactionId: iapPromotionPurchases.transactionId });
    return row?.transactionId ?? null;
  },

  async releaseCredit(transactionId) {
    await executor.update(iapPromotionPurchases)
      .set({ targetId: null, grantedAt: null })
      .where(and(eq(iapPromotionPurchases.transactionId, transactionId), isNull(iapPromotionPurchases.refundedAt)));
  },

  async grantedPurchaseFor(kind, targetId) {
    const [row] = await executor.select({ transactionId: iapPromotionPurchases.transactionId })
      .from(iapPromotionPurchases)
      .where(and(
        eq(iapPromotionPurchases.kind, kind),
        eq(iapPromotionPurchases.targetId, targetId),
        isNotNull(iapPromotionPurchases.grantedAt),
        isNull(iapPromotionPurchases.refundedAt),
      ))
      .limit(1);
    return row?.transactionId ?? null;
  },
 };
 if (executor === db) store.atomic = work => promotionTransaction(tx => work(makePromoStore(tx)));
 return store;
}
export const drizzlePromoStore = makePromoStore(db);

/** Unspent store purchases (credit) a user can apply to their next promotion. */
export async function listPromotionCredits(appUserId: string, now = new Date()) {
  return db.select({
    kind: iapPromotionPurchases.kind,
    amountCents: iapPromotionPurchases.amountCents,
    productId: iapPromotionPurchases.productId,
  }).from(iapPromotionPurchases).where(and(
    eq(iapPromotionPurchases.appUserId, appUserId),
    isNull(iapPromotionPurchases.grantedAt),
    isNull(iapPromotionPurchases.refundedAt),
    lt(iapPromotionPurchases.createdAt, new Date(now.getTime() - CREDIT_SETTLE_MS)),
  )).orderBy(iapPromotionPurchases.createdAt);
}

/**
 * A boost / campaign / Featured slot paid through the store was rejected or
 * withdrawn before it ran: the store charge goes back to the seller as credit
 * (Apple / Google own refunds). Returns false when no store purchase funded it.
 */
export async function releasePromotionCreditForTarget(kind: "boost" | "ad_campaign" | "featured_slot", targetId: string): Promise<boolean> {
  const released = await promotionTransaction(tx => tx.update(iapPromotionPurchases)
    .set({ targetId: null, grantedAt: null })
    .where(and(eq(iapPromotionPurchases.kind, kind), eq(iapPromotionPurchases.targetId, targetId), isNull(iapPromotionPurchases.refundedAt)))
    .returning({ id: iapPromotionPurchases.id }));
  return released.length > 0;
}

/**
 * Reads the customer's purchases from RevenueCat (server-side, through the
 * same connector nativeEntitlements uses) and confirms this transaction exists.
 */
export async function lookupRevenueCatPurchase(appUserId: string, transactionId: string) {
  const projectId = process.env.REVENUECAT_PROJECT_ID;
  if (!projectId) throw new Error("REVENUECAT_PROJECT_ID is required to verify native purchases");
  const connectors = new ReplitConnectors();
  const base = `/v2/projects/${encodeURIComponent(projectId)}`;
  const [purchasesRes, productsRes] = await Promise.all([
    connectors.proxy("revenuecat", `${base}/customers/${encodeURIComponent(appUserId)}/purchases?limit=100`, {
      method: "GET", headers: { Accept: "application/json" },
    }),
    connectors.proxy("revenuecat", `${base}/products?limit=100`, { method: "GET", headers: { Accept: "application/json" } }),
  ]);
  const [purchasesText, productsText] = await Promise.all([purchasesRes.text(), productsRes.text()]);
  if (!purchasesRes.ok) throw new Error(`RevenueCat purchase lookup failed (${purchasesRes.status})`);
  if (!productsRes.ok) throw new Error(`RevenueCat product lookup failed (${productsRes.status})`);
  const products = (productsText ? JSON.parse(productsText) : {}) as { items?: Array<{ id?: string; store_identifier?: string }> };
  const storeIds = Object.fromEntries(
    (products.items ?? []).flatMap((p) => (p.id && p.store_identifier ? [[p.id, p.store_identifier]] : [])),
  );
  return findPurchaseInPayload(purchasesText ? JSON.parse(purchasesText) : {}, storeIds, transactionId);
}

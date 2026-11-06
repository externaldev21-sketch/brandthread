/**
 * Public (unauthenticated) product browsing endpoints for buyers.
 * Mounted at /api/public — no requireAuth middleware.
 */
import { attachQuoteData } from "../lib/quotedPosts";
import { attachPostExtras } from "../lib/postExtras";
import { Router } from "express";
import { locationsByPlaceId } from "../lib/places";
import { publicCoverFields } from "../lib/profileCover";
import { withStorefrontBannerAdopted } from "../lib/storefrontBanner";
import { resolveDevice } from "../lib/sellerInsights";
import { db, readDb, products, productVariants, users, drops, dropAlertSubscriptions, posts, postTaggedProducts, interactions, storefrontVisits, storeVisits, trendingCache, sellerRankingCache, boosts, orders, orderItems, follows, savedCollections, savedItems, searchLog } from "@workspace/db";
import { getAuth } from "@clerk/express";
import { effectiveDropLaunchAt } from "../lib/money/dropLaunch";
import { grantEarlyAccessMinutes } from "../lib/money/dropLaunch";
import { dropEarlyAccessGrants } from "@workspace/db";
import { isPastBuyer } from "../lib/money/dropAudience";
import { adaptSavedRows } from "../lib/savedItemAdapter";
import { fetchProductBadgeInfo } from "../lib/savedProductBadges";
import { eq, and, asc, desc, ne, inArray, notInArray, or, ilike, sql, count, gt, gte, lte, isNull, isNotNull, type SQL } from "drizzle-orm";
import { computeTrendingForToday, isCacheFresh } from "../jobs/computeTrending";
import { computeSellerRankingForToday, isSellerRankingCacheFresh } from "../jobs/computeSellerRanking";
import { ObjectStorageService } from "../lib/objectStorage";
import { requireAuth } from "../middlewares/requireAuth";
import { isUuid } from "../lib/uuid";
import { containsSearchPattern, normalizeSearchTerm } from "../lib/search";
import { TREND_RECENT_HOURS, TREND_WINDOW_HOURS, rankSearchTrends, type RankedTrend } from "../lib/searchTrends";
import { buildFacets, parseSearchFilters, type FacetRow } from "../lib/searchFilters";
import { getSellerVacationStatus } from "../lib/sellerAvailability";
import { deriveSellerVerified } from "../lib/sellerEligibility";
import { parseFeaturedHandles, shapeFeaturedBrands } from "../lib/onboardingFeaturedBrands";
import { brandProductsBySeller, photoBrandsFirst } from "../lib/discoverBrandProducts";
import { isPlatformImpersonationHandle } from "../lib/storeIdentity";
import { toPublicPost, toPublicProduct, toPublicSellerProfile, toPublicVariant } from "../lib/publicProfile";
import { matchesMutedWords } from "../lib/contentModerator";
import { officialPostVisibleTo, publicPostCondition, publicProfileLikes, visibleCommentCounts } from "../lib/postVisibility";
import { serveOfficialAvatar } from "../lib/officialSeed/avatar";
import { OFFICIAL_ACCOUNT_CLERK_ID } from "../lib/officialSeed/config";
import { attachCredits } from "../lib/officialSeed/credit";
import { blockedUserIds, isBlockedEitherWay, mutedPhrasesFor, notBlockedWith, optionalViewerId } from "../lib/safety";
import { viewerPostStates } from "../lib/viewerPostState";
import { taggedProductVisibleTo } from "../lib/productVisibility";
import { sellerRatingSummary, sellerSalesCount } from "../lib/sellerRating";
import { notHiddenFromViewer } from "../lib/ranking/notInterested";
import {
  paginationMetadata,
  parsePagination,
  setPaginationHeaders,
} from "../lib/pagination";
import { setPublicCacheHeaders, setViewerScopedCacheHeaders } from "../lib/httpCache";
import { computeRisingBrands } from "../lib/risingBrands";
import { applySalesToVariants } from "../lib/pricing/salesRuntime";
import { suggestedPostsSnoozed } from "../lib/interactionSettings";
import { remixCredits } from "../lib/remix";
import { productReadAccess } from "../lib/productPreviewAccess";
import { loadPublicProductTrust } from "../lib/publicProductTrust";
import { goneProductBody } from "../lib/goneProduct";
import { inPriceBand } from "../lib/productPageDetails";
import { getPriceHistory } from "../lib/priceHistory";
import { getStoreLanguage } from "../lib/storeLanguage";
import { postDimsPayload } from "../lib/mediaDimensions";
import { postDimsColumns } from "../lib/postDimsColumns";
import { sellerNameSql } from "../lib/sellerName";

// ─── In-flight guard for synchronous cache-miss computation ──────────────────
// Prevents concurrent requests from each triggering an independent full
// scoring pipeline when the cache is empty (e.g. right after midnight UTC or
// a fresh deploy before the 2-min warm job fires).  All concurrent waiters
// share the same Promise and get the result once it resolves.
let trendingInflight: Promise<void> | null = null;

// Same pattern for the Discover seller-ranking cache — see computeSellerRanking.ts.
let sellerRankingInflight: Promise<void> | null = null;

const router = Router();
const objectStorage = new ObjectStorageService();

// ─── ID resolution helper ─────────────────────────────────────────────────────
// Accepts either users.clerkId (Clerk subject string) or users.id (UUID).
// Returns the canonical clerkId for use in all downstream queries, or null
// when the account does not exist, is tombstoned, or has no accountType.
// This is the ONLY place DB-UUID → clerkId resolution happens for public reads.
//
// UUID shape: 8-4-4-4-12 hex chars separated by hyphens.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function resolveToClerkId(
  idOrClerkId: string,
  requiredAccountType?: "buyer" | "seller",
): Promise<string | null> {
  if (!idOrClerkId || typeof idOrClerkId !== "string") return null;

  const isUuid = UUID_PATTERN.test(idOrClerkId);
  const [user] = await db
    .select({
      clerkId:     users.clerkId,
      accountType: users.accountType,
      deletedAt:   users.deletedAt,
      deletionRequestedAt: users.deletionRequestedAt,
    })
    .from(users)
    .where(isUuid ? eq(users.id, idOrClerkId) : eq(users.clerkId, idOrClerkId))
    .limit(1);

  if (!user) return null;
  if (user.deletedAt || user.deletionRequestedAt) return null;
  if (requiredAccountType && user.accountType !== requiredAccountType) return null;
  return user.clerkId;
}

const SEARCH_SORTS = ["relevance", "price_asc", "price_desc", "newest"] as const;
type SearchSort = typeof SEARCH_SORTS[number];

function singleQueryValue(value: unknown): string | undefined | null {
  return value === undefined ? undefined : typeof value === "string" ? value : null;
}

function parseNonNegativeInteger(value: unknown, name: string, defaultValue?: number): number | { error: string } {
  const raw = singleQueryValue(value);
  if (raw === undefined && defaultValue !== undefined) return defaultValue;
  if (raw == null || !/^\d+$/.test(raw)) return { error: `${name} must be a nonnegative integer` };
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) return { error: `${name} must be a nonnegative integer` };
  return parsed;
}

function productTags(product: { tags: unknown; styleTags: unknown }): Set<string> {
  const tags = [
    ...(Array.isArray(product.tags) ? product.tags : []),
    ...(Array.isArray(product.styleTags) ? product.styleTags : []),
  ];
  return new Set(tags.filter((tag): tag is string => typeof tag === "string").map((tag) => tag.toLowerCase()));
}

/** Stable, intentionally simple ranking for the public related-products shelf. */
export function rankRelatedProducts<T extends {
  id: string; ownerId: string; category: string; tags: unknown; styleTags: unknown; createdAt: Date;
}>(current: T, candidates: T[], lowestPriceCents?: ReadonlyMap<string, number>): T[] {
  const currentTags = productTags(current);
  const overlap = (candidate: T) => [...productTags(candidate)].filter((tag) => currentTags.has(tag)).length;
  // Polish 102: within the same category, items in the same price band rank first.
  const currentPrice = lowestPriceCents?.get(current.id);
  const inBand = (candidate: T) => Number(inPriceBand(currentPrice, lowestPriceCents?.get(candidate.id)));
  return [...candidates].sort((a, b) => {
    const sellerDifference = Number(b.ownerId === current.ownerId) - Number(a.ownerId === current.ownerId);
    if (sellerDifference) return sellerDifference;
    const categoryDifference = Number(b.category === current.category) - Number(a.category === current.category);
    if (categoryDifference) return categoryDifference;
    const bandDifference = inBand(b) - inBand(a);
    if (bandDifference) return bandDifference;
    const overlapDifference = overlap(b) - overlap(a);
    if (overlapDifference) return overlapDifference;
    const newnessDifference = b.createdAt.getTime() - a.createdAt.getTime();
    return newnessDifference || a.id.localeCompare(b.id);
  });
}

// GET /api/public/products
// Optional query params: ?category=apparel&tag=streetwear&ownerId=user_xxx&limit=50&offset=0
router.get("/products", async (req, res) => {
  try {
    // Block-aware: a signed-in viewer's list omits blocked sellers, so it
    // must not be shared-cached.
    const viewerId = optionalViewerId(req);
    setViewerScopedCacheHeaders(res, viewerId);
    const category = singleQueryValue(req.query.category);
    const tag = singleQueryValue(req.query.tag);
    const ownerId = singleQueryValue(req.query.ownerId);
    const page = parsePagination(req.query, { limit: 50 });
    if (
      !page.success ||
      category === null ||
      tag === null ||
      ownerId === null ||
      (category?.length ?? 0) > 160 ||
      (tag?.length ?? 0) > 160 ||
      (ownerId?.length ?? 0) > 160
    ) {
      res.status(400).json({ error: "Invalid product list query", code: "VALIDATION_ERROR" });
      return;
    }
    const { limit: lim, offset: off } = page.data;
    // Profiles may only hold the users.id alias (e.g. from /u/:username) — the
    // shop list resolves it to the seller's Clerk ID like every public read.
    const resolvedOwnerId = ownerId && UUID_PATTERN.test(ownerId)
      ? await resolveToClerkId(ownerId, "seller")
      : ownerId;
    if (ownerId && !resolvedOwnerId) {
      setPaginationHeaders(res, page.data, 0, 0);
      res.json([]);
      return;
    }
    const whereClause = and(
      eq(products.status, "active"),
      isNull(products.deletedAt),
      resolvedOwnerId ? eq(products.ownerId, resolvedOwnerId) : undefined,
      notBlockedWith(viewerId, products.ownerId),
      category ? eq(products.category, category) : undefined,
      tag
        ? or(
          sql`${products.tags}::jsonb @> ${JSON.stringify([tag])}::jsonb`,
          sql`${products.styleTags}::jsonb @> ${JSON.stringify([tag])}::jsonb`,
        )
        : undefined,
    );

    const [rows, [{ total }]] = await Promise.all([
      db
        .select()
        .from(products)
        .where(whereClause)
        .orderBy(desc(products.createdAt), asc(products.id))
        .limit(lim)
        .offset(off),
      db.select({ total: count() }).from(products).where(whereClause),
    ]);
    const filtered = rows;
    setPaginationHeaders(res, page.data, rows.length, Number(total));

    if (filtered.length === 0) {
      res.json([]);
      return;
    }

    // Attach variants
    const productIds = filtered.map((p) => p.id);

    // Fire-and-forget: increment impressions_count for every active product boost
    // whose targetId appears in this page. Mirrors the same pattern used in the
    // authenticated post feed so product boosts report real delivery counts.
    {
      const now = new Date();
      db.select({ id: boosts.id })
        .from(boosts)
        .where(and(
          eq(boosts.targetType, "product"),
          eq(boosts.status, "active"),
          gte(boosts.endsAt, now),
          inArray(boosts.targetId, productIds),
        ))
        .then((activeBoostRows) => {
          if (activeBoostRows.length > 0) {
            db.update(boosts)
              .set({ impressionsCount: sql`${boosts.impressionsCount} + 1` })
              .where(inArray(boosts.id, activeBoostRows.map((b) => b.id)))
              .catch(() => {});
          }
        })
        .catch(() => {});
    }
    const variants = await applySalesToVariants(filtered, await db
      .select()
      .from(productVariants)
      .where(inArray(productVariants.productId, productIds)));

    const variantsByProduct: Record<string, typeof variants> = {};
    for (const v of variants) {
      if (!variantsByProduct[v.productId]) variantsByProduct[v.productId] = [];
      variantsByProduct[v.productId].push(v);
    }

    // Attach seller display name (best-effort; null if seller row not found)
    const ownerIds = [...new Set(filtered.map((p) => p.ownerId))];
    const sellerRows = ownerIds.length > 0
      ? await db.select({ clerkId: users.clerkId, displayName: sellerNameSql, verified: users.verified, verificationStatus: users.verificationStatus, activeStanding: users.activeStanding, policyRestricted: users.policyRestricted })
          .from(users)
          .where(inArray(users.clerkId, ownerIds))
      : [];
    const sellerMap = Object.fromEntries(sellerRows.map((u) => [u.clerkId, u]));

    const result = filtered.map((p) => ({
      ...p,
      sellerDisplayName: sellerMap[p.ownerId]?.displayName ?? null,
      sellerVerified: sellerMap[p.ownerId] ? deriveSellerVerified(sellerMap[p.ownerId]) : false,
      variants: (variantsByProduct[p.id] ?? []).map(toPublicVariant),
    }));

    res.json(result);
  } catch (err) {
    req.log.error({ err }, "Failed to fetch public products");
    res.status(500).json({ error: "Failed to fetch products" });
  }
});

// GET /api/public/products/high-demand
// Product-backed demand only: real reservation demand, optionally qualified by
// low remaining inventory. This must remain above /products/:id.
router.get("/products/high-demand", async (req, res) => {
  const parsedLimit = parseNonNegativeInteger(req.query.limit, "limit", 6);
  if (typeof parsedLimit !== "number" || parsedLimit < 1) {
    return res.status(400).json({
      error: typeof parsedLimit === "number" ? "limit must be at least 1" : parsedLimit.error,
    });
  }
  const lim = Math.min(parsedLimit, 24);

  try {
    const viewerId = optionalViewerId(req);
    setViewerScopedCacheHeaders(res, viewerId);
    // Only products with real reservation demand can qualify (both rules
    // below need demandCount > 0), so the rest of the catalogue is never loaded.
    const activeProducts = await db.select().from(products)
      .where(and(eq(products.status, "active"), isNull(products.deletedAt), gt(products.demandCount, 0), notBlockedWith(viewerId, products.ownerId)));
    if (activeProducts.length === 0) return res.json([]);

    const productIds = activeProducts.map((product) => product.id);
    const ownerIds = [...new Set(activeProducts.map((product) => product.ownerId))];
    const dropIds = [...new Set(activeProducts.map((product) => product.dropId).filter((id): id is string => Boolean(id)))];
    const [variantRows, sellerRows, dropRows, paidClaimRows] = await Promise.all([
      db.select().from(productVariants).where(inArray(productVariants.productId, productIds))
        .then((rows) => applySalesToVariants(activeProducts, rows)),
      db.select({
        clerkId: users.clerkId,
        displayName: sellerNameSql,
        verified: users.verified,
        verificationStatus: users.verificationStatus,
        activeStanding: users.activeStanding,
        policyRestricted: users.policyRestricted,
      }).from(users).where(inArray(users.clerkId, ownerIds)),
      dropIds.length > 0
        ? db.select({ id: drops.id, endsAt: drops.endsAt }).from(drops).where(inArray(drops.id, dropIds))
        : Promise.resolve([]),
      db.select({
        productId: productVariants.productId,
        claimedUnits: sql<number>`coalesce(sum(${orderItems.quantity}), 0)::int`,
      })
        .from(orderItems)
        .innerJoin(productVariants, eq(orderItems.variantId, productVariants.id))
        .innerJoin(orders, eq(orderItems.orderId, orders.id))
        .where(and(
          inArray(productVariants.productId, productIds),
          isNotNull(orders.paidAt),
          notInArray(orders.status, ["cancelled", "refund_pending", "refunded"]),
        ))
        .groupBy(productVariants.productId),
    ]);

    const variantsByProduct: Record<string, typeof variantRows> = {};
    for (const variant of variantRows) (variantsByProduct[variant.productId] ??= []).push(variant);
    const sellerMap = new Map(sellerRows.map((seller) => [seller.clerkId, seller]));
    const dropEndMap = new Map(dropRows.map((drop) => [drop.id, drop.endsAt]));
    const paidClaimsMap = new Map(paidClaimRows.map((row) => [row.productId, Number(row.claimedUnits)]));

    const qualified = activeProducts
      .map((product) => {
        const variants = variantsByProduct[product.id] ?? [];
        const remainingUnits = variants.reduce((sum, variant) => sum + Math.max(0, variant.stock), 0);
        const claimedUnits = Math.max(0, paidClaimsMap.get(product.id) ?? 0);
        const seller = sellerMap.get(product.ownerId);
        return {
          ...product,
          // SKU and restock threshold are the seller's (lib/publicProfile.ts).
          variants: variants.map(toPublicVariant),
          claimedUnits,
          remainingUnits,
          endsAt: product.preOrderClosingDate ?? (product.dropId ? dropEndMap.get(product.dropId) : null) ?? null,
          sellerDisplayName: seller?.displayName ?? null,
          sellerVerified: seller ? deriveSellerVerified(seller) : false,
        };
      })
      .filter((product) =>
        product.demandCount >= 50 ||
        (product.demandCount > 0 && product.remainingUnits > 0 && product.remainingUnits <= 10))
      .sort((a, b) =>
        b.demandCount - a.demandCount ||
        a.remainingUnits - b.remainingUnits ||
        b.updatedAt.getTime() - a.updatedAt.getTime() ||
        a.id.localeCompare(b.id))
      .slice(0, lim);

    return res.json(qualified);
  } catch (err) {
    req.log.error({ err }, "Failed to fetch high-demand products");
    return res.status(500).json({ error: "Failed to fetch high-demand products" });
  }
});

// GET /api/public/products/:id/videos
// "Worn in these videos" — posts that tagged this product, video-only.
// Must precede /products/:id so Express does not treat "videos" as a product id.
router.get("/products/:id/videos", async (req, res) => {
  const parsedLimit = parseNonNegativeInteger(req.query.limit, "limit", 12);
  if (typeof parsedLimit !== "number" || parsedLimit < 1) {
    return res.status(400).json({ error: typeof parsedLimit === "number" ? "limit must be at least 1" : parsedLimit.error });
  }
  const lim = Math.min(parsedLimit, 24);
  // A non-uuid id would make Postgres throw (500); no product has it.
  if (!isUuid(req.params.id)) return res.json([]);

  try {
    const viewerId = optionalViewerId(req);
    setViewerScopedCacheHeaders(res, viewerId);
    const rows = await db.select({
      postId: posts.id,
      mediaUrl: posts.mediaUrl,
      thumbnailUrl: posts.thumbnailUrl,
      caption: posts.caption,
      createdAt: posts.createdAt,
      authorId: posts.userId,
      authorName: users.displayName,
      authorUsername: users.username,
    }).from(posts)
      .innerJoin(postTaggedProducts, eq(postTaggedProducts.postId, posts.id))
      .innerJoin(users, eq(users.clerkId, posts.userId))
      .where(and(
        eq(postTaggedProducts.productId, req.params.id),
        eq(posts.mediaType, "video"),
        publicPostCondition(),
        notBlockedWith(viewerId, posts.userId),
      ))
      .orderBy(desc(posts.createdAt))
      .limit(lim);

    return res.json(rows.map((row) => ({
      postId: row.postId,
      mediaUrl: row.mediaUrl,
      thumbnailUrl: row.thumbnailUrl,
      caption: row.caption,
      createdAt: row.createdAt,
      authorId: row.authorId,
      authorName: row.authorName ?? row.authorUsername ?? "Seller",
    })));
  } catch (err) {
    req.log.error({ err, productId: req.params.id }, "Failed to fetch tagged videos");
    return res.status(500).json({ error: "Failed to fetch tagged videos" });
  }
});

// GET /api/public/products/:id/related
/** How many candidates the related shelf ranks (see the query below). */
export const RELATED_CANDIDATE_CAP = 500;
// This route must precede /products/:id so Express does not treat "related" as
// a product id.
router.get("/products/:id/related", async (req, res) => {
  const parsedLimit = parseNonNegativeInteger(req.query.limit, "limit", 12);
  if (typeof parsedLimit !== "number" || parsedLimit < 1) {
    return res.status(400).json({ error: typeof parsedLimit === "number" ? "limit must be at least 1" : parsedLimit.error });
  }
  const lim = Math.min(parsedLimit, 24);
  if (!isUuid(req.params.id)) return res.status(404).json({ error: "Product not found" });

  try {
    const viewerId = optionalViewerId(req);
    setViewerScopedCacheHeaders(res, viewerId);
    const [current] = await db.select().from(products)
      .where(and(eq(products.id, req.params.id), eq(products.status, "active"), isNull(products.deletedAt), notBlockedWith(viewerId, products.ownerId))).limit(1);
    if (!current) return res.status(404).json({ error: "Product not found" });

    // Fetch the candidate set in one query and batch its dependent records below.
    // Ranking is application-side because tags/styleTags are JSON arrays.
    // Bounded: the strongest ranking keys (same seller, then same category,
    // then newest) are applied in SQL first, so a large catalogue is never
    // loaded whole on every product page; the full ranking runs on this set.
    const candidates = await db.select().from(products)
      .where(and(eq(products.status, "active"), isNull(products.deletedAt), ne(products.id, current.id), notBlockedWith(viewerId, products.ownerId)))
      .orderBy(
        desc(sql`(${products.ownerId} = ${current.ownerId})`),
        desc(sql`(${products.category} = ${current.category})`),
        desc(products.createdAt),
        asc(products.id),
      )
      .limit(RELATED_CANDIDATE_CAP);
    const priceRows = await db
      .select({ productId: productVariants.productId, cents: sql<number>`min(${productVariants.priceCents})::int` })
      .from(productVariants)
      .where(inArray(productVariants.productId, [current.id, ...candidates.map((c) => c.id)]))
      .groupBy(productVariants.productId);
    const lowestPriceCents = new Map(priceRows.map((r) => [r.productId, Number(r.cents)]));
    const ranked = rankRelatedProducts(current, candidates, lowestPriceCents).slice(0, lim);
    if (ranked.length === 0) return res.json([]);

    const productIds = ranked.map((product) => product.id);
    const ownerIds = [...new Set(ranked.map((product) => product.ownerId))];
    const [variants, sellerRows] = await Promise.all([
      db.select().from(productVariants).where(inArray(productVariants.productId, productIds))
        .then((rows) => applySalesToVariants(ranked, rows)),
      db.select({ clerkId: users.clerkId, displayName: sellerNameSql })
        .from(users).where(inArray(users.clerkId, ownerIds)),
    ]);
    const variantsByProduct: Record<string, typeof variants> = {};
    for (const variant of variants) (variantsByProduct[variant.productId] ??= []).push(variant);
    const sellerMap = new Map(sellerRows.map((seller) => [seller.clerkId, seller.displayName]));

    return res.json(ranked.map((product) => ({
      ...product,
      sellerDisplayName: sellerMap.get(product.ownerId) ?? null,
      // SKU and restock threshold are the seller's (lib/publicProfile.ts).
      variants: (variantsByProduct[product.id] ?? []).map(toPublicVariant),
    })));
  } catch (err) {
    req.log.error({ err, productId: req.params.id }, "Failed to fetch related products");
    return res.status(500).json({ error: "Failed to fetch related products" });
  }
});

// GET /api/public/products/:id/price-history — the product page's 90-day chart.
router.get("/products/:id/price-history", async (req, res) => {
  if (!isUuid(req.params.id)) { res.status(404).json({ error: "Product not found" }); return; }
  try {
    const viewerId = optionalViewerId(req);
    setViewerScopedCacheHeaders(res, viewerId);
    const [product] = await db
      .select({ id: products.id })
      .from(products)
      .where(and(eq(products.id, req.params.id), eq(products.status, "active"), isNull(products.deletedAt), notBlockedWith(viewerId, products.ownerId)))
      .limit(1);
    if (!product) {
      res.status(404).json({ error: "Product not found" });
      return;
    }
    res.json(await getPriceHistory(product.id));
  } catch (err) {
    req.log.error({ err, productId: req.params.id }, "Failed to fetch price history");
    res.status(500).json({ error: "Failed to fetch price history" });
  }
});

// GET /api/public/products/:id
// Active products are public. The owning seller may also open their own
// draft / archived product here ("Preview as buyer"); that response is
// flagged `previewOnly: true` and is never cached publicly.
router.get("/products/:id", async (req, res) => {
  if (!isUuid(req.params.id)) {
    res.setHeader("Cache-Control", "no-store");
    res.status(404).json({ error: "Product not found" });
    return;
  }
  try {
    const viewerId = optionalViewerId(req);
    setViewerScopedCacheHeaders(res, viewerId);
    const [row] = await db
      .select()
      .from(products)
      .where(and(eq(products.id, req.params.id), isNull(products.deletedAt), notBlockedWith(viewerId, products.ownerId)))
      .limit(1);

    const access = productReadAccess(row, row && row.status !== "active" ? optionalViewerId(req) : null);
    if (access === "hidden") {
      res.setHeader("Cache-Control", "no-store");
      // Gone (archived/deleted/unpublished): name the brand so the app can
      // link to it. Blocked pairs still get a plain 404.
      const [gone] = await db
        .select({ ownerId: products.ownerId, status: products.status })
        .from(products)
        .where(and(eq(products.id, req.params.id), notBlockedWith(viewerId, products.ownerId)))
        .limit(1);
      const [owner] = gone && gone.status !== "draft"
        ? await db
          .select({ clerkId: users.clerkId, brandName: users.brandName, displayName: users.displayName, deletedAt: users.deletedAt })
          .from(users)
          .where(eq(users.clerkId, gone.ownerId))
          .limit(1)
        : [];
      res.status(404).json(goneProductBody(owner));
      return;
    }
    const product = row!;
    const previewOnly = access === "owner_preview";
    if (previewOnly) res.setHeader("Cache-Control", "private, no-store");
    else setViewerScopedCacheHeaders(res, viewerId);

    const variants = await applySalesToVariants([product], await db
      .select()
      .from(productVariants)
      .where(eq(productVariants.productId, product.id)));

    // Attach seller display name
    const [seller] = await db
      .select({ displayName: sellerNameSql, username: users.username, avatarUrl: users.avatarUrl, verified: users.verified, verificationStatus: users.verificationStatus, activeStanding: users.activeStanding, policyRestricted: users.policyRestricted })
      .from(users)
      .where(eq(users.clerkId, product.ownerId))
      .limit(1);
    const vacation = await getSellerVacationStatus(product.ownerId);

    // Real "sold" count — same paid-order-quantity aggregation the bulk
    // qualifying-products listing above already computes (claimedUnits),
    // now also on the single-product route so the Shop sheet's multi-
    // product list rows (ShopProductSheet.tsx) can show a real sold count
    // instead of inventing one.
    const [claimedRow] = await db
      .select({ claimedUnits: sql<number>`coalesce(sum(${orderItems.quantity}), 0)::int` })
      .from(orderItems)
      .innerJoin(productVariants, eq(orderItems.variantId, productVariants.id))
      .innerJoin(orders, eq(orderItems.orderId, orders.id))
      .where(and(
        eq(productVariants.productId, product.id),
        isNotNull(orders.paidAt),
        notInArray(orders.status, ["cancelled", "refund_pending", "refunded"]),
      ));

    res.json({
      ...product,
      sellerDisplayName: seller?.displayName ?? null,
      // The product page's seller row (avatar + @handle next to Follow).
      sellerUsername: seller?.username ?? null,
      sellerAvatarUrl: seller?.avatarUrl ?? null,
      sellerVerified: seller ? deriveSellerVerified(seller) : false,
      sellerVacationMode: vacation.active,
      sellerVacationMessage: vacation.active ? vacation.message : null,
      sellerVacationUntil: vacation.until?.toISOString() ?? null,
      claimedUnits: Math.max(0, Number(claimedRow?.claimedUnits ?? 0)),
      // Seller's own return/cancellation policy + domestic shipping summary (null when unset).
      ...(await loadPublicProductTrust(product.ownerId)),
      variants: variants.map(toPublicVariant),
      ...(previewOnly ? { previewOnly: true } : {}),
    });
  } catch (err) {
    req.log.error({ err, productId: req.params.id }, "Failed to fetch public product");
    res.status(500).json({ error: "Failed to fetch product" });
  }
});

// GET /api/public/collections/:id — a shared "Save to collection" board (deep link).
// Only ever returns collections the owner has explicitly marked public.
router.get("/collections/:id", async (req, res) => {
  if (!isUuid(req.params.id)) {
    res.status(404).json({ error: "Collection not found" });
    return;
  }
  try {
    const [collection] = await db.select().from(savedCollections)
      .where(and(eq(savedCollections.id, req.params.id), eq(savedCollections.isPublic, true)))
      .limit(1);
    if (!collection) {
      res.status(404).json({ error: "Collection not found" });
      return;
    }

    const [owner] = await db.select({ displayName: users.displayName, brandName: users.brandName })
      .from(users)
      .where(eq(users.clerkId, collection.userId))
      .limit(1);

    const items = await db.select().from(savedItems)
      .where(eq(savedItems.collectionId, collection.id))
      .orderBy(desc(savedItems.createdAt));
    const adaptedItems = await adaptSavedRows(items);

    let coverImageUrl = collection.coverImageUrl;
    if (!coverImageUrl) {
      const productIds = items.filter((i) => i.itemType === "product").map((i) => i.targetId);
      const badgeInfo = await fetchProductBadgeInfo(productIds);
      coverImageUrl = items.map((i) => badgeInfo.get(i.targetId)?.image).find(Boolean) ?? null;
    }

    res.json({
      collection: {
        id: collection.id,
        name: collection.name,
        coverImageUrl,
        itemCount: adaptedItems.length,
        ownerName: owner?.brandName ?? owner?.displayName ?? "Brandthread",
      },
      items: adaptedItems,
    });
  } catch (err) {
    req.log.error({ err, collectionId: req.params.id }, "Failed to fetch public collection");
    res.status(500).json({ error: "Failed to fetch collection" });
  }
});

// Typo-tolerance threshold for pg_trgm similarity(). Below this a term is
// considered "not a real match" even though ILIKE substring already gates
// most of the noise; this only widens matching to near-miss spellings.
const SIMILARITY_THRESHOLD = 0.25;

/** SQL predicate: substring match (existing behavior) OR trigram-similarity match (typo tolerance). */
function fuzzyMatch(column: any, term: string, pattern: string) {
  return sql`(${ilike(column, pattern)} OR similarity(${column}, ${term}) > ${SIMILARITY_THRESHOLD})`;
}

/**
 * Index-friendly twin of fuzzyMatch for the search endpoint. `col % term` is
 * `similarity(col, term) > pg_trgm.similarity_threshold` and can use the GIN
 * trigram indexes, whereas `similarity(...) > 0.25` forces a sequential scan.
 * Only valid inside withTrigramThreshold(), which pins the threshold to 0.25
 * so results are identical to fuzzyMatch.
 */
function trgmMatch(column: any, _term: string, pattern: string) {
  return sql`(${ilike(column, pattern)} OR ${column} % ${_term})`;
}

const PRODUCT_SEARCH_CAP = 200;
const VIDEO_SEARCH_PAGE = 20;

function productSearchOrder(sort: SearchSort, price: SQL, relevance: SQL): SQL[] {
  const newest = [desc(products.createdAt), asc(products.id)];
  if (sort === "price_asc") return [asc(price), ...newest];
  if (sort === "price_desc") return [desc(price), ...newest];
  if (sort === "newest") return newest;
  return [desc(relevance), ...newest];
}

async function withTrigramThreshold<T>(fn: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<T>): Promise<T> {
  // readDb is the replica when DATABASE_READ_URL is set, otherwise the primary.
  return readDb.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('pg_trgm.similarity_threshold', ${String(SIMILARITY_THRESHOLD)}, true)`);
    return fn(tx);
  });
}

/** Best-of(substring exactness, trigram similarity) — used to order "relevance" results server-side. */
function relevanceScore(column: any, term: string) {
  return sql<number>`GREATEST(similarity(${column}, ${term}), CASE WHEN ${column} ILIKE ${"%" + term + "%"} THEN 0.999 ELSE 0 END)`;
}

// GET /api/public/search?q=query&limit=20&offset=0
// Returns: { results: Array<{ id, kind:'brand'|'product', ...SearchBrand|SearchProduct fields }> }
router.get("/search", async (req, res): Promise<void> => {
  try {
    const q = singleQueryValue(req.query.q);
    const sortValue = singleQueryValue(req.query.sort);
    const filters = parseSearchFilters(req.query as Record<string, unknown>);
    const wantFacets = req.query.facets === "1" || req.query.facets === "true";
    const parsedLimit = parseNonNegativeInteger(req.query.limit, "limit", 20);
    const parsedOffset = parseNonNegativeInteger(req.query.offset, "offset", 0);
    const minPriceCents = req.query.minPriceCents === undefined
      ? undefined : parseNonNegativeInteger(req.query.minPriceCents, "minPriceCents");
    const maxPriceCents = req.query.maxPriceCents === undefined
      ? undefined : parseNonNegativeInteger(req.query.maxPriceCents, "maxPriceCents");
    if (q === null || sortValue === null || filters === null ||
        typeof parsedLimit !== "number" || typeof parsedOffset !== "number" ||
        typeof minPriceCents === "object" || typeof maxPriceCents === "object") {
      res.status(400).json({ error: "Invalid search query values" }); return;
    }
    if (parsedLimit < 1) { res.status(400).json({ error: "limit must be at least 1" }); return; }
    if (sortValue !== undefined && !SEARCH_SORTS.includes(sortValue as SearchSort)) {
      res.status(400).json({ error: "sort must be relevance, price_asc, price_desc, or newest" }); return;
    }
    if (minPriceCents !== undefined && maxPriceCents !== undefined && minPriceCents > maxPriceCents) {
      res.status(400).json({ error: "minPriceCents must not exceed maxPriceCents" }); return;
    }
    const sort: SearchSort = (sortValue as SearchSort | undefined) ?? "relevance";
    const searchQuery = q ?? "";
    const term = normalizeSearchTerm(searchQuery);
    if (!term || term.length < 2) { res.json({ results: [], pagination: paginationMetadata({ limit: parsedLimit, offset: parsedOffset }, 0, 0) }); return; }

    const lim = Math.min(parsedLimit, 50);
    const off = parsedOffset;
    const pattern = containsSearchPattern(term);
    const viewerId = optionalViewerId(req);

    // Multi-value filters: values within one facet are OR'd, facets are AND'd.
    // Size / colour / in-stock apply to the SAME variant (size M in black, in stock).
    const lowerList = (vals: string[]) => sql.join(vals.map((v) => sql`${v.toLowerCase()}`), sql`, `);
    const variantConds = [
      filters.sizes.length ? sql`lower(pv.size) IN (${lowerList(filters.sizes)})` : undefined,
      filters.colors.length ? sql`lower(pv.color) IN (${lowerList(filters.colors)})` : undefined,
      filters.inStock ? sql`pv.stock > 0` : undefined,
    ].filter((c): c is ReturnType<typeof sql> => c !== undefined);
    const variantFilter = variantConds.length
      ? sql`EXISTS (SELECT 1 FROM product_variants pv WHERE pv.product_id = ${products.id} AND ${sql.join(variantConds, sql` AND `)})`
      : undefined;
    const brandFilter = filters.brands.length
      ? sql`EXISTS (SELECT 1 FROM users bu WHERE bu.clerk_id = ${products.ownerId}
          AND (${sql.join(filters.brands.map((b) => sql`(bu.clerk_id = ${b} OR bu.brand_name ILIKE ${containsSearchPattern(b)})`), sql` OR `)}))`
      : undefined;
    const categoryFilter = filters.categories.length ? inArray(products.category, filters.categories) : undefined;

    // Do not SQL-limit joined variants: first collapse each product to its
    // lowest price, then filter/sort products, and only then apply the limit.
    const productPrice = sql<number>`min(${productVariants.priceCents})`;
    const [sellers, prods, videoPosts] = await withTrigramThreshold(async (tx) => [
      await tx.select({
        clerkId:     users.clerkId,
        displayName: users.displayName,
        brandName:   users.brandName,
        username:    users.username,
        avatarUrl: sql<string | null>`coalesce(${users.profileImageUrl}, ${users.avatarUrl})`,
        isOfficial: users.isOfficialAccount,
        relevance:   relevanceScore(sql`COALESCE(${users.brandName}, ${users.displayName}, ${users.username}, '')`, term),
      }).from(users).where(
        and(
          eq(users.accountType, "seller"),
          or(eq(users.isSystemAccount, false), eq(users.clerkId, OFFICIAL_ACCOUNT_CLERK_ID)),
          officialPostVisibleTo(viewerId, users.clerkId),
          isNull(users.suspendedAt),
          isNull(users.deletedAt), isNull(users.deletionRequestedAt),
          notBlockedWith(viewerId, users.clerkId),
          or(
            trgmMatch(users.displayName, term, pattern),
            trgmMatch(users.brandName, term, pattern),
            trgmMatch(users.username, term, pattern),
          ),
        ),
      ).orderBy(desc(relevanceScore(sql`COALESCE(${users.brandName}, ${users.displayName}, ${users.username}, '')`, term)), asc(users.clerkId)).limit(10),

      await tx.select({
        id:         products.id,
        name:       products.name,
        ownerId:    products.ownerId,
        category:   products.category,
        images:     products.images,
        createdAt:  products.createdAt,
        priceCents: productPrice,
        relevance:  sql<number>`max(${relevanceScore(products.name, term)})`,
      }).from(products)
        .leftJoin(productVariants, eq(productVariants.productId, products.id))
        .where(and(
          eq(products.status, "active"), isNull(products.deletedAt),
          trgmMatch(products.name, term, pattern),
          categoryFilter,
          notBlockedWith(viewerId, products.ownerId),
          variantFilter,
          brandFilter,
          sql`NOT EXISTS (SELECT 1 FROM users su WHERE su.clerk_id = ${products.ownerId} AND su.suspended_at IS NOT NULL)`))
        .groupBy(products.id)
        .having(and(
          minPriceCents === undefined ? undefined : sql`min(${productVariants.priceCents}) >= ${minPriceCents}`,
          maxPriceCents === undefined ? undefined : sql`min(${productVariants.priceCents}) <= ${maxPriceCents}`,
        ))
        // Same ordering the JS sort below applies, pushed into SQL so a common
        // term can't pull every matching product into memory. Past the cap a
        // result is unreachable from the search UI anyway.
        .orderBy(...productSearchOrder(sort, productPrice, sql`max(${relevanceScore(products.name, term)})`))
        .limit(Math.max(PRODUCT_SEARCH_CAP, off + lim)),

      // Videos — matched by caption substring or by a tagged product's name
      // (typo-tolerant on the product name). Kept unfiltered by
      // category/size/brand/price (those are product-only filters).
      //
      // Caption matching is substring-only. It used to also be trigram-fuzzy,
      // but a whole-caption similarity above 0.25 against a short search term is
      // only possible for very short captions, and the trigram index cannot
      // narrow it (measured: ~1 s per search at 60k videos). Product-name
      // typos still find their tagged videos below.
      //
      // Substring matches score 0.999 and fuzzy-only matches score lower, so
      // when 20 caption matches exist they are the top 20 and the tagged-product
      // query is skipped.
      await (async () => {
        const videoQuery = (match: SQL) => tx.select({
          id:        posts.id,
          caption:   posts.caption,
          mediaUrl:  posts.mediaUrl,
          thumbnailUrl: posts.thumbnailUrl,
          ...postDimsColumns,
          authorId:  posts.userId,
          createdAt: posts.createdAt,
          relevance: relevanceScore(sql`COALESCE(${posts.caption}, '')`, term),
        }).from(posts)
          .where(and(eq(posts.mediaType, "video"), publicPostCondition(new Date(), viewerId), notBlockedWith(viewerId, posts.userId), match))
          .orderBy(desc(relevanceScore(sql`COALESCE(${posts.caption}, '')`, term)), desc(posts.createdAt))
          .limit(VIDEO_SEARCH_PAGE);
        // Hashtags are stored on posts.hashtags (not always repeated in the
        // caption), so a "#tag" / "tag" search matches them directly too.
        const exact = await videoQuery(sql`(${ilike(posts.caption, pattern)} OR COALESCE(${posts.hashtags}::text, '') ILIKE ${containsSearchPattern(term.replace(/^#+/, "") || term)})`);
        if (exact.length >= VIDEO_SEARCH_PAGE) return exact;
        const tagged = await videoQuery(sql`${posts.id} IN (
          SELECT ptp.post_id FROM post_tagged_products ptp
          JOIN products pr ON pr.id = ptp.product_id
          WHERE pr.name ILIKE ${pattern} OR pr.name % ${term}
        )`);
        const seenIds = new Set(exact.map((v) => v.id));
        return [...exact, ...tagged.filter((v) => !seenIds.has(v.id))]
          .sort((x, y) => Number(y.relevance) - Number(x.relevance) || y.createdAt.getTime() - x.createdAt.getTime())
          .slice(0, VIDEO_SEARCH_PAGE);
      })(),
    ]);

    // Fetch seller display names for product results
    const sellerIds = [...new Set(prods.map((p) => p.ownerId))];
    const sellerMap = new Map<string, string>();
    if (sellerIds.length > 0) {
      const sellerRows = await db
        .select({ clerkId: users.clerkId, displayName: users.displayName, brandName: users.brandName })
        .from(users)
        .where(inArray(users.clerkId, sellerIds));
      sellerRows.forEach((s) => sellerMap.set(s.clerkId, s.brandName ?? s.displayName ?? "Brand"));
    }

    // Author + like-count lookups for matched videos.
    const videoAuthorIds = [...new Set(videoPosts.map((v) => v.authorId))];
    const videoAuthorMap = new Map<string, { name: string; handle: string; avatarUrl: string | null; accountType: string | null }>();
    if (videoAuthorIds.length > 0) {
      const authorRows = await db
        .select({
          clerkId: users.clerkId, displayName: users.displayName, brandName: users.brandName,
          username: users.username, name: users.name,
          profileImageUrl: users.profileImageUrl, avatarUrl: users.avatarUrl,
          accountType: users.accountType,
        })
        .from(users)
        .where(inArray(users.clerkId, videoAuthorIds));
      authorRows.forEach((a) => {
        const name = a.brandName || a.displayName || (a.username ? `@${a.username}` : "Member");
        videoAuthorMap.set(a.clerkId, {
          name,
          handle: a.username ? `@${a.username}` : `@${name.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 20)}`,
          avatarUrl: a.profileImageUrl ?? a.avatarUrl ?? null,
          accountType: a.accountType ?? null,
        });
      });
    }
    const videoPostIds = videoPosts.map((v) => v.id);
    const videoLikeCounts = videoPostIds.length > 0
      ? await db.select({ postId: interactions.postId, cnt: count() })
          .from(interactions)
          .where(and(inArray(interactions.postId, videoPostIds), eq(interactions.type, "like")))
          .groupBy(interactions.postId)
      : [];
    const videoLikesByPost = new Map(videoLikeCounts.map((r) => [r.postId, Number(r.cnt)]));

    // Colour helpers (deterministic, no DB column)
    const PALETTE = ["#8B5CF6", "#0891B2", "#0F766E", "#B45309", "#1D4ED8", "#BE185D", "#065F46"];
    const hashColor = (str: string) => {
      let h = 0;
      for (const c of str) h = (h * 31 + c.charCodeAt(0)) & 0xffffff;
      return PALETTE[Math.abs(h) % PALETTE.length];
    };
    const mkInitials = (name: string) =>
      name.split(/\s+/).map((w) => w[0]).filter(Boolean).slice(0, 2).join("").toUpperCase();
    const mkHandle = (name: string) =>
      "@" + name.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 20);

    const seen = new Set<string>();
    const results: any[] = [];

    // Brands first, best relevance (typo-tolerant) match first.
    const sortedSellers = [...sellers].sort((a, b) => Number(b.relevance) - Number(a.relevance) || a.clerkId.localeCompare(b.clerkId));
    for (const s of sortedSellers) {
      if (seen.has(s.clerkId)) continue;
      seen.add(s.clerkId);
      const name = s.brandName ?? s.displayName ?? s.username ?? "Brand";
      results.push({
        id:       s.clerkId,
        kind:     "brand",
        name,
        handle:   s.username ? `@${s.username}` : mkHandle(name),
        color:    hashColor(s.clerkId),
        initials: mkInitials(name),
        sellerId: s.clerkId,
        avatarUrl: s.avatarUrl,
        imageUri: s.avatarUrl,
        isOfficial: s.isOfficial === true,
      });
    }

    // Products arrive collapsed and price-filtered by the database.
    const prodMap = new Map<string, { id: string; name: string; ownerId: string; category: string; images: string[]; createdAt: Date; minPrice: number; relevance: number }>();
    for (const p of prods) {
      const price = Number(p.priceCents ?? 0);
      prodMap.set(p.id, { id: p.id, name: p.name, ownerId: p.ownerId, category: p.category, images: Array.isArray(p.images) ? p.images.filter((image): image is string => typeof image === "string") : [], createdAt: p.createdAt, minPrice: price, relevance: Number(p.relevance ?? 0) });
    }
    const filteredProducts = [...prodMap.values()]
      .sort((a, b) => {
        if (sort === "price_asc") return a.minPrice - b.minPrice || b.createdAt.getTime() - a.createdAt.getTime() || a.id.localeCompare(b.id);
        if (sort === "price_desc") return b.minPrice - a.minPrice || b.createdAt.getTime() - a.createdAt.getTime() || a.id.localeCompare(b.id);
        if (sort === "newest") return b.createdAt.getTime() - a.createdAt.getTime() || a.id.localeCompare(b.id);
        return b.relevance - a.relevance || b.createdAt.getTime() - a.createdAt.getTime() || a.id.localeCompare(b.id);
      });
    for (const p of filteredProducts) {
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      const brandName = sellerMap.get(p.ownerId) ?? "Brand";
      results.push({
        id:        p.id,
        kind:      "product",
        brand:     brandName,
        name:      p.name,
        price:     "$" + Math.round(p.minPrice / 100),
        priceCents: p.minPrice,
        category: p.category,
        imageUri: p.images[0] ?? null,
        createdAt: p.createdAt,
        color:     hashColor(p.ownerId),
        initials:  mkInitials(brandName),
        productId: p.id,
      });
    }

    // Videos, best relevance first — a separate slice from products/brands so
    // the client can render a dedicated "Videos" tab (kind: 'video').
    const sortedVideos = [...videoPosts].sort((a, b) => Number(b.relevance) - Number(a.relevance) || b.createdAt.getTime() - a.createdAt.getTime());
    for (const v of sortedVideos) {
      if (seen.has(v.id)) continue;
      seen.add(v.id);
      const author = videoAuthorMap.get(v.authorId) ?? { name: "Member", handle: "@member", avatarUrl: null, accountType: null };
      results.push({
        id:            v.id,
        kind:          "video",
        postId:        v.id,
        caption:       v.caption,
        thumbnailUrl:  v.thumbnailUrl ?? null,
        videoUrl:      v.mediaUrl,
        ...postDimsPayload(v),
        authorId:      v.authorId,
        authorName:    author.name,
        authorHandle:  author.handle,
        authorAvatarUrl: author.avatarUrl,
        // 'buyer' | 'seller' | 'both' — lets the client split buyer Fits from brand videos.
        authorAccountType: author.accountType,
        color:         hashColor(v.authorId),
        initials:      mkInitials(author.name),
        likesCount:    videoLikesByPost.get(v.id) ?? 0,
        createdAt:     v.createdAt,
      });
    }

    const total = results.length;
    const limited = results.slice(off, off + lim);

    // Opt-in facets (?facets=1) for the filter sheet: options + counts for the
    // current query, computed over the unfiltered product matches so the
    // sheet keeps offering every choice. Additive; response shape unchanged otherwise.
    let facets: ReturnType<typeof buildFacets> | undefined;
    if (wantFacets) {
      const facetRows = await db.select({
        productId: products.id,
        category: products.category,
        ownerId: products.ownerId,
        brandName: sql<string | null>`COALESCE(${users.brandName}, ${users.displayName})`,
        size: productVariants.size,
        color: productVariants.color,
        priceCents: productVariants.priceCents,
        stock: productVariants.stock,
      }).from(products)
        .innerJoin(productVariants, eq(productVariants.productId, products.id))
        .leftJoin(users, eq(users.clerkId, products.ownerId))
        .where(and(
          eq(products.status, "active"), isNull(products.deletedAt),
          fuzzyMatch(products.name, term, pattern),
          notBlockedWith(viewerId, products.ownerId),
          sql`NOT EXISTS (SELECT 1 FROM users su WHERE su.clerk_id = ${products.ownerId} AND su.suspended_at IS NOT NULL)`))
        .limit(3000);
      facets = buildFacets(facetRows as FacetRow[]);
    }

    res.json({
      results: limited,
      pagination: paginationMetadata({ limit: lim, offset: off }, limited.length, total),
      ...(facets ? { facets } : {}),
    });
  } catch (err) {
    req.log.error({ err }, "Public search failed");
    res.status(500).json({ error: "Search failed" });
  }
});

// ─── POST /api/public/search/log — record an explicitly-submitted search ──────
// Deliberately separate from GET /search itself: that endpoint also serves
// live-as-you-type suggestions (a call per keystroke), and logging every one
// of those would flood /search/recent and /search/trending with query
// fragments ("h", "ho", "hoo", ...) instead of the terms someone actually
// searched — the same per-keystroke-junk problem the client's own
// YOU_MAY_LIKE_CURATED comment already flagged for trending data. The client
// calls this once, only when a search is actually submitted.
router.post("/search/log", async (req, res) => {
  try {
    const viewerId = optionalViewerId(req);
    const raw = typeof req.body?.query === "string" ? req.body.query : "";
    const query = raw.trim().slice(0, 200);
    if (!query) { res.status(400).json({ error: "query required" }); return; }
    const normalized = normalizeSearchTerm(query);
    await db.insert(searchLog).values({ userId: viewerId ?? null, query, normalized });
    res.status(201).json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "Failed to log search query");
    res.status(500).json({ error: "Failed to log search query" });
  }
});

// ─── GET /api/public/search/trending — trending searches (empty-state chips) ──
// Real trending: the most-frequent normalized queries logged to search_log in
// the last 48h (search_log now exists — see migration 088). Falls back to the
// category/follower-based approximation used before search logging existed
// when the log is too sparse (fresh environment, low traffic) to be
// meaningful, so this never regresses to an empty/boring result.
const TRENDING_LOG_WINDOW_MS = 48 * 60 * 60 * 1000;
const MIN_LOGGED_QUERIES_FOR_TRENDING = 5;

router.get("/search/trending", async (req, res) => {
  try {
    const parsedLimit = parseNonNegativeInteger(req.query.limit, "limit", 8);
    if (typeof parsedLimit !== "number" || parsedLimit < 1) {
      res.status(400).json({ error: "limit must be at least 1" }); return;
    }
    const lim = Math.min(parsedLimit, 20);
    const since = new Date(Date.now() - TRENDING_LOG_WINDOW_MS);

    const loggedTrending = await db
      .select({ normalized: searchLog.normalized, cnt: count() })
      .from(searchLog)
      .where(gte(searchLog.createdAt, since))
      .groupBy(searchLog.normalized)
      .orderBy(desc(count()))
      .limit(lim);

    if (loggedTrending.length >= MIN_LOGGED_QUERIES_FOR_TRENDING) {
      res.json({ trending: loggedTrending.map((t) => ({ term: t.normalized, type: "query" as const })) });
      return;
    }

    const [topCategories, topBrands] = await Promise.all([
      db.select({ category: products.category, count: count() })
        .from(products)
        .where(and(eq(products.status, "active"), isNull(products.deletedAt)))
        .groupBy(products.category)
        .orderBy(desc(count()))
        .limit(lim),
      db.select({ sellerId: follows.followingId, followerCount: count() })
        .from(follows)
        .innerJoin(users, eq(users.clerkId, follows.followingId))
        .where(and(eq(users.accountType, "seller"), isNull(users.suspendedAt), isNull(users.deletedAt), isNull(users.deletionRequestedAt)))
        .groupBy(follows.followingId)
        .orderBy(desc(count()))
        .limit(lim),
    ]);

    const brandIds = topBrands.map((b) => b.sellerId);
    const brandRows = brandIds.length > 0
      ? await db.select({ clerkId: users.clerkId, displayName: users.displayName, brandName: users.brandName })
          .from(users).where(inArray(users.clerkId, brandIds))
      : [];
    const brandNameById = new Map(brandRows.map((b) => [b.clerkId, b.brandName ?? b.displayName ?? "Brand"]));

    const trending = [
      ...loggedTrending.map((t) => ({ term: t.normalized, type: "query" as const })),
      ...topCategories.map((c) => ({ term: c.category, type: "category" as const })),
      ...topBrands.map((b) => ({ term: brandNameById.get(b.sellerId) ?? "Brand", type: "brand" as const })),
    ].slice(0, lim);

    res.json({ trending });
  } catch (err) {
    req.log.error({ err }, "Failed to fetch trending searches");
    res.status(500).json({ error: "Failed to fetch trending searches" });
  }
});

// ─── GET /api/public/search/hot — ranked trending searches (Discover search) ──
// The numbered "Trending" list under the Discover search bar (TikTok's "You
// may like"): normalized queries from search_log over the last 72h, last 24h
// weighted double, each with a real "hot"/"new" tag when the counts show it
// (lib/searchTrends). No fallback filler: a quiet log returns an empty list
// and the client shows trending brands/products instead. The result has no
// viewer-specific data, so it is computed at most once per 10 minutes per
// process and served with a matching public cache header.
const HOT_SEARCH_TTL_MS = 10 * 60 * 1000;
const HOT_SEARCH_MAX = 20;
let hotSearchMemo: { at: number; value: RankedTrend[] } | null = null;

/** Test hook: drop the in-process memo. */
export function resetHotSearchMemo(): void { hotSearchMemo = null; }

router.get("/search/hot", async (req, res) => {
  try {
    const parsedLimit = parseNonNegativeInteger(req.query.limit, "limit", 10);
    if (typeof parsedLimit !== "number" || parsedLimit < 1) {
      res.status(400).json({ error: "limit must be at least 1" }); return;
    }
    const lim = Math.min(parsedLimit, HOT_SEARCH_MAX);

    if (!hotSearchMemo || Date.now() - hotSearchMemo.at > HOT_SEARCH_TTL_MS) {
      const now = Date.now();
      const since = new Date(now - TREND_WINDOW_HOURS * 60 * 60 * 1000);
      const recentSince = new Date(now - TREND_RECENT_HOURS * 60 * 60 * 1000);
      const rows = await db
        .select({
          term: searchLog.normalized,
          recent: sql<number>`count(*) filter (where ${searchLog.createdAt} >= ${recentSince})::int`,
          prior: sql<number>`count(*) filter (where ${searchLog.createdAt} < ${recentSince})::int`,
        })
        .from(searchLog)
        .where(gte(searchLog.createdAt, since))
        .groupBy(searchLog.normalized)
        .orderBy(desc(count()))
        .limit(200);
      hotSearchMemo = {
        at: now,
        value: rankSearchTrends(
          rows.map((r) => ({ term: r.term, recent: Number(r.recent), prior: Number(r.prior) })),
          HOT_SEARCH_MAX,
        ),
      };
    }

    setPublicCacheHeaders(res, { maxAgeSeconds: 600, staleWhileRevalidateSeconds: 300 });
    res.json({ windowHours: TREND_WINDOW_HOURS, queries: hotSearchMemo.value.slice(0, lim) });
  } catch (err) {
    req.log.error({ err }, "Failed to fetch hot searches");
    res.status(500).json({ error: "Failed to fetch hot searches" });
  }
});

// ─── GET /api/public/search/recent — this buyer's own recent searches ─────────
// Signed-in only (a client-side "recent" list is meaningless without an
// identity to scope it to). Deduped by normalized query, most recent first.
router.get("/search/recent", requireAuth, async (req, res) => {
  try {
    const userId = (req as any).clerkUserId as string;
    const parsedLimit = parseNonNegativeInteger(req.query.limit, "limit", 10);
    if (typeof parsedLimit !== "number" || parsedLimit < 1) {
      res.status(400).json({ error: "limit must be at least 1" }); return;
    }
    const lim = Math.min(parsedLimit, 30);

    // One row per normalized term ("Hoodie" and "hoodie" are one recent
    // search), showing the spelling the buyer used most recently.
    const rows = await db
      .select({
        query: sql<string>`(array_agg(${searchLog.query} order by ${searchLog.createdAt} desc))[1]`,
        normalized: searchLog.normalized,
        createdAt: sql<Date>`max(${searchLog.createdAt})`,
      })
      .from(searchLog)
      .where(eq(searchLog.userId, userId))
      .groupBy(searchLog.normalized)
      .orderBy(desc(sql`max(${searchLog.createdAt})`))
      .limit(lim);

    res.json({ recent: rows.map((r) => ({ query: r.query, normalized: r.normalized })) });
  } catch (err) {
    req.log.error({ err }, "Failed to fetch recent searches");
    res.status(500).json({ error: "Failed to fetch recent searches" });
  }
});

// ─── DELETE /api/public/search/recent — clear this buyer's recent searches ────
router.delete("/search/recent", requireAuth, async (req, res) => {
  try {
    const userId = (req as any).clerkUserId as string;
    await db.delete(searchLog).where(eq(searchLog.userId, userId));
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "Failed to clear recent searches");
    res.status(500).json({ error: "Failed to clear recent searches" });
  }
});

// ─── DELETE /api/public/search/recent/:term — remove one recent search ────────
// Matches by the same normalization `/search` logs against, so removing
// "Hoodie" also clears "hoodie"/"HOODIE" rows for this user.
router.delete("/search/recent/:term", requireAuth, async (req, res) => {
  try {
    const userId = (req as any).clerkUserId as string;
    const normalized = normalizeSearchTerm(req.params.term);
    await db.delete(searchLog).where(and(eq(searchLog.userId, userId), eq(searchLog.normalized, normalized)));
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "Failed to remove recent search");
    res.status(500).json({ error: "Failed to remove recent search" });
  }
});

// ─── GET /api/public/search/suggested — suggested brands/products (empty state) ─
// Suggested brands = most-followed sellers; suggested products = most
// recently listed active products. Both are cheap, already-indexed queries
// that need no new tracking tables.
router.get("/search/suggested", async (req, res) => {
  try {
    const parsedLimit = parseNonNegativeInteger(req.query.limit, "limit", 6);
    if (typeof parsedLimit !== "number" || parsedLimit < 1) {
      res.status(400).json({ error: "limit must be at least 1" }); return;
    }
    const lim = Math.min(parsedLimit, 20);
    const viewerId = optionalViewerId(req);

    const [topBrands, recentProducts] = await Promise.all([
      db.select({ sellerId: follows.followingId, followerCount: count() })
        .from(follows)
        .innerJoin(users, eq(users.clerkId, follows.followingId))
        .where(and(
          eq(users.accountType, "seller"),
          isNull(users.suspendedAt),
          isNull(users.deletedAt), isNull(users.deletionRequestedAt),
          notBlockedWith(viewerId, follows.followingId),
        ))
        .groupBy(follows.followingId)
        .orderBy(desc(count()))
        .limit(lim),
      db.select({
        id: products.id, name: products.name, ownerId: products.ownerId,
        category: products.category, images: products.images, createdAt: products.createdAt,
      }).from(products)
        .where(and(
          eq(products.status, "active"),
          isNull(products.deletedAt),
          notBlockedWith(viewerId, products.ownerId),
        ))
        .orderBy(desc(products.createdAt))
        .limit(lim),
    ]);

    // A young marketplace has few followed sellers, which left the search
    // empty state with a single brand. Top up with the sellers that have the
    // most active listings (still real data), never past `lim`.
    if (topBrands.length < lim) {
      const have = topBrands.map((b) => b.sellerId);
      const fill = await db.select({ sellerId: products.ownerId, listings: count() })
        .from(products)
        .innerJoin(users, eq(users.clerkId, products.ownerId))
        .where(and(
          eq(products.status, "active"), isNull(products.deletedAt),
          inArray(users.accountType, ["seller", "both"]), eq(users.isSystemAccount, false),
          isNull(users.suspendedAt), isNull(users.deletedAt), isNull(users.deletionRequestedAt),
          notBlockedWith(viewerId, products.ownerId),
          have.length ? notInArray(products.ownerId, have) : undefined,
        ))
        .groupBy(products.ownerId)
        .orderBy(desc(count()), asc(products.ownerId))
        .limit(lim - topBrands.length);
      topBrands.push(...fill.map((f) => ({ sellerId: f.sellerId, followerCount: 0 })));
    }

    const sellerIds = [...new Set([...topBrands.map((b) => b.sellerId), ...recentProducts.map((p) => p.ownerId)])];
    const sellerRows = sellerIds.length > 0
      ? await db.select({ clerkId: users.clerkId, displayName: users.displayName, brandName: users.brandName })
          .from(users).where(inArray(users.clerkId, sellerIds))
      : [];
    const sellerMap = new Map(sellerRows.map((s) => [s.clerkId, s.brandName ?? s.displayName ?? "Brand"]));

    const PALETTE = ["#8B5CF6", "#0891B2", "#0F766E", "#B45309", "#1D4ED8", "#BE185D", "#065F46"];
    const hashColor = (str: string) => {
      let h = 0;
      for (const c of str) h = (h * 31 + c.charCodeAt(0)) & 0xffffff;
      return PALETTE[Math.abs(h) % PALETTE.length];
    };
    const mkInitials = (name: string) =>
      name.split(/\s+/).map((w) => w[0]).filter(Boolean).slice(0, 2).join("").toUpperCase();
    const mkHandle = (name: string) =>
      "@" + name.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 20);

    res.json({
      brands: topBrands.map((b) => {
        const name = sellerMap.get(b.sellerId) ?? "Brand";
        return {
          id: b.sellerId, sellerId: b.sellerId, name, handle: mkHandle(name),
          color: hashColor(b.sellerId), initials: mkInitials(name),
          followerCount: Number(b.followerCount ?? 0),
        };
      }),
      products: recentProducts.map((p) => {
        const brandName = sellerMap.get(p.ownerId) ?? "Brand";
        const images = Array.isArray(p.images) ? p.images.filter((i): i is string => typeof i === "string") : [];
        return {
          id: p.id, productId: p.id, name: p.name, brand: brandName,
          category: p.category, imageUri: images[0] ?? null,
          color: hashColor(p.ownerId), initials: mkInitials(brandName),
        };
      }),
    });
  } catch (err) {
    req.log.error({ err }, "Failed to fetch suggested search results");
    res.status(500).json({ error: "Failed to fetch suggested search results" });
  }
});

// ─── GET /api/public/search/categories — "Search by category" tiles (empty state) ─
// One representative image per active product category — the most recently
// listed active product in that category, falling back to a hashed color
// swatch when no product in the category has an image yet.
router.get("/search/categories", async (req, res) => {
  try {
    const parsedLimit = parseNonNegativeInteger(req.query.limit, "limit", 8);
    if (typeof parsedLimit !== "number" || parsedLimit < 1) {
      res.status(400).json({ error: "limit must be at least 1" }); return;
    }
    const lim = Math.min(parsedLimit, 20);
    const viewerId = optionalViewerId(req);

    const topCategories = await db
      .select({ category: products.category, count: count() })
      .from(products)
      .where(and(eq(products.status, "active"), isNull(products.deletedAt)))
      .groupBy(products.category)
      .orderBy(desc(count()))
      .limit(lim);

    const PALETTE = ["#8B5CF6", "#0891B2", "#0F766E", "#B45309", "#1D4ED8", "#BE185D", "#065F46"];
    const hashColor = (str: string) => {
      let h = 0;
      for (const c of str) h = (h * 31 + c.charCodeAt(0)) & 0xffffff;
      return PALETTE[Math.abs(h) % PALETTE.length];
    };

    // One DISTINCT ON query (newest imaged product per category) instead of
    // one query per category.
    const coverRows = topCategories.length === 0 ? [] : await db
      .selectDistinctOn([products.category], { category: products.category, images: products.images })
      .from(products)
      .where(and(
        inArray(products.category, topCategories.map((c) => c.category)),
        eq(products.status, "active"),
        isNull(products.deletedAt),
        notBlockedWith(viewerId, products.ownerId),
        sql`jsonb_array_length(to_jsonb(${products.images})) > 0`,
      ))
      .orderBy(products.category, desc(products.createdAt));
    const coverByCategory = new Map(coverRows.map((r) => [r.category, r]));

    const categories = topCategories.map((c) => {
      const product = coverByCategory.get(c.category);
      return {
        category: c.category,
        productCount: Number(c.count ?? 0),
        imageUri: Array.isArray(product?.images) ? (product.images.find((i): i is string => typeof i === "string") ?? null) : null,
        color: hashColor(c.category),
      };
    });

    res.json({ categories });
  } catch (err) {
    req.log.error({ err }, "Failed to fetch search categories");
    res.status(500).json({ error: "Failed to fetch search categories" });
  }
});

// ─── GET /api/public/brands/discover — newest active sellers to follow ────────
// Unauthenticated, lightweight "browse brands" list used by buyer onboarding's
// Brands-to-follow step (there is no full search term at that point, so the
// existing /search endpoint — which requires a query — doesn't fit). Returns
// active, non-restricted sellers newest-first. No style/category column
// exists on `users` today, so this intentionally returns a flat list; any
// future style/category filter should extend this query, not add a second
// endpoint.
export function rankDiscoverBrands<T extends { createdAt: Date; clerkId: string }>(sellers: T[]): T[] {
  return [...sellers].sort((a, b) =>
    b.createdAt.getTime() - a.createdAt.getTime() || a.clerkId.localeCompare(b.clerkId));
}

router.get("/brands/discover", async (req, res) => {
  try {
    const parsedLimit = parseNonNegativeInteger(req.query.limit, "limit", 24);
    if (typeof parsedLimit !== "number" || parsedLimit < 1) {
      res.status(400).json({
        error: typeof parsedLimit === "number" ? "limit must be at least 1" : parsedLimit.error,
      });
      return;
    }
    const lim = Math.min(parsedLimit, 50);
    const viewerId = optionalViewerId(req);

    const sellers = await db
      .select({
        clerkId:         users.clerkId,
        displayName:     users.displayName,
        brandName:       users.brandName,
        brandType:       users.brandType,
        username:        users.username,
        profileImageUrl: users.profileImageUrl,
        avatarUrl:       users.avatarUrl,
        verified:        users.verified,
        verificationStatus: users.verificationStatus,
        activeStanding:  users.activeStanding,
        policyRestricted: users.policyRestricted,
        createdAt:       users.createdAt,
      })
      .from(users)
      .where(and(
        eq(users.accountType, "seller"),
        isNull(users.suspendedAt),
        isNull(users.deletedAt), isNull(users.deletionRequestedAt),
        eq(users.policyRestricted, false),
        notBlockedWith(viewerId, users.clerkId),
      ))
      .orderBy(desc(users.createdAt), asc(users.clerkId))
      .limit(lim * 2); // small buffer before app-side ranking/limit

    const ranked = rankDiscoverBrands(sellers).slice(0, lim);
    const sellerIds = ranked.map((s) => s.clerkId);
    const activeProduct = sellerIds.length > 0
      ? and(inArray(products.ownerId, sellerIds), eq(products.status, "active"), isNull(products.deletedAt))
      : undefined;
    const [recent, counts] = activeProduct
      ? await Promise.all([
          db.select({ ownerId: products.ownerId, images: products.images })
            .from(products).where(activeProduct)
            .orderBy(desc(products.createdAt), asc(products.id)).limit(sellerIds.length * 8),
          db.select({ ownerId: products.ownerId, total: count() })
            .from(products).where(activeProduct).groupBy(products.ownerId),
        ])
      : [[], []];
    const productsBySeller = brandProductsBySeller(
      sellerIds, recent, new Map(counts.map((c) => [c.ownerId, Number(c.total)])),
    );

    res.json({
      brands: photoBrandsFirst(ranked.map((s) => ({
        id:          s.clerkId,
        sellerId:    s.clerkId,
        handle:      s.username ?? null,
        name:        s.brandName || s.displayName || "Brand",
        brandType:   s.brandType ?? null,
        logoUrl:     s.profileImageUrl ?? s.avatarUrl ?? null,
        verified:    deriveSellerVerified(s),
        productCount: productsBySeller.get(s.clerkId)?.productCount ?? 0,
        productImages: productsBySeller.get(s.clerkId)?.productImages ?? [],
      }))),
    });
  } catch (err) {
    req.log.error({ err }, "Failed to fetch discover brands");
    res.status(500).json({ error: "Failed to fetch brands" });
  }
});

// ─── GET /api/public/brands/featured — Dev's brands for onboarding ───────────
// Unauthenticated. The brands named in ONBOARDING_FEATURED_SELLER_HANDLES
// (lib/onboardingFeaturedBrands.ts), each with its newest real product
// photos, for the Brands-to-follow step's featured rail (less-AI pass, item
// 54). Unset → { brands: [] } and the step is unchanged.
router.get("/brands/rising", async (req, res) => {
  try {
    setPublicCacheHeaders(res, { maxAgeSeconds: 600, staleWhileRevalidateSeconds: 600 });
    res.json(await computeRisingBrands());
  } catch (err) {
    req.log.error({ err }, "Failed to compute rising brands");
    res.status(500).json({ error: "Failed to load rising brands" });
  }
});

router.get("/brands/featured", async (req, res) => {
  try {
    const handles = parseFeaturedHandles(process.env.ONBOARDING_FEATURED_SELLER_HANDLES);
    if (handles.length === 0) {
      res.json({ brands: [] });
      return;
    }
    const viewerId = optionalViewerId(req);
    const sellers = await db
      .select({
        clerkId:         users.clerkId,
        username:        users.username,
        displayName:     users.displayName,
        brandName:       users.brandName,
        profileImageUrl: users.profileImageUrl,
        avatarUrl:       users.avatarUrl,
        verified:        users.verified,
        verificationStatus: users.verificationStatus,
        activeStanding:  users.activeStanding,
        policyRestricted: users.policyRestricted,
      })
      .from(users)
      .where(and(
        eq(users.accountType, "seller"),
        inArray(sql`lower(${users.username})`, handles),
        isNull(users.suspendedAt),
        isNull(users.deletedAt), isNull(users.deletionRequestedAt),
        eq(users.policyRestricted, false),
        notBlockedWith(viewerId, users.clerkId),
      ));
    const sellerIds = sellers.map((s) => s.clerkId);
    if (sellerIds.length === 0) {
      res.json({ brands: [] });
      return;
    }
    const activeProduct = and(
      inArray(products.ownerId, sellerIds),
      eq(products.status, "active"),
      isNull(products.deletedAt),
    );
    const [recent, counts] = await Promise.all([
      db.select({ ownerId: products.ownerId, images: products.images })
        .from(products)
        .where(activeProduct)
        .orderBy(desc(products.createdAt), asc(products.id))
        .limit(sellerIds.length * 12),
      db.select({ ownerId: products.ownerId, total: count() })
        .from(products)
        .where(activeProduct)
        .groupBy(products.ownerId),
    ]);
    const brands = shapeFeaturedBrands(
      handles,
      sellers.map((s) => ({ ...s, verified: deriveSellerVerified(s) })),
      recent,
      new Map(counts.map((c) => [c.ownerId, Number(c.total)])),
    );
    res.json({ brands });
  } catch (err) {
    req.log.error({ err }, "Failed to fetch featured brands");
    res.status(500).json({ error: "Failed to fetch brands" });
  }
});

// ─── GET /api/public/sellers/:sellerId — public seller storefront ─────────────
// Accepts either users.clerkId or users.id (UUID) for backward-/forward-compatibility.
router.get("/brandthread/avatar", serveOfficialAvatar);

router.get("/sellers/:sellerId", async (req, res) => {
  const { sellerId } = req.params;

  // Resolve to canonical clerkId — accepts UUID alias or clerkId directly.
  const canonicalClerkId = await resolveToClerkId(sellerId, "seller");
  if (!canonicalClerkId) return res.status(404).json({ error: "Seller not found" });

  const [sellerRow] = await db
    .select({
      clerkId:         users.clerkId,
      bannerUrl:       users.bannerUrl,
      displayName:     users.displayName,
      brandName:       users.brandName,
      bio:             users.bio,
      website:         users.website,
      profileImageUrl: users.profileImageUrl,
      avatarUrl:        users.avatarUrl,
      verified:        users.verified,
      verificationStatus: users.verificationStatus,
      activeStanding: users.activeStanding,
      policyRestricted: users.policyRestricted,
      brandType:       users.brandType,
      accountType:     users.accountType,
      foundingSellerNumber: users.foundingSellerNumber,
      vacationMode:    users.vacationMode,
      vacationMessage: users.vacationMessage,
      username:        users.username,
      storeLayout:     users.storeLayout,
      isOfficialAccount: users.isOfficialAccount,
      coverVideoUrl:   users.coverVideoUrl,
      coverPosterUrl:  users.coverPosterUrl,
      coverVideoModerationStatus: users.coverVideoModerationStatus,
      coverImageUrl: users.coverImageUrl,
      coverMediaType: users.coverMediaType,
    })
    .from(users)
    .where(and(eq(users.clerkId, canonicalClerkId), officialPostVisibleTo(optionalViewerId(req), users.clerkId)))
    .limit(1);

  if (!sellerRow) return res.status(404).json({ error: "Seller not found" });
  // One banner: a former storefront banner becomes the profile banner.
  const { bannerUrl: _legacyBanner, ...seller } = await withStorefrontBannerAdopted(req, sellerRow, objectStorage);
  const viewerId = optionalViewerId(req);
  if (viewerId && viewerId !== canonicalClerkId && await isBlockedEitherWay(viewerId, canonicalClerkId)) {
    return res.status(404).json({ error: "Seller not found" });
  }
  const [vacation, storeLanguage] = await Promise.all([
    getSellerVacationStatus(canonicalClerkId),
    getStoreLanguage(canonicalClerkId),
  ]);

  const activeProductsWhere = and(
    eq(products.ownerId, canonicalClerkId),
    eq(products.status, "active"),
    isNull(products.deletedAt),
  );
  const [sellerProducts, sellerPosts, [{ activeProductsCount }], [{ publicPostsCount }], likesCount, [followersRow], [followingRow], rating, salesCount] = await Promise.all([
    db
      .select()
      .from(products)
      .where(activeProductsWhere)
      .orderBy(desc(products.createdAt))
      .limit(50),
    db
      .select()
      .from(posts)
      .where(and(
        eq(posts.userId, canonicalClerkId),
        sql<boolean>`coalesce((${posts.visibility}->>'isPublic')::boolean, true) = true`,
        officialPostVisibleTo(viewerId, posts.userId),
        or(
          eq(posts.postStatus, "published"),
          and(eq(posts.postStatus, "scheduled"), lte(posts.scheduledAt, new Date())),
        ),
      ))
      .orderBy(desc(posts.createdAt))
      .limit(30),
    // True totals for the profile's "Shop N products" pill and video count —
    // the two lists above are capped pages, not counts.
    db.select({ activeProductsCount: count() }).from(products).where(activeProductsWhere),
    db.select({ publicPostsCount: count() }).from(posts)
      .where(and(eq(posts.userId, canonicalClerkId), publicPostCondition(undefined, undefined, { officialViewerId: viewerId }))),
    publicProfileLikes(canonicalClerkId),
    db.select({ total: count() }).from(follows).where(eq(follows.followingId, canonicalClerkId)),
    db.select({ total: count() }).from(follows).where(eq(follows.followerId, canonicalClerkId)),
    sellerRatingSummary(canonicalClerkId),
    sellerSalesCount(canonicalClerkId),
  ]);

  // Attach variants to each product — mirrors the /products list enrichment so
  // callers (e.g. the buyer Discover "From brands you follow" rail) can read a
  // real current price instead of guessing from a bare product row.
  const sellerProductIds = sellerProducts.map((p) => p.id);
  const sellerVariants = sellerProductIds.length > 0
    ? await applySalesToVariants(sellerProducts, await db.select().from(productVariants).where(inArray(productVariants.productId, sellerProductIds)))
    : [];
  const sellerVariantsByProduct: Record<string, typeof sellerVariants> = {};
  for (const v of sellerVariants) {
    if (!sellerVariantsByProduct[v.productId]) sellerVariantsByProduct[v.productId] = [];
    sellerVariantsByProduct[v.productId].push(v);
  }
  const sellerProductsWithVariants = sellerProducts.map((p) =>
    toPublicProduct(p, sellerVariantsByProduct[p.id] ?? []));

  // Attach tagged products per post
  const postIds = sellerPosts.map((p) => p.id);
  const tagsByPost = new Map<string, any[]>();
  if (postIds.length > 0) {
    const tags = await db
      .select({
        postId:    postTaggedProducts.postId,
        productId: postTaggedProducts.productId,
        position:  postTaggedProducts.position,
        name:      products.name,
        images:    products.images,
      })
      .from(postTaggedProducts)
      .leftJoin(products, eq(products.id, postTaggedProducts.productId))
      .where(and(inArray(postTaggedProducts.postId, postIds), taggedProductVisibleTo(viewerId)));

    for (const t of tags) {
      if (!tagsByPost.has(t.postId)) tagsByPost.set(t.postId, []);
      tagsByPost.get(t.postId)!.push(t);
    }
  }

  let profileImageUrl: string | null = seller.profileImageUrl ?? seller.avatarUrl ?? null;
  if (seller.profileImageUrl?.startsWith("/objects/")) {
    try {
      profileImageUrl = await objectStorage.getObjectEntityDownloadURL(seller.profileImageUrl);
    } catch (err) {
      req.log.warn({ err }, "Could not sign public seller profile image");
      profileImageUrl = seller.avatarUrl ?? null;
    }
  }

  return res.json({
    profile: {
      ...toPublicSellerProfile(seller),
      // Expose the canonical Clerk ID so callers can use it for follow/message/review actions.
      // This is safe: it's the functional identity needed by downstream authenticated endpoints,
      // not a secret (Clerk IDs are sent on every authenticated request header).
      clerkId:      canonicalClerkId,
      verified: deriveSellerVerified(seller),
      isOfficial: seller.isOfficialAccount === true,
      vacationMode: vacation.active,
      vacationMessage: vacation.active ? vacation.message : null,
      vacationUntil: vacation.until?.toISOString() ?? null,
      // Language tag the seller writes their store content in (no translation).
      storeLanguage,
      profileImageUrl,
      productsCount: Number(activeProductsCount),
      videosCount: Number(publicPostsCount),
      likesCount,
      followersCount: Number(followersRow?.total ?? 0),
      followingCount: Number(followingRow?.total ?? 0),
      // Same rollup as GET /api/reviews/seller/:id; 0 / 0 when unreviewed.
      avgRating: rating.avgRating,
      reviewCount: rating.totalCount,
      salesCount,
      // Cover video (null while unset or moderated away); never the raw status.
      ...publicCoverFields(seller),
      coverVideoModerationStatus: undefined,
    },
    products: sellerProductsWithVariants,
    posts: await attachCredits(sellerPosts.map((p) => ({ ...toPublicPost(p, tagsByPost.get(p.id) ?? []), creditHandle: p.creditHandle, creditName: p.creditName }))),
  });
});

// ─── GET /api/public/drops — buyer-facing active drops with countdown ─────────
// ?section=upcoming|live|recent narrows the browse screen's three tabs; the
// bare endpoint (no section) keeps its original "active, soonest first"
// shape for existing callers (Discover, Following).
router.get("/drops", async (req, res) => {
  setPublicCacheHeaders(res);
  const now = new Date();
  const section = typeof req.query.section === "string" ? req.query.section : undefined;

  const dropSelect = {
    id:                drops.id,
    ownerId:           drops.ownerId,
    name:              drops.name,
    type:              drops.type,
    status:            drops.status,
    releaseAt:         drops.releaseAt,
    endsAt:            drops.endsAt,
    heroImageUrl:      drops.heroImageUrl,
    heroVideoUrl:      drops.heroVideoUrl,
    launchTimezone:    drops.launchTimezone,
    estimatedShipDate: drops.estimatedShipDate,
    orderCount:        drops.orderCount,
    mfgProgress:       drops.mfgProgress,
    createdAt:         drops.createdAt,
  };

  let activeDrops;
  if (section === "recent") {
    activeDrops = await db.select(dropSelect).from(drops)
      .where(and(
        inArray(drops.status, ["closed", "fulfilled"]),
        isNotNull(drops.releaseAt),
      ))
      .orderBy(desc(drops.releaseAt))
      .limit(50);
  } else if (section === "live") {
    activeDrops = await db.select(dropSelect).from(drops)
      .where(and(
        eq(drops.status, "active"),
        isNotNull(drops.releaseAt),
        lte(drops.releaseAt, now),
        or(isNull(drops.endsAt), gt(drops.endsAt, now)),
      ))
      .orderBy(drops.releaseAt)
      .limit(50);
  } else if (section === "upcoming") {
    activeDrops = await db.select(dropSelect).from(drops)
      .where(and(
        eq(drops.status, "active"),
        isNotNull(drops.releaseAt),
        gt(drops.releaseAt, now),
      ))
      .orderBy(drops.releaseAt)
      .limit(50);
  } else {
    activeDrops = await db.select(dropSelect).from(drops)
      .where(eq(drops.status, "active"))
      .orderBy(drops.releaseAt)
      .limit(50);
  }

  if (activeDrops.length === 0) return res.json([]);

  const sellerIds = [...new Set(activeDrops.map((d) => d.ownerId))];
  const sellerRows = await db
    .select({ clerkId: users.clerkId, displayName: users.displayName, brandName: users.brandName })
    .from(users)
    .where(inArray(users.clerkId, sellerIds));
  const sellerMap = new Map(sellerRows.map((s) => [s.clerkId, s]));

  return res.json(activeDrops.map((d) => ({ ...d, seller: sellerMap.get(d.ownerId) ?? null })));
});

// ─── GET /api/public/drops/:id — single drop detail (countdown, live, or recap) ──
// Any non-draft status is visible: 'active' covers upcoming-countdown and live,
// 'closed'/'fulfilled' still resolve so the buyer page can render its recap
// state instead of a dead link once the drop is over.
router.get("/drops/:id", async (req, res) => {
  setPublicCacheHeaders(res);
  if (!isUuid(req.params.id)) return res.status(404).json({ error: "Drop not found" });
  const [drop] = await db
    .select()
    .from(drops)
    .where(and(eq(drops.id, req.params.id), ne(drops.status, "draft")))
    .limit(1);
  if (!drop) return res.status(404).json({ error: "Drop not found" });

  const { userId } = getAuth(req);
  // The response carries viewer-specific access (early access, members-only),
  // so a signed-in response must never be shared from a cache.
  setViewerScopedCacheHeaders(res, userId);
  const [[seller], dropProducts, isFollower, viewerIsMember, hasGrant] = await Promise.all([
    db
      .select({ displayName: users.displayName, brandName: users.brandName, verified: users.verified, verificationStatus: users.verificationStatus, activeStanding: users.activeStanding, policyRestricted: users.policyRestricted })
      .from(users)
      .where(eq(users.clerkId, drop.ownerId))
      .limit(1),
    db
      .select({
        id:             products.id,
        name:           products.name,
        description:    products.description,
        category:       products.category,
        status:         products.status,
        images:         products.images,
        isPreOrder:     products.isPreOrder,
        createdAt:      products.createdAt,
        stockRemaining: sql<number>`coalesce(sum(${productVariants.stock}), 0)`,
      })
      .from(products)
      .leftJoin(productVariants, eq(productVariants.productId, products.id))
      .where(and(eq(products.dropId, req.params.id), eq(products.status, "active"), isNull(products.deletedAt)))
      .groupBy(products.id)
      .orderBy(products.createdAt)
      .limit(50),
    userId
      ? db.select({ followerId: follows.followerId }).from(follows)
          .where(and(eq(follows.followerId, userId), eq(follows.followingId, drop.ownerId)))
          .limit(1)
          .then((rows) => rows.length > 0)
      : Promise.resolve(false),
    drop.membersOnly ? isPastBuyer(userId, drop.ownerId) : Promise.resolve(true),
    userId ? db.select({ buyerId: dropEarlyAccessGrants.buyerId }).from(dropEarlyAccessGrants)
      .where(and(eq(dropEarlyAccessGrants.dropId, drop.id), eq(dropEarlyAccessGrants.buyerId, userId)))
      .limit(1).then(rows => rows.length > 0) : Promise.resolve(false),
  ]);

  // The effective moment this viewer may buy/see the drop unlock — releaseAt
  // pulled forward by the seller's early-access window for their followers.
  const viewerHasEarlyAccess = viewerIsMember && ((isFollower && drop.earlyAccessMinutes > 0) || hasGrant);
  const effectiveReleaseAt = drop.releaseAt
    ? effectiveDropLaunchAt(drop.releaseAt, hasGrant ? grantEarlyAccessMinutes(drop.earlyAccessMinutes) : drop.earlyAccessMinutes, viewerHasEarlyAccess)
    : null;

  return res.json({
    ...drop,
    seller: seller
      ? { displayName: seller.displayName, brandName: seller.brandName, verified: deriveSellerVerified(seller) }
      : null,
    products: dropProducts.map((p) => ({ ...p, soldOut: p.stockRemaining <= 0 })),
    viewerHasEarlyAccess,
    effectiveReleaseAt,
    viewerIsMember,
  });
});

router.get("/drops/:id/notify", requireAuth, async (req, res): Promise<void> => {
  const userId = (req as any).clerkUserId as string;
  const dropId = typeof req.params.id === "string" ? req.params.id : undefined;
  if (!dropId) { res.status(400).json({ error: "drop id required" }); return; }
  if (!isUuid(dropId)) { res.status(404).json({ error: "Drop not found" }); return; }
  const [subscription] = await db
    .select({ id: dropAlertSubscriptions.id })
    .from(dropAlertSubscriptions)
    .where(and(eq(dropAlertSubscriptions.dropId, dropId), eq(dropAlertSubscriptions.userId, userId)))
    .limit(1);
  res.json({ subscribed: !!subscription });
});

router.post("/drops/:id/notify", requireAuth, async (req, res): Promise<void> => {
  const userId = (req as any).clerkUserId as string;
  const dropId = typeof req.params.id === "string" ? req.params.id : undefined;
  if (!dropId) { res.status(400).json({ error: "drop id required" }); return; }
  if (!isUuid(dropId)) { res.status(404).json({ error: "Drop not found" }); return; }
  const [drop] = await db.select({ id: drops.id }).from(drops)
    .where(and(eq(drops.id, dropId), eq(drops.status, "active")))
    .limit(1);
  if (!drop) { res.status(404).json({ error: "Drop not found or not active" }); return; }
  await db.insert(dropAlertSubscriptions).values({ dropId: drop.id, userId }).onConflictDoNothing();
  res.json({ subscribed: true });
});

router.delete("/drops/:id/notify", requireAuth, async (req, res): Promise<void> => {
  const userId = (req as any).clerkUserId as string;
  const dropId = typeof req.params.id === "string" ? req.params.id : undefined;
  if (!dropId) { res.status(400).json({ error: "drop id required" }); return; }
  if (!isUuid(dropId)) { res.status(404).json({ error: "Drop not found" }); return; }
  await db.delete(dropAlertSubscriptions).where(
    and(eq(dropAlertSubscriptions.dropId, dropId), eq(dropAlertSubscriptions.userId, userId)),
  );
  res.json({ subscribed: false });
});

// POST /api/public/sellers/:sellerId/visit
// A signed-in shopper is recorded once per seller per UTC day. A separate table
// prevents arbitrary public traffic from inflating a seller's conversion inputs.
// Accepts users.clerkId or users.id (UUID alias) — resolves to canonical clerkId.
router.post("/sellers/:sellerId/visit", requireAuth, async (req, res): Promise<void> => {
  const { sellerId } = req.params;
  const visitorId = (req as any).clerkUserId as string;
  if (!sellerId || typeof sellerId !== "string") {
    res.status(400).json({ error: "sellerId required" });
    return;
  }
  try {
    // Resolve UUID alias or clerkId to canonical clerkId.
    const canonicalClerkId = await resolveToClerkId(sellerId, "seller");
    if (!canonicalClerkId) {
      res.status(404).json({ error: "Seller not found" });
      return;
    }
    // Don't count owner visits.
    if (canonicalClerkId === visitorId) {
      res.status(204).end();
      return;
    }

    const [newVisit] = await db
      .insert(storefrontVisits)
      .values({
        sellerId: canonicalClerkId,
        visitorId,
        visitDate: new Date().toISOString().slice(0, 10),
      })
      .onConflictDoNothing()
      .returning({ id: storefrontVisits.id });

    if (newVisit) {
      await db
        .update(users)
        .set({
          storefrontVisitCount: sql`${users.storefrontVisitCount} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(users.clerkId, canonicalClerkId));
    }
    res.status(204).end();
  } catch (err) {
    req.log.error({ err, sellerId, visitorId }, "Storefront visit recording failed");
    res.status(500).json({ error: "failed" });
  }
});

// POST /api/public/sellers/:sellerId/store-visits
// Real, per-source traffic tracking for the seller Dashboard's Traffic
// sources panel (Discover feed / Search / Your profile / External links).
// Deliberately NOT behind requireAuth — an anonymous, signed-out shopper's
// visit is still real traffic and must still be counted (viewerUserId is
// nullable). Distinct from the deduped /visit endpoint above, which feeds
// the conversion-rate denominator; this one records every real visit so the
// per-source breakdown isn't a fabricated split of that other number.
// Accepts users.clerkId or users.id (UUID alias) — resolves to canonical clerkId.
const STORE_VISIT_SOURCES = new Set(["feed", "search", "profile", "external"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.post("/sellers/:sellerId/store-visits", async (req, res): Promise<void> => {
  const { sellerId } = req.params;
  if (!sellerId || typeof sellerId !== "string") {
    res.status(400).json({ error: "sellerId required" });
    return;
  }
  const rawSource = typeof req.body?.source === "string" ? req.body.source : "external";
  const source = STORE_VISIT_SOURCES.has(rawSource) ? rawSource : "external";
  const rawProductId = typeof req.body?.productId === "string" ? req.body.productId : null;
  const productId = rawProductId && UUID_RE.test(rawProductId) ? rawProductId : null;
  // Which client the visit came from (Audience report's device split): the
  // app declares it, a browser is sniffed from its User-Agent.
  const device = resolveDevice(req.body?.device, req.get("user-agent"));
  // Optional — a signed-out shopper still counts; getAuth() never throws when
  // there is no session, it just returns a null userId.
  const { userId: viewerUserId } = getAuth(req);

  try {
    const canonicalClerkId = await resolveToClerkId(sellerId, "seller");
    if (!canonicalClerkId) {
      res.status(404).json({ error: "Seller not found" });
      return;
    }
    // Don't count the seller viewing their own store/products.
    if (viewerUserId && canonicalClerkId === viewerUserId) {
      res.status(204).end();
      return;
    }
    await db.insert(storeVisits).values({
      sellerId: canonicalClerkId,
      productId,
      source,
      viewerUserId: viewerUserId ?? null,
      device,
    });
    res.status(204).end();
  } catch (err) {
    req.log.error({ err, sellerId, source, productId }, "Store visit recording failed");
    res.status(500).json({ error: "failed" });
  }
});

// ─── GET /api/public/posts ────────────────────────────────────────────────────
// Paginated public feed of all seller posts, newest-first. No auth required.
// Query params: ?ownerId=seller_xxx&limit=30&offset=0
router.get("/posts", async (req, res) => {
  try {
    const ownerId = singleQueryValue(req.query.ownerId);
    const page = parsePagination(req.query, { limit: 30 });
    if (!page.success || ownerId === null || (ownerId?.length ?? 0) > 160 || page.data.limit > 50) {
      return res.status(400).json({ error: "Invalid posts query", code: "VALIDATION_ERROR" });
    }
    const { limit: lim, offset: off } = page.data;
    const viewerId = optionalViewerId(req);
    // "Snooze suggested posts": the general (non-profile) feed shows only
    // accounts the viewer follows, plus their own posts, until the snooze ends.
    const followedOnly = !ownerId && viewerId && await suggestedPostsSnoozed(viewerId)
      ? or(
          eq(posts.userId, viewerId),
          inArray(posts.userId, db.select({ id: follows.followingId }).from(follows).where(eq(follows.followerId, viewerId))),
        )
      : undefined;

    // Fetch posts newest-first, joined with seller display info
    const pageRows = await db
      .select({
        id:          posts.id,
        userId:      posts.userId,
        mediaUrl:    posts.mediaUrl,
        thumbnailUrl: posts.thumbnailUrl,
        mediaUrls:   posts.mediaUrls,
        mediaType:   posts.mediaType,
        videoHlsUrl: posts.videoHlsUrl,
        aspectRatio: posts.aspectRatio,
        slides:      posts.slides,
        ...postDimsColumns,
        caption:     posts.caption,
        placeId:     posts.placeId,
        hashtags:    posts.hashtags,
        styleTags:   posts.styleTags,
        sound:       posts.sound,
        visibility:  posts.visibility,
        remixOfPostId: posts.remixOfPostId,
        createdAt:   posts.createdAt,
        creditHandle: posts.creditHandle,
        creditName:  posts.creditName,
        displayName: users.displayName,
        brandName:   users.brandName,
        avatarUrl: sql<string | null>`coalesce(${users.profileImageUrl}, ${users.avatarUrl})`,
        username:    users.username,
        isOfficialAccount: users.isOfficialAccount,
        verified:    users.verified,
        verificationStatus: users.verificationStatus,
        activeStanding: users.activeStanding,
        policyRestricted: users.policyRestricted,
      })
      .from(posts)
      .leftJoin(users, eq(users.clerkId, posts.userId))
      .where(and(
        ownerId ? eq(posts.userId, ownerId) : undefined,
        followedOnly,
        eq(users.accountType, "seller"),
        ownerId ? undefined : eq(posts.surface, "thread"),
        publicPostCondition(undefined, undefined, { officialViewerId: viewerId }),
        notBlockedWith(viewerId, posts.userId),
        // For You only: honour the viewer's "Not interested" hides (post or creator).
        ownerId ? undefined : notHiddenFromViewer(viewerId, posts.id, posts.userId),
      ))
      .orderBy(desc(posts.createdAt), asc(posts.id))
      .limit(lim)
      .offset(off);
    setPaginationHeaders(res, page.data, pageRows.length);

    // Muted words hide matching captions from this viewer only.
    const muted = await mutedPhrasesFor(viewerId);
    const rows = muted.length === 0 ? pageRows : pageRows.filter((row) =>
      !matchesMutedWords([row.caption ?? "", ...(row.hashtags ?? [])].join(" "), muted));

    if (rows.length === 0) {
      return res.json([]);
    }

    const postIds = rows.map((r) => r.id);
    // This viewer's own like/save/repost state (lib/viewerPostState.ts).
    const stateFor = await viewerPostStates(viewerId, postIds);

    // Fetch tagged products and interaction counts in parallel
    const [tagRows, likeRows, repostRows, shareRows, saveRows, commentRows] = await Promise.all([
      db
        .select({
          postId:    postTaggedProducts.postId,
          productId: postTaggedProducts.productId,
          position:  postTaggedProducts.position,
          name:      products.name,
          images:    products.images,
        })
        .from(postTaggedProducts)
        .leftJoin(products, eq(products.id, postTaggedProducts.productId))
        .where(and(inArray(postTaggedProducts.postId, postIds), taggedProductVisibleTo(viewerId)))
        .orderBy(postTaggedProducts.position),

      db
        .select({ postId: interactions.postId, cnt: count() })
        .from(interactions)
        .where(and(inArray(interactions.postId, postIds), eq(interactions.type, "like")))
        .groupBy(interactions.postId),

      db
        .select({ postId: interactions.postId, cnt: count() })
        .from(interactions)
        .where(and(inArray(interactions.postId, postIds), eq(interactions.type, "repost")))
        .groupBy(interactions.postId),

      db
        .select({ postId: interactions.postId, cnt: count() })
        .from(interactions)
        .where(and(inArray(interactions.postId, postIds), eq(interactions.type, "share")))
        .groupBy(interactions.postId),

      db
        .select({ postId: savedItems.targetId, cnt: count() })
        .from(savedItems)
        .where(and(inArray(savedItems.targetId, postIds), eq(savedItems.itemType, "post")))
        .groupBy(savedItems.targetId),

      visibleCommentCounts(postIds),
    ]);

    // Index by postId for O(1) lookup
    const tagsByPost: Record<string, typeof tagRows> = {};
    for (const t of tagRows) {
      if (!tagsByPost[t.postId]) tagsByPost[t.postId] = [];
      tagsByPost[t.postId].push(t);
    }
    const likesByPost: Record<string, number> = {};
    for (const r of likeRows) if (r.postId) likesByPost[r.postId] = Number(r.cnt);
    const repostsByPost: Record<string, number> = {};
    for (const r of repostRows) if (r.postId) repostsByPost[r.postId] = Number(r.cnt);
    const sharesByPost: Record<string, number> = {};
    for (const r of shareRows) if (r.postId) sharesByPost[r.postId] = Number(r.cnt);
    const savesByPost: Record<string, number> = {};
    for (const r of saveRows) if (r.postId) savesByPost[r.postId] = Number(r.cnt);
    const commentsByPost: Record<string, number> = Object.fromEntries(commentRows);
    const remixOfByPost = await remixCredits(rows);

    const locationById = await locationsByPlaceId(rows.map((p) => p.placeId));
    const baseResult = rows.map((p) => ({
      location:       p.placeId ? locationById.get(p.placeId) ?? null : null,
      id:             p.id,
      userId:         p.userId,
      remixOf:        remixOfByPost.get(p.id) ?? null,
      mediaUrl:       p.mediaUrl,
      thumbnailUrl:   p.thumbnailUrl,
      mediaUrls:      p.mediaUrls,
      mediaType:      p.mediaType,
      videoHlsUrl:    p.videoHlsUrl ?? null,
      aspectRatio:    p.aspectRatio,
      slides:         p.slides,
      ...postDimsPayload(p),
      caption:        p.caption,
      hashtags:       p.hashtags,
      styleTags:      p.styleTags,
      sound:          p.sound,
      visibility:     p.visibility,
      createdAt:      p.createdAt,
      seller: {
        displayName: p.displayName,
        brandName:   p.brandName,
        username:    p.username ?? null,
        avatarUrl: p.avatarUrl,
        verified:    deriveSellerVerified(p),
        isOfficial:  p.isOfficialAccount === true,
      },
      creditHandle:   p.creditHandle,
      creditName:     p.creditName,
      taggedProducts: (tagsByPost[p.id] ?? []).map((t) => ({
        productId: t.productId,
        position:  t.position,
        name:      t.name,
        images:    t.images,
      })),
      likesCount:    p.visibility?.showLikeCount === false ? null : likesByPost[p.id] ?? 0,
      repostsCount:  repostsByPost[p.id]  ?? 0,
      sharesCount:   sharesByPost[p.id]   ?? 0,
      savesCount:    savesByPost[p.id]    ?? 0,
      commentsCount: commentsByPost[p.id] ?? 0,
      ...stateFor(p.id),
    }));

    return res.json(await attachPostExtras(await attachQuoteData(await attachCredits(baseResult), viewerId)));
  } catch (err) {
    req.log.error({ err }, "Failed to fetch public posts");
    return res.status(500).json({ error: "Failed to fetch posts" });
  }
});

// ─── GET /api/public/trending ─────────────────────────────────────────────────
// Serves the pre-computed daily trending list from trending_cache.
// The list is calculated once per day by the computeTrending background job
// (velocity-normalised engagement, category diversity, seeded jitter, boost bump).
// On a cache miss (e.g. very first request of the day), computation runs
// synchronously so the response is still correct.
// Query params: ?limit=20
router.get("/trending", async (req, res) => {
  try {
    // Trending is recomputed at most once a day server-side; a longer client
    // cache window is safe and cuts repeat load meaningfully.
    const viewerId = optionalViewerId(req);
    if (viewerId) setViewerScopedCacheHeaders(res, viewerId);
    else setPublicCacheHeaders(res, { maxAgeSeconds: 60, staleWhileRevalidateSeconds: 300 });
    const blocked = await blockedUserIds(viewerId);
    const page = parsePagination(req.query, { limit: 20 });
    if (!page.success || page.data.limit > 50 || page.data.offset !== 0) {
      return res.status(400).json({ error: "Invalid trending query", code: "VALIDATION_ERROR" });
    }
    const lim = page.data.limit;
    const today = new Date().toISOString().slice(0, 10); // 'YYYY-MM-DD' UTC

    // ── Attempt cache read ───────────────────────────────────────────────────
    const [cached] = await db
      .select()
      .from(trendingCache)
      .where(eq(trendingCache.cacheDate, today))
      .limit(1);

    if (cached && isCacheFresh(cached.computedAt) && Array.isArray(cached.results) && cached.results.length > 0) {
      const items = (cached.results as any[]).filter((item: any) => !blocked.has(item.brandId)).slice(0, lim).map((item: any, i: number) => ({
        ...item,
        rank: i + 1,
      }));
      return res.json({ trending: items, computedAt: cached.computedAt, source: "cache" });
    }

    // ── Cache miss — compute synchronously (once per day maximum) ───────────
    // Use a module-level Promise so all concurrent requests share one computation.
    req.log.info({ cacheDate: today }, "Trending cache miss; computing synchronously");
    if (!trendingInflight) {
      trendingInflight = computeTrendingForToday().finally(() => {
        trendingInflight = null;
      });
    }
    await trendingInflight;

    const [fresh] = await db
      .select()
      .from(trendingCache)
      .where(eq(trendingCache.cacheDate, today))
      .limit(1);

    if (fresh && Array.isArray(fresh.results)) {
      const items = (fresh.results as any[]).filter((item: any) => !blocked.has(item.brandId)).slice(0, lim).map((item: any, i: number) => ({
        ...item,
        rank: i + 1,
      }));
      return res.json({ trending: items, computedAt: fresh.computedAt, source: "computed" });
    }

    return res.json({ trending: [], source: "empty" });
  } catch (err) {
    req.log.error({ err }, "Failed to fetch public trending results");
    return res.status(500).json({ error: "Failed to fetch trending" });
  }
});

// ─── GET /api/public/profiles/:username ───────────────────────────────────────
//
// Unauthenticated. Resolves a normalized username to a safe public profile DTO.
//
// Security guarantees:
// - No Clerk ID is ever returned in the response.
// - Deleted / tombstoned accounts (deletedAt IS NOT NULL) → 404.
// - Accounts with no username or accountType → 404.
// - Only returns fields safe for public display.
// - Rate-limited to the "public-read" policy (240 req / 5 min per IP).
//
// Response:
//   { id, username, accountType, displayName, bio, avatarUrl, verified }
//
// IMPORTANT: `id` is the opaque internal DB UUID, never the Clerk ID.
// Public profile read endpoints accept this UUID as an alias and resolve it to the
// canonical account ID internally before applying ownership, block, and privacy rules.
router.get("/profiles/:username", async (req, res) => {
  const rawUsername = req.params.username;

  // Normalize: lowercase, letters/numbers/underscores only, 3–30 chars.
  if (!rawUsername || typeof rawUsername !== "string") {
    res.status(400).json({ error: "username is required" });
    return;
  }
  const normalized = rawUsername.trim().toLowerCase().replace(/[^a-z0-9_]/g, "");
  if (normalized.length < 3 || normalized.length > 30) {
    res.status(400).json({ error: "Invalid username format" });
    return;
  }

  try {
    const [userRow] = await db
      .select({
        id:          users.id,
        clerkId:     users.clerkId,
        bannerUrl:   users.bannerUrl,
        username:    users.username,
        accountType: users.accountType,
        displayName: users.displayName,
        name:        users.name,
        bio:         users.bio,
        avatarUrl:   users.avatarUrl,
        profileImageUrl: users.profileImageUrl,
        verified:    users.verified,
        isOfficialAccount: users.isOfficialAccount,
        deletedAt:   users.deletedAt,
        deletionRequestedAt: users.deletionRequestedAt,
        coverVideoUrl:  users.coverVideoUrl,
        coverPosterUrl: users.coverPosterUrl,
        coverVideoModerationStatus: users.coverVideoModerationStatus,
        coverImageUrl: users.coverImageUrl,
        coverMediaType: users.coverMediaType,
      })
      .from(users)
      // Case-insensitive lookup using the normalized form.
      .where(and(sql`lower(${users.username}) = ${normalized}`, officialPostVisibleTo(optionalViewerId(req), users.clerkId)))
      .limit(1);

    // Not found.
    if (!userRow) {
      res.status(404).json({ error: "Profile not found" });
      return;
    }
    const { bannerUrl: _legacyBanner, ...user } = await withStorefrontBannerAdopted(req, userRow, objectStorage);

    // Tombstoned / deleted account.
    if (user.deletedAt || user.deletionRequestedAt) {
      res.status(404).json({ error: "Profile not found" });
      return;
    }

    // Blocked in either direction: the profile is invisible to this viewer.
    const viewerId = optionalViewerId(req);
    if (viewerId && viewerId !== user.clerkId && await isBlockedEitherWay(viewerId, user.clerkId)) {
      res.status(404).json({ error: "Profile not found" });
      return;
    }

    // Must have an accountType and a username.
    if (!user.accountType || !user.username) {
      res.status(404).json({ error: "Profile not found" });
      return;
    }

    // Resolve public avatar — prefer uploaded image, fall back to Clerk avatar.
    // Object-storage /objects/ paths are private — never expose them directly.
    let avatarUrl: string | null = user.avatarUrl ?? null;
    if (user.profileImageUrl && typeof user.profileImageUrl === "string") {
      if (user.profileImageUrl.startsWith("http")) {
        avatarUrl = user.profileImageUrl;
      }
    }

    const verified = user.isOfficialAccount === true || deriveSellerVerified(user as any);

    res.json({
      id:          user.id,
      username:    user.username,
      accountType: user.accountType,
      displayName: user.displayName || (user.username ? `@${user.username}` : null),
      bio:         user.bio ?? null,
      avatarUrl,
      verified,
      isOfficial:  user.isOfficialAccount === true,
      ...publicCoverFields(user),
    });
  } catch (err) {
    req.log.error({ err }, "Failed to resolve public profile by username");
    res.status(500).json({ error: "Failed to load profile" });
  }
});

// ─── GET /api/public/discover/feed ────────────────────────────────────────────
// Serves the pre-computed daily Discover seller ranking from
// seller_ranking_cache. The list is calculated once per day by the
// computeSellerRanking background job (recency-decayed engagement,
// follower-normalized, rotation bonus, capped at 2 products per seller,
// cold-start fallback to newest active brands). On a cache miss, computation
// runs synchronously so the response is still correct (deduped via an
// in-flight promise so concurrent requests share one computation).
// Unauthenticated — signed-out buyers can browse Discover.
// Query params: ?limit=20&offset=0 (limit capped at 50)
router.get("/discover/feed", async (req, res) => {
  try {
    const page = parsePagination(req.query, { limit: 20 });
    if (!page.success || page.data.limit > 50 || page.data.offset < 0) {
      return res.status(400).json({ error: "Invalid discover query", code: "VALIDATION_ERROR" });
    }
    const { limit, offset } = page.data;
    const today = new Date().toISOString().slice(0, 10); // 'YYYY-MM-DD' UTC
    // Sellers with a block relationship to the viewer are dropped from the
    // shared daily ranking per request; signed-in responses are not shared-cached.
    const viewerId = optionalViewerId(req);
    if (viewerId) setViewerScopedCacheHeaders(res, viewerId);
    const blocked = await blockedUserIds(viewerId);

    const paginate = (rawItems: any[], source: "cache" | "computed") => {
      const allItems = blocked.size ? rawItems.filter((item) => !blocked.has(item.brandId)) : rawItems;
      const items = allItems.slice(offset, offset + limit).map((item, i) => ({
        ...item,
        rank: offset + i + 1,
      }));
      const nextOffset = offset + limit < allItems.length ? offset + limit : null;
      return { items, nextOffset, source };
    };

    // ── Attempt cache read ───────────────────────────────────────────────────
    const [cached] = await db
      .select()
      .from(sellerRankingCache)
      .where(eq(sellerRankingCache.cacheDate, today))
      .limit(1);

    if (cached && isSellerRankingCacheFresh(cached.computedAt) && Array.isArray(cached.results) && cached.results.length > 0) {
      const { items, nextOffset } = paginate(cached.results as any[], "cache");
      return res.json({ items, computedAt: cached.computedAt, source: "cache", nextOffset });
    }

    // ── Cache miss — compute synchronously (once per day maximum) ───────────
    req.log.info({ cacheDate: today }, "Discover feed cache miss; computing synchronously");
    if (!sellerRankingInflight) {
      sellerRankingInflight = computeSellerRankingForToday().finally(() => {
        sellerRankingInflight = null;
      });
    }
    await sellerRankingInflight;

    const [fresh] = await db
      .select()
      .from(sellerRankingCache)
      .where(eq(sellerRankingCache.cacheDate, today))
      .limit(1);

    if (fresh && Array.isArray(fresh.results) && fresh.results.length > 0) {
      const { items, nextOffset } = paginate(fresh.results as any[], "computed");
      return res.json({ items, computedAt: fresh.computedAt, source: "computed", nextOffset });
    }

    return res.json({ items: [], computedAt: fresh?.computedAt ?? new Date().toISOString(), source: "empty", nextOffset: null });
  } catch (err) {
    req.log.error({ err }, "Failed to fetch discover feed");
    return res.status(500).json({ error: "Failed to fetch discover feed" });
  }
});

// ─── GET /api/public/username-check ─────────────────────────────────────────
// Unauthenticated live-availability check for the onboarding username field,
// used before a Clerk account exists (the authenticated variant at
// /api/auth/username/check needs a signed-in session, which isn't available
// until sign-up completes). Never leaks anything beyond taken/available.
const PUBLIC_USERNAME_REGEX = /^[a-zA-Z0-9_]{3,30}$/;

router.get("/username-check", async (req, res) => {
  // A repeated ?username= arrives as an array; only a single string is a username.
  const raw = (typeof req.query.username === "string" ? req.query.username : "").trim().toLowerCase();

  if (!raw) {
    res.json({ available: false, error: "Username is required." });
    return;
  }
  if (/\s/.test(raw) || !PUBLIC_USERNAME_REGEX.test(raw)) {
    res.json({ available: false, error: "Letters, numbers, and underscores only (3–30 characters)." });
    return;
  }

  try {
    const [existing] = await db
      .select({ clerkId: users.clerkId })
      .from(users)
      .where(eq(sql`lower(${users.username})`, raw))
      .limit(1);
    if (existing) {
      res.json({ available: false, error: "Username is already taken." });
    } else if (isPlatformImpersonationHandle(raw)) {
      res.json({ available: false, error: "That username is reserved." });
    } else {
      res.json({ available: true });
    }
  } catch (err) {
    req.log.error({ err }, "Failed to check username availability");
    // Fail open: never block sign-up on a transient check failure — the
    // server still enforces uniqueness at submit time regardless.
    res.json({ available: true });
  }
});

// ─── GET /api/public/email-check ────────────────────────────────────────────
// Unauthenticated, case-insensitive email-availability check for a new
// account's signup step (including "Add account -> Create new account" from
// the account switcher, where the caller may or may not already have a
// session for a *different* account). Never leaks anything beyond
// taken/available — the message points at logging in rather than confirming
// which account owns the address.
const PUBLIC_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

router.get("/email-check", async (req, res) => {
  const raw = (typeof req.query.email === "string" ? req.query.email : "").trim().toLowerCase();

  if (!raw || raw.length > 320 || !PUBLIC_EMAIL_REGEX.test(raw)) {
    res.json({ available: false, error: "Enter a valid email address." });
    return;
  }

  try {
    const [existing] = await db
      .select({ clerkId: users.clerkId })
      .from(users)
      .where(eq(sql`lower(${users.email})`, raw))
      .limit(1);
    res.json(existing
      ? { available: false, error: "An account with this email already exists. Log in instead.", code: "EMAIL_TAKEN" }
      : { available: true });
  } catch (err) {
    req.log.error({ err }, "Failed to check email availability");
    // Fail open: never block sign-up on a transient check failure — Clerk
    // itself still enforces email uniqueness for the actual signup.
    res.json({ available: true });
  }
});

export default router;

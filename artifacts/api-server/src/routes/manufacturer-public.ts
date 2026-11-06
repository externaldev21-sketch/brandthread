/**
 * Public manufacturer directory — no auth required for reads.
 * Mounted at /api/manufacturers/public
 *
 * GET  /              list active public manufacturers (search, country, specialty,
 *                     category, minYears, maxMoq, verified, hasPhotos, sort)
 * GET  /facets        countries, specialties and categories in the live directory, with counts
 * POST /apply         legacy anonymous application — stays private and pending; the
 *                     portal's authenticated signup (POST /manufacturers/register) is listed once verified
 * GET  /:id           get a single public manufacturer profile
 */
import { Router } from "express";
import { getAuth } from "@clerk/express";
import { db, manufacturers, manufacturerReviews, sampleOrders, users, manufacturerProducts, manufacturerProductPriceTiers } from "@workspace/db";
import { eq, and, ilike, sql, or, inArray, desc, gte, lte, isNotNull, type SQL } from "drizzle-orm";
import { containsSearchPattern, normalizeSearchTerm } from "../lib/search";
import { ApplyAsManufacturerBody } from "@workspace/api-zod";
import { ObjectStorageService } from "../lib/objectStorage";
import { requireAuth } from "../middlewares/requireAuth";
import { setPublicCacheHeaders } from "../lib/httpCache";
import { parsePagination, setPaginationHeaders } from "../lib/pagination";
import { contactFieldsForViewer } from "../lib/manufacturerTrust";
import { sellerNameSql } from "../lib/sellerName";
import { rateLimit } from "../middlewares/rateLimit";
import { MANUFACTURER_CATEGORIES, categorizeManufacturer, manufacturerCategoryPattern } from "@workspace/manufacturer-flow";

const router = Router();
const objectStorage = new ObjectStorageService();

const publicManufacturerFields = {
  id:              manufacturers.id,
  businessName:    manufacturers.businessName,
  country:         manufacturers.country,
  city:            manufacturers.city,
  specialty:       manufacturers.specialty,
  description:     manufacturers.description,
  yearsInBusiness: manufacturers.yearsInBusiness,
  moq:             manufacturers.moq,
  photos:          manufacturers.photos,
  // website / contact email / phone are never part of the public directory:
  // sellers see them on /manufacturers/partners/:id after their first paid order.
  timeZone:        manufacturers.timeZone,
  priceRange:      manufacturers.priceRange,
  sampleTurnaround: manufacturers.sampleTurnaround,
  bulkTurnaround:  manufacturers.bulkTurnaround,
  ratingBasisPoints: manufacturers.ratingBasisPoints,
  responseTime:    manufacturers.responseTime,
  verifiedAt:      manufacturers.verifiedAt,
  createdAt:       manufacturers.createdAt,
  updatedAt:       manufacturers.updatedAt,
  revision:        manufacturers.revision,
  status:          manufacturers.status,
  isPublicDirectory: manufacturers.isPublicDirectory,
  verificationStatus: manufacturers.verificationStatus,
};

type ReviewSummary = { rating: number | null; reviewCount: number };

async function getReviewSummaries(manufacturerIds: string[]): Promise<Map<string, ReviewSummary>> {
  if (manufacturerIds.length === 0) return new Map();
  const rows = await db.select({
    manufacturerId: manufacturerReviews.manufacturerId,
    reviewCount: sql<number>`count(*)::integer`,
    rating: sql<number>`round(avg(${manufacturerReviews.rating})::numeric, 2)::float`,
  }).from(manufacturerReviews)
    .where(inArray(manufacturerReviews.manufacturerId, manufacturerIds))
    .groupBy(manufacturerReviews.manufacturerId);
  return new Map(rows.map((row) => [row.manufacturerId, {
    rating: Number(row.rating),
    reviewCount: Number(row.reviewCount),
  }]));
}

function serializeManufacturerReview(row: {
  id: string;
  sellerId: string;
  sellerName: string | null;
  rating: number;
  qualityRating: number;
  communicationRating: number;
  deliveryRating: number;
  comment: string;
  createdAt: Date;
}) {
  return {
    id: row.id,
    sellerId: row.sellerId,
    sellerName: row.sellerName?.trim() || "Verified seller",
    rating: row.rating,
    qualityRating: row.qualityRating,
    communicationRating: row.communicationRating,
    deliveryRating: row.deliveryRating,
    comment: row.comment,
    createdAt: row.createdAt.toISOString(),
  };
}

async function listManufacturerReviews(manufacturerId: string) {
  const rows = await db.select({
    id: manufacturerReviews.id,
    sellerId: manufacturerReviews.sellerId,
    sellerName: sellerNameSql,
    rating: manufacturerReviews.rating,
    qualityRating: manufacturerReviews.qualityRating,
    communicationRating: manufacturerReviews.communicationRating,
    deliveryRating: manufacturerReviews.deliveryRating,
    comment: manufacturerReviews.comment,
    createdAt: manufacturerReviews.createdAt,
  }).from(manufacturerReviews)
    .leftJoin(users, eq(users.clerkId, manufacturerReviews.sellerId))
    .where(eq(manufacturerReviews.manufacturerId, manufacturerId))
    .orderBy(desc(manufacturerReviews.createdAt));
  return rows.map(serializeManufacturerReview);
}

async function serializePublicManufacturer(
  mfr: typeof publicManufacturerFields extends infer _T ? any : never,
  summary?: ReviewSummary,
  reviews?: Awaited<ReturnType<typeof listManufacturerReviews>>,
) {
  if (mfr.status !== "active" || mfr.isPublicDirectory !== true || mfr.verificationStatus !== "verified") return null;
  const {
    status: _status, isPublicDirectory: _isPublicDirectory, verificationStatus: _verificationStatus,
    photos: storedPhotos, ...publicFields
  } = mfr;
  // Publicly cached, so never viewer-specific: contact details always hidden here.
  const contact = contactFieldsForViewer({ description: mfr.description }, false);
  const photos = await Promise.all((storedPhotos ?? [])
    .filter((path: unknown): path is string => typeof path === "string" && path.startsWith("/objects/"))
    .map((path: string) => objectStorage.getObjectEntityDownloadURL(path)));
  return {
    ...publicFields,
    photos,
    description: contact.description,
    website: null,
    contactHidden: true,
    verified: true,
    isVerified: !!mfr.verifiedAt,
    // Derived from the manufacturer's own specialty/description text (see
    // lib/manufacturer-flow/src/categories.ts) — no stored column to backfill.
    categories: categorizeManufacturer(mfr.specialty, mfr.description),
    rating: summary?.rating ?? null,
    reviewCount: summary?.reviewCount ?? 0,
    reviews: reviews ?? [],
    responseTime: mfr.responseTime || null,
    ratingBasisPoints: undefined,
    verifiedAt: mfr.verifiedAt?.toISOString() ?? null,
    createdAt: mfr.createdAt.toISOString(),
    updatedAt: mfr.updatedAt.toISOString(),
  };
}

// ── GET /api/manufacturers/public ─────────────────────────────────────────────

// Every sort ends on the primary key so ?limit=&offset= pages (the hub's
// Brandthread Manufacturers grid) never repeat or skip rows that tie.
const DIRECTORY_SORTS: Record<string, SQL> = {
  recommended: sql`${manufacturers.verifiedAt} DESC NULLS LAST, jsonb_array_length(COALESCE(${manufacturers.photos}::jsonb, '[]'::jsonb)) > 0 DESC, ${manufacturers.ratingBasisPoints} DESC, ${manufacturers.createdAt} DESC, ${manufacturers.id}`,
  newest: sql`${manufacturers.createdAt} DESC, ${manufacturers.id}`,
  experience: sql`${manufacturers.yearsInBusiness} DESC, ${manufacturers.createdAt} DESC, ${manufacturers.id}`,
  rating: sql`${manufacturers.ratingBasisPoints} DESC, ${manufacturers.createdAt} DESC, ${manufacturers.id}`,
  moq: sql`${manufacturers.moq} ASC, ${manufacturers.createdAt} DESC, ${manufacturers.id}`,
};

function intParam(value: unknown, min: number, max: number): number | null {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return parsed >= min && parsed <= max ? parsed : null;
}

const HAS_PHOTOS = sql`jsonb_array_length(COALESCE(${manufacturers.photos}::jsonb, '[]'::jsonb)) > 0`;

// ── GET /api/manufacturers/public/facets ──────────────────────────────────────

router.get("/facets", async (req, res) => {
  try {
    const live = and(eq(manufacturers.isPublicDirectory, true), eq(manufacturers.status, "active"), eq(manufacturers.verificationStatus, "verified"));
    const [countries, specialties, [total], categoryText] = await Promise.all([
      db.select({ name: manufacturers.country, count: sql<number>`count(*)::integer` })
        .from(manufacturers).where(live).groupBy(manufacturers.country).orderBy(sql`count(*) DESC`, manufacturers.country),
      db.select({ name: manufacturers.specialty, count: sql<number>`count(*)::integer` })
        .from(manufacturers).where(live).groupBy(manufacturers.specialty).orderBy(sql`count(*) DESC`, manufacturers.specialty),
      db.select({ count: sql<number>`count(*)::integer` }).from(manufacturers).where(live),
      db.select({ specialty: manufacturers.specialty, description: manufacturers.description }).from(manufacturers).where(live),
    ]);
    const categoryCounts = new Map<string, number>();
    for (const row of categoryText) {
      for (const key of categorizeManufacturer(row.specialty, row.description)) {
        categoryCounts.set(key, (categoryCounts.get(key) ?? 0) + 1);
      }
    }
    res.json({
      total: total?.count ?? 0,
      countries: countries.filter((row) => row.name?.trim()),
      specialties: specialties.filter((row) => row.name?.trim()),
      // Every picker category, in picker order, including empty ones.
      categories: MANUFACTURER_CATEGORIES.map((category) => ({ key: category.key, count: categoryCounts.get(category.key) ?? 0 })),
    });
  } catch (err) {
    req.log.error({ err }, "Failed to load manufacturer directory facets");
    res.status(500).json({ error: "Failed to load filters" });
  }
});

router.get("/", async (req, res) => {
  try {
    setPublicCacheHeaders(res);
    const { q, country, specialty, category, verified, hasPhotos, sort } = req.query as Record<string, string>;
    const searchTerm = normalizeSearchTerm(q);
    const countryTerm = normalizeSearchTerm(country, 80);
    const specialtyTerm = normalizeSearchTerm(specialty, 100);
    const minYears = intParam(req.query.minYears, 0, 200);
    const maxMoq = intParam(req.query.maxMoq, 1, 10_000_000);

    const conditions: SQL[] = [
      eq(manufacturers.isPublicDirectory, true),
      eq(manufacturers.status, "active"),
      eq(manufacturers.verificationStatus, "verified"),
    ];
    if (minYears != null) conditions.push(gte(manufacturers.yearsInBusiness, minYears));
    if (maxMoq != null) conditions.push(lte(manufacturers.moq, maxMoq));
    if (verified === "true") conditions.push(isNotNull(manufacturers.verifiedAt));
    if (hasPhotos === "true") conditions.push(HAS_PHOTOS);

    if (countryTerm) {
      conditions.push(eq(manufacturers.country, countryTerm));
    }

    if (searchTerm) {
      const like = containsSearchPattern(searchTerm);
      conditions.push(
        or(
          ilike(manufacturers.businessName, like),
          ilike(manufacturers.specialty, like),
          ilike(manufacturers.description, like),
          ilike(manufacturers.country, like),
        )!,
      );
    }

    if (specialtyTerm) {
      conditions.push(ilike(manufacturers.specialty, containsSearchPattern(specialtyTerm)));
    }

    if (typeof category === "string" && category) {
      const pattern = manufacturerCategoryPattern(category, "postgres");
      if (!pattern) return void res.status(400).json({ error: "Unknown category", code: "VALIDATION_ERROR" });
      // Same word-start keyword match the app uses (categorizeManufacturer).
      conditions.push(sql`(${manufacturers.specialty} || ' ' || coalesce(${manufacturers.description}, '')) ~* ${pattern}`);
    }

    const page = parsePagination(req.query, { limit: 100 });
    if (!page.success) return void res.status(400).json({ error: "Invalid pagination", code: "VALIDATION_ERROR" });
    const { limit, offset } = page.data;

    const rows = await db
      .select(publicManufacturerFields)
      .from(manufacturers)
      .where(and(...conditions))
      // Own keys only: ?sort=constructor / toString must not pick up an
      // Object.prototype member (that reached drizzle's orderBy and 500ed).
      .orderBy(typeof sort === "string" && Object.prototype.hasOwnProperty.call(DIRECTORY_SORTS, sort) ? DIRECTORY_SORTS[sort] : DIRECTORY_SORTS.recommended)
      .limit(limit)
      .offset(offset);
    setPaginationHeaders(res, page.data, rows.length);

    const summaries = await getReviewSummaries(rows.map((row) => row.id));
    const serialized = await Promise.all(rows.map((row) =>
      serializePublicManufacturer(row, summaries.get(row.id))));
    res.json(serialized.filter((row) => row !== null));
  } catch (err) {
    req.log.error({ err }, "Failed to fetch public manufacturers");
    res.status(500).json({ error: "Failed to fetch manufacturers" });
  }
});

// ── GET/POST /api/manufacturers/public/:id/reviews ───────────────────────────

router.get("/:id/reviews", async (req, res) => {
  const manufacturerId = String(req.params.id);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(manufacturerId)) {
    res.status(400).json({ error: "A canonical manufacturer UUID is required" }); return;
  }
  setPublicCacheHeaders(res);
  const [manufacturer] = await db.select({ id: manufacturers.id }).from(manufacturers).where(and(
    eq(manufacturers.id, manufacturerId),
    eq(manufacturers.status, "active"),
    eq(manufacturers.isPublicDirectory, true),
    eq(manufacturers.verificationStatus, "verified"),
  )).limit(1);
  if (!manufacturer) { res.status(404).json({ error: "Not found" }); return; }
  res.json(await listManufacturerReviews(manufacturer.id));
});

router.post("/:id/reviews", requireAuth, async (req, res) => {
  const manufacturerId = String(req.params.id);
  const { userId } = getAuth(req);
  if (!userId) { res.status(401).json({ error: "Unauthorized" }); return; }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(manufacturerId)) {
    res.status(400).json({ error: "A canonical manufacturer UUID is required" }); return;
  }
  const { sampleOrderId, rating, qualityRating, communicationRating, deliveryRating, comment = "" } = req.body ?? {};
  const ratings = [rating, qualityRating, communicationRating, deliveryRating];
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sampleOrderId ?? "")
    || ratings.some((value) => !Number.isInteger(value) || value < 1 || value > 5)) {
    res.status(400).json({ error: "sampleOrderId and integer ratings from 1 to 5 are required" }); return;
  }
  if (typeof comment !== "string" || comment.trim().length > 2000) {
    res.status(400).json({ error: "Comment must be 2,000 characters or fewer" }); return;
  }

  const [eligibleOrder] = await db.select({ id: sampleOrders.id }).from(sampleOrders).where(and(
    eq(sampleOrders.id, sampleOrderId),
    eq(sampleOrders.sellerId, userId),
    eq(sampleOrders.manufacturerId, manufacturerId),
    inArray(sampleOrders.orderType, ["sample", "bulk"]),
    inArray(sampleOrders.status, ["delivered", "review_needed", "approved", "rejected", "revision_requested", "completed"]),
  )).limit(1);
  if (!eligibleOrder) {
    res.status(403).json({ error: "A completed manufacturer order or delivered sample is required" }); return;
  }

  const [duplicate] = await db.select({ id: manufacturerReviews.id }).from(manufacturerReviews)
    .where(eq(manufacturerReviews.sampleOrderId, eligibleOrder.id)).limit(1);
  if (duplicate) { res.status(409).json({ error: "This order has already been reviewed" }); return; }

  try {
    const created = await db.transaction(async (tx) => {
      const [review] = await tx.insert(manufacturerReviews).values({
        sellerId: userId,
        manufacturerId,
        sampleOrderId: eligibleOrder.id,
        rating,
        qualityRating,
        communicationRating,
        deliveryRating,
        comment: comment.trim(),
      }).returning();
      await tx.update(manufacturers).set({
        ratingBasisPoints: sql`COALESCE((
          SELECT ROUND(AVG(rating) * 100)::integer
          FROM manufacturer_reviews
          WHERE manufacturer_id = ${manufacturerId}
        ), 0)`,
        updatedAt: new Date(),
      }).where(eq(manufacturers.id, manufacturerId));
      return review;
    });
    const [seller] = await db.select({ publicName: sellerNameSql }).from(users)
      .where(eq(users.clerkId, userId)).limit(1);
    res.status(201).json(serializeManufacturerReview({
      ...created,
      sellerName: seller?.publicName ?? null,
    }));
  } catch (error: any) {
    if (error?.code === "23505") {
      res.status(409).json({ error: "This order has already been reviewed" }); return;
    }
    req.log.error({ err: error, manufacturerId, sampleOrderId }, "Failed to create manufacturer review");
    res.status(500).json({ error: "Failed to create review" });
  }
});

// ── POST /api/manufacturers/public/apply ──────────────────────────────────────
// No Clerk auth — public application form submission. Applications remain
// private and pending until an authenticated review/claim flow approves them.

router.post("/apply", rateLimit("email-subscribe"), async (req, res) => {
  try {
    const parsed = ApplyAsManufacturerBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() }); return;
    }
    const {
      businessName, country, city, specialty, description,
      yearsInBusiness, website, contactEmail,
      moq, priceRange, bulkTurnaround, sampleTurnaround,
      clientRequestId,
    } = parsed.data;
    const [duplicate] = await db.select({ id: manufacturers.id, status: manufacturers.status })
      .from(manufacturers)
      .where(eq(manufacturers.applicationRequestId, clientRequestId))
      .limit(1);
    if (duplicate) {
      res.status(202).json({ id: duplicate.id, status: "pending", published: false });
      return;
    }

    const [created] = await db
      .insert(manufacturers)
      .values({
        // clerkId is null for public applications — claimed later
        applicationRequestId: clientRequestId,
        businessName: businessName.trim(),
        country:      country.trim(),
        city:         city?.trim() ?? null,
        specialty:    specialty.trim(),
        description:  description?.trim() ?? null,
        yearsInBusiness: Number(yearsInBusiness) || 0,
        // Anonymous applicants cannot publish or bind arbitrary media URLs.
        // Photos are uploaded through the authenticated endpoint after claim.
        photos:       [],
        website:      website?.trim() ?? null,
        contactEmail: contactEmail?.trim() ?? null,
        moq:          Number(moq) || 100,
        priceRange:   priceRange?.trim() ?? "",
        bulkTurnaround:  bulkTurnaround?.trim() ?? "",
        sampleTurnaround: sampleTurnaround?.trim() ?? "",
        status:            "pending",
        isPublicDirectory: false,
      }).onConflictDoNothing()
      .returning();
    const mfr = created ?? (await db.select().from(manufacturers)
      .where(eq(manufacturers.applicationRequestId, clientRequestId))
      .limit(1))[0];
    if (!mfr) {
      res.status(409).json({ error: "Application request conflicted; retry" }); return;
    }

    res.status(202).json({ id: mfr.id, status: "pending", published: false });
  } catch (err) {
    req.log.error({ err }, "Failed to submit manufacturer application");
    res.status(500).json({ error: "Application failed" });
  }
});

// ── GET /api/manufacturers/public/:id/products ────────────────────────────────
// Browsable catalog for an active, publicly-listed manufacturer, with
// quantity price tiers (Alibaba/Faire style).

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function serializeTier(row: typeof manufacturerProductPriceTiers.$inferSelect) {
  return { id: row.id, minQuantity: row.minQuantity, maxQuantity: row.maxQuantity, unitPriceCents: row.unitPriceCents };
}

async function assertActivePublicManufacturer(manufacturerId: string) {
  if (!UUID_RE.test(manufacturerId)) return null;
  const [mfr] = await db.select({ id: manufacturers.id }).from(manufacturers).where(and(
    eq(manufacturers.id, manufacturerId),
    eq(manufacturers.isPublicDirectory, true),
    eq(manufacturers.status, "active"),
    eq(manufacturers.verificationStatus, "verified"),
  )).limit(1);
  return mfr ?? null;
}

router.get("/:id/products", async (req, res) => {
  const mfr = await assertActivePublicManufacturer(req.params.id);
  if (!mfr) { res.status(404).json({ error: "Not found" }); return; }
  setPublicCacheHeaders(res);
  const products = await db.select().from(manufacturerProducts).where(and(
    eq(manufacturerProducts.manufacturerId, mfr.id),
    eq(manufacturerProducts.status, "active"),
  )).orderBy(desc(manufacturerProducts.createdAt));
  const productIds = products.map((p) => p.id);
  const tiers = productIds.length === 0 ? [] : await db.select().from(manufacturerProductPriceTiers)
    .where(inArray(manufacturerProductPriceTiers.productId, productIds))
    .orderBy(manufacturerProductPriceTiers.sortOrder);
  const tiersByProduct = new Map<string, ReturnType<typeof serializeTier>[]>();
  for (const tier of tiers) {
    const list = tiersByProduct.get(tier.productId) ?? [];
    list.push(serializeTier(tier));
    tiersByProduct.set(tier.productId, list);
  }
  res.json(products.map((p) => ({
    ...p,
    priceTiers: tiersByProduct.get(p.id) ?? [],
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  })));
});

router.get("/:id/products/:productId", async (req, res) => {
  const mfr = await assertActivePublicManufacturer(req.params.id);
  if (!mfr) { res.status(404).json({ error: "Not found" }); return; }
  if (!UUID_RE.test(req.params.productId)) { res.status(400).json({ error: "Invalid product id" }); return; }
  setPublicCacheHeaders(res);
  const [product] = await db.select().from(manufacturerProducts).where(and(
    eq(manufacturerProducts.id, req.params.productId),
    eq(manufacturerProducts.manufacturerId, mfr.id),
    eq(manufacturerProducts.status, "active"),
  )).limit(1);
  if (!product) { res.status(404).json({ error: "Not found" }); return; }
  const tiers = await db.select().from(manufacturerProductPriceTiers)
    .where(eq(manufacturerProductPriceTiers.productId, product.id))
    .orderBy(manufacturerProductPriceTiers.sortOrder);
  res.json({
    ...product,
    priceTiers: tiers.map(serializeTier),
    createdAt: product.createdAt.toISOString(),
    updatedAt: product.updatedAt.toISOString(),
  });
});

// ── GET /api/manufacturers/public/:id ─────────────────────────────────────────

router.get("/:id", async (req, res) => {
  try {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.params.id)) {
      res.status(400).json({ error: "A canonical manufacturer UUID is required" }); return;
    }
    setPublicCacheHeaders(res);
    const [mfr] = await db
      .select(publicManufacturerFields)
      .from(manufacturers)
      .where(
        and(
          eq(manufacturers.id, req.params.id),
          eq(manufacturers.isPublicDirectory, true),
          eq(manufacturers.status, "active"),
          eq(manufacturers.verificationStatus, "verified"),
        ),
      )
      .limit(1);

    if (!mfr) {
      res.status(404).json({ error: "Not found" }); return;
    }

    const [summaries, reviews] = await Promise.all([
      getReviewSummaries([mfr.id]),
      listManufacturerReviews(mfr.id),
    ]);
    const serialized = await serializePublicManufacturer(mfr, summaries.get(mfr.id), reviews);
    if (!serialized) {
      res.status(404).json({ error: "Not found" }); return;
    }
    res.json(serialized);
  } catch (err) {
    req.log.error({ err, manufacturerId: req.params.id }, "Failed to fetch public manufacturer");
    res.status(500).json({ error: "Failed to fetch manufacturer" });
  }
});

export default router;

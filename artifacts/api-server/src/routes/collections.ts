/**
 * Buyer saved collections (boards).
 * GET    /api/buyer/collections            — list, with item count + auto cover
 * POST   /api/buyer/collections             — create
 * PATCH  /api/buyer/collections/:id         — rename / set cover / toggle public
 * DELETE /api/buyer/collections/:id         — delete (items fall back to "All", not deleted)
 * POST   /api/buyer/collections/reorder     — persist drag-to-reorder
 */
import { Router } from "express";
import { db, savedCollections, savedItems } from "@workspace/db";
import { eq, and, asc, desc, inArray, sql } from "drizzle-orm";
import { finishListPage, parseListPage } from "../lib/pagination";
import { requireAuth } from "../middlewares/requireAuth";
import { z } from "@workspace/api-zod";
import { bodyObject, idParams, validateInput } from "../lib/commerceValidation";
import { fetchProductBadgeInfo } from "../lib/savedProductBadges";
import { adaptSavedRows, withoutDeletedProducts } from "../lib/savedItemAdapter";
import { fetchSavedPostThumbnails } from "../lib/savedPostThumbnails";

const router = Router();
router.use(requireAuth);

const collectionIdParams = idParams("id");
// Collection ids are uuids; anything else can't name one of mine, and would
// otherwise reach the uuid cast and answer 500.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isCollectionId = (id: unknown): id is string => typeof id === "string" && UUID_RE.test(id);
const createCollectionBody = bodyObject({ name: z.string().max(200).optional(), isPublic: z.boolean().optional() });
const updateCollectionBody = bodyObject({
  name: z.string().max(200).nullish(),
  coverImageUrl: z.string().max(4_096).nullish(),
  isPublic: z.boolean().nullish(),
});
const reorderCollectionsBody = bodyObject({ orderedIds: z.array(z.string().max(160)).max(500) });

async function withCovers(userId: string, rows: (typeof savedCollections.$inferSelect)[]) {
  if (rows.length === 0) return [];
  const collectionIds = rows.map((r) => r.id);
  const items = await withoutDeletedProducts(await db.select({
    id: savedItems.id,
    collectionId: savedItems.collectionId,
    itemType: savedItems.itemType,
    targetId: savedItems.targetId,
    accentColor: savedItems.accentColor,
    createdAt: savedItems.createdAt,
  })
    .from(savedItems)
    .where(and(eq(savedItems.userId, userId), inArray(savedItems.collectionId, collectionIds)))
    .orderBy(desc(savedItems.createdAt)));

  const productIds = items.filter((i) => i.itemType === "product").map((i) => i.targetId);
  const postIds = items.filter((i) => i.itemType === "post").map((i) => i.targetId);
  const [badgeInfo, postImages] = await Promise.all([
    fetchProductBadgeInfo(productIds),
    fetchSavedPostThumbnails(postIds),
  ]);

  const countByCollection = new Map<string, number>();
  const autoCoverByCollection = new Map<string, string | null>();
  for (const item of items) {
    if (!item.collectionId) continue;
    countByCollection.set(item.collectionId, (countByCollection.get(item.collectionId) ?? 0) + 1);
    if (!autoCoverByCollection.has(item.collectionId)) {
      const image = (item.itemType === "post" ? postImages.get(item.targetId) : badgeInfo.get(item.targetId)?.image)
        ?? item.accentColor ?? null;
      autoCoverByCollection.set(item.collectionId, image);
    }
  }

  return rows.map((r) => ({
    id:            r.id,
    name:          r.name,
    coverImageUrl: r.coverImageUrl ?? autoCoverByCollection.get(r.id) ?? null,
    isPublic:      r.isPublic,
    sortOrder:     r.sortOrder,
    itemCount:     countByCollection.get(r.id) ?? 0,
    createdAt:     r.createdAt.toISOString(),
    updatedAt:     r.updatedAt.toISOString(),
  }));
}

router.get("/", async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  // Opt-in ?limit=&offset=; no params = same bare array, capped generously.
  const page = parseListPage(req.query, { defaultLimit: 200, maxLimit: 200 });
  const fetched = await db.select().from(savedCollections)
    .where(eq(savedCollections.userId, userId))
    .orderBy(asc(savedCollections.sortOrder), asc(savedCollections.createdAt), asc(savedCollections.id))
    .limit(page.limit + 1)
    .offset(page.offset);
  return res.json(await withCovers(userId, finishListPage(res, page, fetched)));
});

router.get("/:id/items", async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  if (!isCollectionId(req.params.id)) return res.status(404).json({ error: "Collection not found" });
  const [collection] = await db.select().from(savedCollections)
    .where(and(eq(savedCollections.id, req.params.id), eq(savedCollections.userId, userId)))
    .limit(1);
  if (!collection) return res.status(404).json({ error: "Collection not found" });

  const rows = await db.select().from(savedItems)
    .where(and(eq(savedItems.userId, userId), eq(savedItems.collectionId, collection.id)))
    .orderBy(desc(savedItems.createdAt));
  return res.json({ collection: (await withCovers(userId, [collection]))[0], items: await adaptSavedRows(rows) });
});

router.post("/", validateInput({ body: createCollectionBody }), async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  const { name, isPublic = false } = req.body as { name?: string; isPublic?: boolean };
  if (!name || !name.trim()) return res.status(400).json({ error: "name required" });

  const [{ maxOrder } = { maxOrder: -1 }] = await db
    .select({ maxOrder: sql<number>`coalesce(max(${savedCollections.sortOrder}), -1)::int` })
    .from(savedCollections)
    .where(eq(savedCollections.userId, userId));

  const [row] = await db.insert(savedCollections)
    .values({ userId, name: name.trim(), sortOrder: maxOrder + 1, isPublic })
    .returning();
  return res.status(201).json((await withCovers(userId, [row]))[0]);
});

router.patch("/:id", validateInput({ params: collectionIdParams, body: updateCollectionBody }), async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  const { name, coverImageUrl, isPublic } = req.body as {
    name?: string;
    coverImageUrl?: string | null;
    isPublic?: boolean;
  };
  if (!isCollectionId(req.params.id)) return res.status(404).json({ error: "Collection not found" });

  const updates: Partial<typeof savedCollections.$inferInsert> = { updatedAt: new Date() };
  if (typeof name === "string" && name.trim()) updates.name = name.trim();
  if (coverImageUrl !== undefined) updates.coverImageUrl = coverImageUrl;
  if (typeof isPublic === "boolean") updates.isPublic = isPublic;

  const [row] = await db.update(savedCollections)
    .set(updates)
    .where(and(eq(savedCollections.id, req.params.id), eq(savedCollections.userId, userId)))
    .returning();
  if (!row) return res.status(404).json({ error: "Collection not found" });
  return res.json((await withCovers(userId, [row]))[0]);
});

router.delete("/:id", validateInput({ params: collectionIdParams }), async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  // Nothing of mine has a non-uuid id: deleting it is a no-op.
  if (!isCollectionId(req.params.id)) return res.json({ ok: true });
  // Items belonging to this collection fall back to unfiled ("All") — never deleted.
  await db.update(savedItems)
    .set({ collectionId: null })
    .where(and(eq(savedItems.userId, userId), eq(savedItems.collectionId, req.params.id)));
  await db.delete(savedCollections)
    .where(and(eq(savedCollections.id, req.params.id), eq(savedCollections.userId, userId)));
  return res.json({ ok: true });
});

router.post("/reorder", validateInput({ body: reorderCollectionsBody }), async (req, res) => {
  const userId = (req as any).clerkUserId as string;
  const { orderedIds } = req.body as { orderedIds?: string[] };
  if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
    return res.status(400).json({ error: "orderedIds required" });
  }

  // An id that isn't a uuid names none of my collections; skip it (keeping
  // every other id's position) instead of failing the whole save with a 500.
  await Promise.all(orderedIds.map((id, index) => !isCollectionId(id) ? undefined :
    db.update(savedCollections)
      .set({ sortOrder: index, updatedAt: new Date() })
      .where(and(eq(savedCollections.id, id), eq(savedCollections.userId, userId))),
  ));
  return res.json({ ok: true });
});

export default router;

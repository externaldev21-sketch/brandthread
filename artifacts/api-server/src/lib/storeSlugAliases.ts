import { db, storefronts } from "@workspace/db";
import { eq, sql } from "drizzle-orm";

export async function findStoreSlugOwner(slug: string): Promise<{ id: string } | undefined> {
  const result = await db.execute(sql`
    SELECT id FROM storefronts WHERE lower(slug) = ${slug}
    UNION
    SELECT storefront_id AS id FROM storefront_slug_aliases
    WHERE slug = ${slug} AND expires_at > now()
    LIMIT 1
  `);
  return result.rows[0] as { id: string } | undefined;
}

export async function resolveStoreSlug(slug: string): Promise<string> {
  const result = await db.execute(sql`
    SELECT s.slug FROM storefront_slug_aliases a
    JOIN storefronts s ON s.id = a.storefront_id
    WHERE a.slug = ${slug} AND a.expires_at > now()
    LIMIT 1
  `);
  return (result.rows[0] as { slug: string } | undefined)?.slug ?? slug;
}

/** All address writers share this transaction, including legacy slug endpoints. */
export async function changeStoreSlug(storefrontId: string, slug: string, claimed = false) {
  return db.transaction(async (tx) => {
    // Address changes are rare; serialize the current-name and alias namespaces
    // together so simultaneous rename/claim requests cannot steal an old link.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('store_slug_changes'))`);
    const [current] = await tx.select().from(storefronts).where(eq(storefronts.id, storefrontId)).for("update");
    if (!current) throw Object.assign(new Error("Store not found"), { status: 404 });
    const taken = await tx.execute(sql`
      SELECT id FROM storefronts WHERE lower(slug) = ${slug} AND id <> ${storefrontId}::uuid
      UNION
      SELECT storefront_id AS id FROM storefront_slug_aliases
      WHERE slug = ${slug} AND expires_at > now() AND storefront_id <> ${storefrontId}::uuid
      LIMIT 1
    `);
    if (taken.rows.length) throw Object.assign(new Error("That store address is already taken."), { code: "23505" });
    if (current.slug !== slug) {
      await tx.execute(sql`
        INSERT INTO storefront_slug_aliases (slug, storefront_id, expires_at)
        VALUES (${current.slug.toLowerCase()}, ${storefrontId}::uuid, now() + interval '30 days')
        ON CONFLICT (slug) DO UPDATE SET storefront_id = EXCLUDED.storefront_id, expires_at = EXCLUDED.expires_at
      `);
      await tx.execute(sql`DELETE FROM storefront_slug_aliases WHERE slug = ${slug} AND storefront_id = ${storefrontId}::uuid`);
    }
    const [updated] = await tx.update(storefronts).set({
      slug, updatedAt: new Date(), ...(claimed ? { subdomainClaimedAt: new Date() } : {}),
    }).where(eq(storefronts.id, storefrontId)).returning();
    return updated;
  });
}

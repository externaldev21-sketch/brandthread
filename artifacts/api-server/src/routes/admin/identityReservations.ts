/** Mounted behind the existing requireAuth + requireAdmin gates. */
import { Router } from "express";
import { and, asc, eq, inArray } from "drizzle-orm";
import { db, publicIdentityApprovals, storefronts, users } from "@workspace/db";
import { actorOf, recordAdminAction } from "../../lib/admin/audit";
import { brandRequiringApproval, isReservedPublicIdentity } from "../../lib/reservedPublicIdentity";
import { normalizeApprovalIdentity } from "../../lib/publicIdentityApproval";
import { validateHandle, isPlatformImpersonationHandle } from "../../lib/storeIdentity";
import { validateSubdomain } from "../../lib/storeSubdomain";

const router = Router();

// Read-only, paged audit. Existing identities are never renamed or stripped.
router.get("/audit", async (req, res) => {
  const offset = Math.max(0, Math.min(1_000_000, Number.parseInt(String(req.query.offset ?? "0"), 10) || 0));
  const limit = 200;
  const [accounts, stores] = await Promise.all([
    db.select({ ownerId: users.clerkId, identity: users.username }).from(users).orderBy(asc(users.clerkId)).limit(limit + 1).offset(offset),
    db.select({ ownerId: storefronts.ownerId, identity: storefronts.slug }).from(storefronts).orderBy(asc(storefronts.id)).limit(limit + 1).offset(offset),
  ]);
  const owners = [...new Set([...accounts, ...stores].map((r) => r.ownerId))];
  const approvals = owners.length ? await db.select().from(publicIdentityApprovals).where(inArray(publicIdentityApprovals.ownerId, owners)) : [];
  const grants = new Set(approvals.map((a) => JSON.stringify([a.ownerId, a.surface, a.identity])));
  const matches = (rows: { ownerId: string; identity: string | null }[], surface: string) => rows.slice(0, limit).flatMap((row) => {
    if (!row.identity) return [];
    const brand = brandRequiringApproval(row.identity);
    if (!brand && !isReservedPublicIdentity(row.identity)) return [];
    return [{ ...row, surface, reason: isReservedPublicIdentity(row.identity) ? "reserved" : "brand_approval",
      brand, approved: grants.has(JSON.stringify([row.ownerId, surface, normalizeApprovalIdentity(row.identity)])) }];
  });
  res.json({ matches: [...matches(accounts, "username"), ...matches(stores, "subdomain")],
    nextOffset: accounts.length > limit || stores.length > limit ? offset + limit : null });
});

for (const method of ["post", "delete"] as const) {
  router[method]("/approvals", async (req, res) => {
    const { ownerId, surface, identity: raw } = req.body ?? {};
    if (typeof ownerId !== "string" || ownerId.length > 255 || !["username", "subdomain", "displayName", "brandName"].includes(surface)
      || typeof raw !== "string" || raw.length > 80) {
      return res.status(400).json({ error: "ownerId, surface (username/subdomain/displayName/brandName), and identity are required." });
    }
    const identity = normalizeApprovalIdentity(raw);
    const check = surface === "username" ? !validateHandle(identity, { brandApproved: true }).problem
      : surface === "subdomain" ? validateSubdomain(identity, { brandApproved: true }).ok
      : !isReservedPublicIdentity(identity.replace(/\s+/g, "")) && !isPlatformImpersonationHandle(identity);
    if (!check || !brandRequiringApproval(identity)) {
      return res.status(400).json({ error: "Approve only a listed brand identity. Platform and impersonation names cannot be approved." });
    }
    const [owner] = await db.select({ id: users.clerkId, deletedAt: users.deletedAt }).from(users).where(eq(users.clerkId, ownerId)).limit(1);
    if (!owner || owner.deletedAt) return res.status(404).json({ error: "Account not found." });
    await db.transaction(async (tx) => {
      if (method === "post") {
        await tx.insert(publicIdentityApprovals).values({ ownerId, surface, identity, approvedBy: actorOf(req).clerkId }).onConflictDoNothing();
      } else {
        await tx.delete(publicIdentityApprovals).where(and(eq(publicIdentityApprovals.ownerId, ownerId),
          eq(publicIdentityApprovals.surface, surface), eq(publicIdentityApprovals.identity, identity)));
      }
      await recordAdminAction(actorOf(req), {
        action: method === "post" ? "identity.brand.approve" : "identity.brand.revoke",
        targetType: "user", targetId: ownerId,
        summary: `${method === "post" ? "Approved" : "Revoked"} ${surface} ${identity}`,
        metadata: { surface, identity },
      }, tx);
    });
    return res.json({ ok: true, ownerId, surface, identity, approved: method === "post" });
  });
}
export default router;

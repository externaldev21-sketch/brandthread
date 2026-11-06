import { and, eq } from "drizzle-orm";
import { db, publicIdentityApprovals } from "@workspace/db";
import { brandRequiringApproval } from "./reservedPublicIdentity";
import { validateHandle } from "./storeIdentity";
import { validateSubdomain } from "./storeSubdomain";

export type IdentitySurface = "username" | "subdomain" | "displayName" | "brandName";
export function normalizeApprovalIdentity(raw: string): string {
  return raw.trim().replace(/^@+/, "").toLowerCase();
}

export async function hasIdentityApproval(ownerId: string, surface: IdentitySurface, raw: string): Promise<boolean> {
  if (!brandRequiringApproval(raw)) return false;
  const [grant] = await db.select({ identity: publicIdentityApprovals.identity }).from(publicIdentityApprovals).where(and(
    eq(publicIdentityApprovals.ownerId, ownerId), eq(publicIdentityApprovals.surface, surface),
    eq(publicIdentityApprovals.identity, normalizeApprovalIdentity(raw)),
  )).limit(1);
  return !!grant;
}

/** Never read an approval bit from the request body; only the admin-owned table. */
export async function validateApprovedHandle(ownerId: string, raw: unknown) {
  const initial = validateHandle(raw);
  if (initial.problem?.code !== "APPROVAL_REQUIRED") return initial;
  return validateHandle(raw, { brandApproved: await hasIdentityApproval(ownerId, "username", initial.handle) });
}

export async function validateApprovedSubdomain(ownerId: string, raw: unknown) {
  const initial = validateSubdomain(raw);
  if (initial.ok || initial.error !== "approval_required") return initial;
  return validateSubdomain(raw, { brandApproved: await hasIdentityApproval(ownerId, "subdomain", String(raw)) });
}

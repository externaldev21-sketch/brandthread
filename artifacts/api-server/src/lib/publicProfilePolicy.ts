import { db, users } from "@workspace/db";
import { eq } from "drizzle-orm";
import { evaluateContent } from "./contentModerator";
import { isPlatformImpersonationHandle } from "./storeIdentity";
import { brandRequiringApproval, isReservedPublicIdentity } from "./reservedPublicIdentity";
import { hasIdentityApproval } from "./publicIdentityApproval";

/** Screen only submitted public fields; never truncate or rename legacy data. */
export async function publicProfileProblem(ownerId: string, input: Record<string, unknown>) {
  if (["displayName", "brandName", "bio"].every(field => input[field] == null)) return null;
  const [current] = await db.select({ displayName: users.displayName, brandName: users.brandName, bio: users.bio })
    .from(users).where(eq(users.clerkId, ownerId)).limit(1);
  for (const field of ["displayName", "brandName", "bio"] as const) {
    if (input[field] === undefined || input[field] === null) continue;
    if (typeof input[field] !== "string") return { code: "INVALID_PROFILE_TEXT", error: `${field} must be text.` };
    const value = (input[field] as string).trim();
    if (field === "bio" && (input[field] as string).length > 500 && input[field] !== current?.bio) {
      return { code: "BIO_TOO_LONG", error: "Keep your bio to 500 characters or fewer." };
    }
    const decision = evaluateContent(value, "public");
    if (decision.action !== "allow") return { code: "PROFILE_CONTENT_NOT_ALLOWED", error: decision.reason };
    if (field === "bio" || value === (current?.[field] ?? "").trim()) continue;
    if (isPlatformImpersonationHandle(value) || isReservedPublicIdentity(value.replace(/\s+/g, ""))) {
      return { code: "PROFILE_NAME_RESERVED", error: "That public name is reserved." };
    }
    if (brandRequiringApproval(value) && !(await hasIdentityApproval(ownerId, field, value))) {
      return { code: "PROFILE_NAME_APPROVAL_REQUIRED", error: "This brand name requires Brandthread admin approval. Contact support." };
    }
  }
  return null;
}

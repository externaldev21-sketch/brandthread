import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { accountProfiles, db, users } from "@workspace/db";
import { publishingRestriction } from "../safety";

const login = `publishing-login-${randomUUID()}`;
const profile = `publishing-profile-${randomUUID()}`;
beforeAll(async () => {
  await db.insert(users).values([
    { clerkId: login, email: `${login}@test.local`, name: "Remaining buyer", role: "buyer" },
    { clerkId: profile, email: `${profile}@test.local`, name: "Hidden seller", role: "seller" },
  ]);
  await db.insert(accountProfiles).values([
    { loginClerkId: login, profileClerkId: login, role: "buyer" },
    { loginClerkId: login, profileClerkId: profile, role: "seller" },
  ]);
});
beforeEach(async () => {
  await db.update(users).set({ deletedAt: null, suspendedAt: null, deletionRequestedAt: null })
    .where(inArray(users.clerkId, [login, profile]));
});
afterAll(async () => {
  await db.delete(accountProfiles).where(eq(accountProfiles.loginClerkId, login));
  await db.delete(users).where(inArray(users.clerkId, [login, profile]));
});

describe("publishing restriction for a retained pending-deletion session", () => {
  it.each([login, profile])("blocks a pending buyer or seller profile and explains restoration: %s", async id => {
    await db.update(users).set({ deletionRequestedAt: new Date() }).where(eq(users.clerkId, id));
    expect(await publishingRestriction(id)).toEqual({
      status: 403, body: {
        code: "ACCOUNT_PENDING_DELETION",
        error: expect.stringMatching(/scheduled for deletion.*Restore this profile.*before posting, commenting or messaging/i),
      },
    });
    expect(await publishingRestriction(id === login ? profile : login)).toBeNull();
  });
  it("permits publishing again after restoration clears the request", async () => {
    await db.update(users).set({ deletionRequestedAt: new Date() }).where(eq(users.clerkId, profile));
    expect((await publishingRestriction(profile))?.status).toBe(403);
    await db.update(users).set({ deletionRequestedAt: null }).where(eq(users.clerkId, profile));
    expect(await publishingRestriction(profile)).toBeNull();
  });
  it("keeps fully deleted accounts terminal even if the pending flag remains", async () => {
    await db.update(users).set({ deletedAt: new Date(), deletionRequestedAt: new Date() }).where(eq(users.clerkId, profile));
    expect(await publishingRestriction(profile)).toMatchObject({ status: 410, body: { code: "ACCOUNT_DELETED" } });
  });
  it("preserves suspension precedence so restoration does not imply a suspension is lifted", async () => {
    await db.update(users).set({ suspendedAt: new Date(), deletionRequestedAt: new Date() }).where(eq(users.clerkId, profile));
    expect(await publishingRestriction(profile)).toMatchObject({ status: 403, body: { code: "ACCOUNT_SUSPENDED" } });
  });
  it("keeps active profiles unrestricted", async () => {
    expect(await publishingRestriction(login)).toBeNull();
    expect(await publishingRestriction(profile)).toBeNull();
  });
});

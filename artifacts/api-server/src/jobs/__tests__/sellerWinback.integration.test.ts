import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import { inArray } from "drizzle-orm";
import { db, sellerWinbackMessages, users } from "@workspace/db";
import { turnOffSellerTipsEmail } from "../../lib/sellerLifecycle/unsubscribe";
import { marketingSubscriptionFromToken } from "../../lib/marketingEmail";

const sendEmail = vi.fn().mockResolvedValue(true);
const push = vi.fn().mockResolvedValue(true);
vi.mock("../../lib/brandthreadEmail", async (orig) => ({ ...(await orig<typeof import("../../lib/brandthreadEmail")>()), sendBrandthreadEmail: (...a: unknown[]) => sendEmail(...a) }));
vi.mock("../../lib/push", async (orig) => ({ ...(await orig<typeof import("../../lib/push")>()), sendPushToUser: (...a: unknown[]) => push(...a) }));

const { runSellerWinback } = await import("../sellerWinback");

const suffix = crypto.randomBytes(5).toString("hex");
const now = new Date("2026-10-10T12:00:00Z");
const DAY = 86_400_000;
const ids = [`wb-due-${suffix}`, `wb-early-${suffix}`, `wb-active-${suffix}`, `wb-unsub-${suffix}`, `wb-no-link-${suffix}`];

beforeEach(() => {
  vi.stubEnv("EMAIL_TOKEN_SECRET", "winback-test-only-signing-key");
  vi.stubEnv("BRANDTHREAD_MAILING_ADDRESS", "123 Test Street, New York, NY 10001");
});
afterEach(() => vi.unstubAllEnvs());

afterAll(async () => {
  await db.delete(sellerWinbackMessages).where(inArray(sellerWinbackMessages.sellerId, ids));
  await db.delete(users).where(inArray(users.clerkId, ids));
});

describe("seller win-back job", () => {
  it("reaches a seller a week after their plan ended, once", async () => {
    await db.insert(users).values([
      { clerkId: ids[0], email: `${ids[0]}@test.local`, name: "Due", accountType: "seller", brandName: "Halo", subscriptionStatus: "canceled", subscriptionPeriodEnd: new Date(now.getTime() - 8 * DAY) },
      { clerkId: ids[1], email: `${ids[1]}@test.local`, name: "Early", accountType: "seller", subscriptionStatus: "canceled", subscriptionPeriodEnd: new Date(now.getTime() - 3 * DAY) },
      { clerkId: ids[2], email: `${ids[2]}@test.local`, name: "Active", accountType: "seller", subscriptionStatus: "active", subscriptionPeriodEnd: new Date(now.getTime() - 8 * DAY) },
    ] as any);
    await runSellerWinback(now);
    const to = sendEmail.mock.calls.map(([a]) => (a as any).to);
    expect(to).toContain(`${ids[0]}@test.local`);
    expect(to).not.toContain(`${ids[1]}@test.local`);
    expect(to).not.toContain(`${ids[2]}@test.local`);
    expect(push).toHaveBeenCalledWith(ids[0], expect.objectContaining({ kind: "promotional", data: expect.objectContaining({ route: "/subscription" }) }), "subscription");
    const html = sendEmail.mock.calls.find(([a]) => a.to === `${ids[0]}@test.local`)![0].html as string;
    const unsubscribeLinks = [...html.matchAll(/href="([^"]+\/api\/public\/emails\/unsubscribe\/[^"]+)"/g)];
    expect(unsubscribeLinks).toHaveLength(1);
    expect(html).toContain("Unsubscribe from these emails");
    expect(html).not.toContain("Stop these emails");
    const unsubscribe = unsubscribeLinks[0][1];
    expect(marketingSubscriptionFromToken(decodeURIComponent(new URL(unsubscribe).pathname.split("/").pop()!))).toEqual({ userId: ids[0], type: "seller_winback" });

    sendEmail.mockClear();
    await runSellerWinback(new Date(now.getTime() + DAY));
    expect(sendEmail.mock.calls.map(([a]) => (a as any).to)).not.toContain(`${ids[0]}@test.local`);
  });
  it("honours the same signed unsubscribe preference as activation tips", async () => {
    await db.insert(users).values({
      clerkId: ids[3], email: `${ids[3]}@test.local`, name: "Unsubscribed", accountType: "seller",
      subscriptionStatus: "canceled", subscriptionPeriodEnd: new Date(now.getTime() - 8 * DAY),
    });
    await turnOffSellerTipsEmail(ids[3]);
    sendEmail.mockClear();
    await runSellerWinback(now);
    expect(sendEmail.mock.calls.some(([a]) => a.to === `${ids[3]}@test.local`)).toBe(false);
  });
  it("never sends a commercial email without a signed unsubscribe link", async () => {
    await db.insert(users).values({
      clerkId: ids[4], email: `${ids[4]}@test.local`, name: "No link", accountType: "seller",
      subscriptionStatus: "expired", subscriptionPeriodEnd: new Date(now.getTime() - 8 * DAY),
    });
    vi.stubEnv("EMAIL_TOKEN_SECRET", "");
    vi.stubEnv("SESSION_SECRET", "");
    sendEmail.mockClear();
    try {
      await runSellerWinback(now);
      expect(sendEmail.mock.calls.some(([a]) => a.to === `${ids[4]}@test.local`)).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });
});

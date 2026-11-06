import { beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ visitor: 1, store: 201, publish: vi.fn(async () => undefined) }));
vi.mock("../../middlewares/rateLimit", () => ({
  consumeRateLimitBucket: vi.fn(async (key: string) => ({ count: key.endsWith(":all") ? state.store : state.visitor, resetAt: new Date(Date.now() + 60_000) })),
}));
vi.mock("@workspace/db", () => ({
  storefronts: { id: "id", ownerId: "ownerId" },
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ ownerId: "seller" }] }) }) }) },
}));
vi.mock("../../routes/notifications-feed", () => ({ publishNotification: state.publish }));
vi.mock("../storeSettingsSecurity", () => ({ verifyStorePassword: vi.fn() }));
import { allowStoreUnlock } from "../storePasswordGate";
const storefront = { id: "store", title: "Test Store", settings: {}, passwordHash: null };
const response = () => {
  const res: any = { setHeader: vi.fn(), status: vi.fn(() => res), json: vi.fn() };
  return res;
};
beforeEach(() => { state.visitor = 1; state.store = 201; state.publish.mockClear(); });
describe("store unlock visitor isolation", () => {
  it("does not let a store-wide counter lock out a fresh visitor", async () => {
    state.store = 50_000;
    expect(await allowStoreUnlock({ ip: "127.0.0.1" } as any, response(), storefront, true)).toBe(true);
  });
  it("retains the per-IP limit", async () => {
    state.visitor = 11;
    const res = response();
    expect(await allowStoreUnlock({ ip: "127.0.0.1" } as any, res, storefront, true)).toBe(false);
    expect(res.status).toHaveBeenCalledWith(429);
  });
  it("alerts the seller once at the high threshold without blocking visitors", async () => {
    state.store = 10_001;
    expect(await allowStoreUnlock({ ip: "127.0.0.1" } as any, response(), storefront, true)).toBe(true);
    await vi.waitFor(() => expect(state.publish).toHaveBeenCalledWith(expect.objectContaining({ userId: "seller", type: "store_unlock_activity" })));
    state.store++;
    await allowStoreUnlock({ ip: "127.0.0.2" } as any, response(), storefront, true);
    expect(state.publish).toHaveBeenCalledTimes(1);
  });
});

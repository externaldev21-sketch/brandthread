import { beforeEach, expect, it, vi } from "vitest";
import { verifyStorePassword } from "../storeSettingsSecurity";
const counter = vi.hoisted(() => vi.fn());
vi.mock("../../middlewares/rateLimit", () => ({ consumeRateLimitBucket: counter }));
vi.mock("../storeSettingsSecurity", () => ({ verifyStorePassword: vi.fn(async () => false) }));
const { allowStoreUnlock, handleStoreUnlock } = await import("../storePasswordGate");
const sf = { id: "store-one", storePasswordHash: "hash", storeSettings: { passwordProtected: true } };
const req = { ip: "192.0.2.1", body: { password: "wrong" }, socket: {}, originalUrl: "/store/example" } as any;
function response() {
  const res: any = { setHeader: vi.fn(), status: vi.fn(), json: vi.fn(), send: vi.fn(), type: vi.fn(), set: vi.fn(), redirect: vi.fn() };
  for (const method of ["status", "json", "send", "type", "set"]) res[method].mockReturnValue(res);
  return res;
}
beforeEach(() => {
  counter.mockReset(); counter.mockResolvedValue({ count: 1, resetAt: new Date(Date.now() + 900_000) });
});
it("uses separate persistent per-visitor/store and store-wide buckets without storing raw IPs", async () => {
  expect(await allowStoreUnlock(req, response(), sf)).toBe(true);
  expect(counter.mock.calls[0][0]).toContain("store-unlock:store-one:ip:");
  expect(counter.mock.calls[0][0]).not.toContain(req.ip);
  expect(counter.mock.calls[1][0]).toBe("store-unlock:store-one:all");
});
it("blocks an exhausted visitor bucket on JSON unlock", async () => {
  counter.mockImplementation(async (key: string) => ({
    count: key.endsWith(":all") ? 1 : 11,
    resetAt: new Date(Date.now() + 900_000),
  }));
  const res = response();
  expect(await allowStoreUnlock(req, res, sf, true)).toBe(false);
  expect(res.status).toHaveBeenCalledWith(429);
  expect(res.setHeader).toHaveBeenCalledWith("Retry-After", expect.any(Number));
});
it("does not lock out a different visitor after 200 store-wide attempts", async () => {
  counter.mockImplementation(async (key: string) => ({
    count: key.endsWith(":all") ? 201 : 1, resetAt: new Date(Date.now() + 900_000),
  }));
  expect(await allowStoreUnlock(req, response(), sf, true)).toBe(true);
});
it("lets a fresh visitor unlock with the correct password after the store-wide bucket is exhausted", async () => {
  counter.mockImplementation(async (key: string) => ({
    count: key.endsWith(":all") ? 201 : 1, resetAt: new Date(Date.now() + 900_000),
  }));
  vi.mocked(verifyStorePassword).mockResolvedValueOnce(true);
  const res = response();
  await handleStoreUnlock({ ...req, body: { password: "correct" } }, res, sf);
  expect(res.redirect).toHaveBeenCalledWith(303, req.originalUrl);
  expect(res.setHeader).toHaveBeenCalledWith("Set-Cookie", expect.any(String));
});
it("throttles HTML wrong-password attempts through the same gate", async () => {
  counter.mockResolvedValue({ count: 300, resetAt: new Date(Date.now() + 900_000) });
  const res = response(); await handleStoreUnlock(req, res, sf);
  expect(res.status).toHaveBeenCalledWith(429);
});
it("fails closed without password verification when counters are unavailable", async () => {
  counter.mockRejectedValue(new Error("offline"));
  const res = response();
  expect(await allowStoreUnlock(req, res, sf, true)).toBe(false);
  expect(res.status).toHaveBeenCalledWith(503);
});

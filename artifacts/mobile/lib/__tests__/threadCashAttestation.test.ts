import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({
  os: "ios", environment: "bare", store: new Map<string, string>(),
  sdk: {
    isSupported: true,
    generateKeyAsync: vi.fn(async () => "apple-install-key"),
    attestKeyAsync: vi.fn(async () => "apple-attestation"),
    generateAssertionAsync: vi.fn(async () => "apple-assertion"),
    prepareIntegrityTokenProviderAsync: vi.fn(async () => {}),
    requestIntegrityCheckAsync: vi.fn(async () => "google-token"),
  },
}));
vi.mock("react-native", () => ({ Platform: { get OS() { return h.os; } } }));
vi.mock("expo-constants", () => ({
  default: { get executionEnvironment() { return h.environment; } },
  ExecutionEnvironment: { StoreClient: "storeClient" },
}));
vi.mock("expo-secure-store", () => ({
  getItemAsync: async (key: string) => h.store.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => { h.store.set(key, value); },
}));
vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA256" },
  digestStringAsync: async (_algorithm: string, value: string) => `hash-${value}`,
}));
vi.mock("@expo/app-integrity", () => h.sdk);
import { createDailyProof, isDailyAttestationSupported } from "../threadCashAttestation.native";
import * as web from "../threadCashAttestation.web";
let counter = 0;
function api() {
  return {
    dailyChallenge: vi.fn(async (input: any) => ({
      challengeId: `nonce-${++counter}`, installId: input.installId ?? `install-${counter}`,
      payload: `signed-payload:${input.action}:${counter}`, requestHash: `request-hash:${input.action}:${counter}`,
      cloudProjectNumber: "123456789", expiresAt: new Date().toISOString(),
    })),
    dailyRegister: vi.fn(async (proof: any) => ({ installId: proof.installId })),
  };
}
beforeEach(() => { vi.clearAllMocks(); h.store.clear(); h.os = "ios"; h.environment = "bare"; h.sdk.isSupported = true; });
afterEach(() => { h.sdk.generateAssertionAsync.mockResolvedValue("apple-assertion"); });
describe("native daily-reward proof client", () => {
  it("registers once, binds the install to its account and signs every fresh action", async () => {
    const service = api();
    const first = await createDailyProof(service, "account-a", "heartbeat");
    const second = await createDailyProof(service, "account-a", "claim");
    expect(service.dailyRegister).toHaveBeenCalledTimes(1);
    expect(h.sdk.generateKeyAsync).toHaveBeenCalledTimes(1);
    expect(first.installId).toBe(second.installId);
    expect(first.challengeId).not.toBe(second.challengeId);
    expect(first.assertion).toBe("apple-assertion");
    expect(h.sdk.generateAssertionAsync).toHaveBeenLastCalledWith("apple-install-key", expect.stringContaining("signed-payload:claim:"));
    await expect(createDailyProof(service, "account-b", "heartbeat")).rejects.toThrow("bound to another account");
    expect(service.dailyRegister).toHaveBeenCalledTimes(1);
    expect(h.sdk.generateKeyAsync).toHaveBeenCalledTimes(1);
    expect(h.store.size).toBe(1);
  });
  it("uses Google's project and action hashes from the server, never a made-up device id", async () => {
    h.os = "android";
    const service = api();
    const proof = await createDailyProof(service, "android-account", "heartbeat");
    expect(h.sdk.prepareIntegrityTokenProviderAsync).toHaveBeenCalledWith("123456789");
    expect(h.sdk.requestIntegrityCheckAsync).toHaveBeenCalledWith(expect.stringContaining("request-hash:register:"));
    expect(h.sdk.requestIntegrityCheckAsync).toHaveBeenLastCalledWith(expect.stringContaining("request-hash:heartbeat:"));
    expect(h.sdk.generateKeyAsync).not.toHaveBeenCalled();
    expect(proof.integrityToken).toBe("google-token");
    expect(proof).not.toHaveProperty("deviceId");
  });
  it("does not fabricate proof if native assertion generation fails", async () => {
    h.sdk.generateAssertionAsync.mockRejectedValueOnce(new Error("Secure Enclave unavailable"));
    await expect(createDailyProof(api(), "failure-account", "claim")).rejects.toThrow("Secure Enclave unavailable");
  });
  it("does not mint two install identities during overlapping account switches", async () => {
    const service = api();
    const results = await Promise.allSettled([
      createDailyProof(service, "race-account-a", "heartbeat"),
      createDailyProof(service, "race-account-b", "heartbeat"),
    ]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(r => r.status === "rejected")).toHaveLength(1);
    expect(service.dailyRegister).toHaveBeenCalledTimes(1);
    expect(h.sdk.generateKeyAsync).toHaveBeenCalledTimes(1);
  });
  it("disables rewards, not app startup, in Expo Go, unsupported iOS and web", async () => {
    h.environment = "storeClient";
    expect(isDailyAttestationSupported()).toBe(false);
    await expect(createDailyProof(api(), "expo-go", "heartbeat")).rejects.toThrow();
    expect(h.sdk.generateKeyAsync).not.toHaveBeenCalled();
    h.environment = "bare"; h.sdk.isSupported = false;
    await expect(createDailyProof(api(), "simulator", "heartbeat")).rejects.toThrow();
    expect(web.isDailyAttestationSupported()).toBe(false);
    await expect(web.createDailyProof(api(), "web", "heartbeat")).rejects.toThrow();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GoogleAuth } from "google-auth-library";
import { providerConfiguration, requestHash, validatePlayVerdict, verifyAppleRegistration, verifyAppleRequest, verifyPlayRequest } from "../attestationProviders";

const pin = Buffer.alloc(32, 1).toString("base64url");
const payload = '{"action":"claim","nonce":"one-time-server-nonce"}';
const now = new Date();
beforeEach(() => {
  vi.stubEnv("APPLE_TEAM_ID", "TESTTEAM");
  vi.stubEnv("THREAD_CASH_PLAY_PROJECT_NUMBER", "123456789");
  vi.stubEnv("THREAD_CASH_PLAY_SERVICE_ACCOUNT_JSON", "{}");
  vi.stubEnv("THREAD_CASH_PLAY_CERT_SHA256", pin);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
function verdict() {
  return {
    requestDetails: { requestPackageName: "com.brandthread.mobile", requestHash: requestHash(payload), timestampMillis: String(now.getTime()) },
    appIntegrity: { appRecognitionVerdict: "PLAY_RECOGNIZED", packageName: "com.brandthread.mobile", certificateSha256Digest: [pin] },
    accountDetails: { appLicensingVerdict: "LICENSED" },
    deviceIntegrity: { deviceRecognitionVerdict: ["MEETS_DEVICE_INTEGRITY"] },
  };
}
describe("Play Integrity verdict validation", () => {
  it("accepts the configured genuine/licensed app and fresh bound request", () => {
    expect(() => validatePlayVerdict(verdict(), payload, now, now)).not.toThrow();
  });
  it.each([
    ["wrong request hash", (v: any) => v.requestDetails.requestHash = "forged"],
    ["wrong request package", (v: any) => v.requestDetails.requestPackageName = "another.app"],
    ["wrong app package", (v: any) => v.appIntegrity.packageName = "another.app"],
    ["wrong signing certificate", (v: any) => v.appIntegrity.certificateSha256Digest = ["bad"]],
    ["unrecognized app", (v: any) => v.appIntegrity.appRecognitionVerdict = "UNRECOGNIZED_VERSION"],
    ["unlicensed app", (v: any) => v.accountDetails.appLicensingVerdict = "UNLICENSED"],
    ["emulator/untrusted device", (v: any) => v.deviceIntegrity.deviceRecognitionVerdict = ["MEETS_BASIC_INTEGRITY"]],
    ["missing device verdict", (v: any) => delete v.deviceIntegrity],
    ["stale token", (v: any) => v.requestDetails.timestampMillis = String(now.getTime() - 180000)],
    ["future token", (v: any) => v.requestDetails.timestampMillis = String(now.getTime() + 60000)],
    ["missing timestamp", (v: any) => delete v.requestDetails.timestampMillis],
  ])("rejects %s", (_name, mutate) => {
    const v = verdict(); mutate(v);
    expect(() => validatePlayVerdict(v, payload, now, now)).toThrow();
  });
  it("sends an opaque token only to Google's authenticated decoder; never trusts client JSON", async () => {
    vi.spyOn(GoogleAuth.prototype, "getAccessToken").mockResolvedValue("test-access-token");
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ tokenPayloadExternal: verdict() }) });
    vi.stubGlobal("fetch", fetch);
    await verifyPlayRequest("opaque-play-token", payload, now);
    expect(fetch.mock.calls[0][0]).toBe("https://playintegrity.googleapis.com/v1/com.brandthread.mobile:decodeIntegrityToken");
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ integrity_token: "opaque-play-token" });
    fetch.mockResolvedValue({ ok: false, status: 400 });
    await expect(verifyPlayRequest(JSON.stringify(verdict()), payload, now)).rejects.toMatchObject({ code: "THREAD_CASH_ATTESTATION_INVALID" });
  });
  it("fails closed on decoder outages and missing configuration", async () => {
    vi.spyOn(GoogleAuth.prototype, "getAccessToken").mockResolvedValue("test-access-token");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network unavailable")));
    await expect(verifyPlayRequest("token", payload, now)).rejects.toMatchObject({ status: 503 });
    vi.stubEnv("THREAD_CASH_PLAY_SERVICE_ACCOUNT_JSON", "");
    expect(() => providerConfiguration("android")).toThrow();
  });
});
describe("real Apple verifier rejects fabricated proofs", () => {
  it("rejects unsigned/non-CBOR registration and assertion bytes", () => {
    expect(() => verifyAppleRegistration("fake-key", Buffer.from("fabricated").toString("base64"), payload)).toThrow();
    expect(() => verifyAppleRequest(Buffer.from("fabricated").toString("base64"), payload, "fake-public-key", 0)).toThrow();
  });
  it("never bypasses absent Apple configuration", () => {
    vi.stubEnv("APPLE_TEAM_ID", "");
    expect(() => providerConfiguration("ios")).toThrow();
  });
});

import { createHash } from "node:crypto";
import { GoogleAuth } from "google-auth-library";
import { verifyAssertion, verifyAttestation } from "node-app-attest";
import { ThreadCashError } from "./wallet";

export type DailyPlatform = "ios" | "android";
const BUNDLE = "com.brandthread.mobile";
export const requestHash = (payload: string) => createHash("sha256").update(payload).digest("base64url");
const unavailable = () => new ThreadCashError("Daily reward device verification is not configured.", 503, "THREAD_CASH_ATTESTATION_UNAVAILABLE");
export const invalidProof = () => new ThreadCashError("Verify this app installation to earn daily Thread Cash.", 403, "THREAD_CASH_ATTESTATION_INVALID");

export function providerConfiguration(platform: DailyPlatform) {
  if (platform === "ios") {
    if (!process.env.APPLE_TEAM_ID) throw unavailable();
    return { bundle: BUNDLE, team: process.env.APPLE_TEAM_ID, projectNumber: undefined };
  }
  const projectNumber = process.env.THREAD_CASH_PLAY_PROJECT_NUMBER;
  if (!projectNumber || !/^\d+$/.test(projectNumber) ||
      !process.env.THREAD_CASH_PLAY_SERVICE_ACCOUNT_JSON || !process.env.THREAD_CASH_PLAY_CERT_SHA256) throw unavailable();
  return { bundle: BUNDLE, team: "", projectNumber };
}

export function verifyAppleRegistration(keyId: string | undefined, object: string | undefined, payload: string) {
  const config = providerConfiguration("ios");
  if (!keyId || !object) throw invalidProof();
  try {
    return verifyAttestation({
      keyId, attestation: Buffer.from(object, "base64"), challenge: payload,
      bundleIdentifier: config.bundle, teamIdentifier: config.team,
      // No sandbox/dev exception, even on a preview server.
      allowDevelopmentEnvironment: false,
    });
  } catch { throw invalidProof(); }
}

export function verifyAppleRequest(object: string | undefined, payload: string, publicKey: string, signCount: number) {
  const config = providerConfiguration("ios");
  if (!object) throw invalidProof();
  try {
    return verifyAssertion({
      assertion: Buffer.from(object, "base64"), payload, publicKey, signCount,
      bundleIdentifier: config.bundle, teamIdentifier: config.team,
    }).signCount;
  } catch { throw invalidProof(); }
}

function certificatePin() {
  const raw = process.env.THREAD_CASH_PLAY_CERT_SHA256!.replace(/:/g, "");
  const pin = /^[a-fA-F0-9]{64}$/.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64url");
  if (pin.length !== 32) throw unavailable();
  return pin.toString("base64url");
}

/** Validate only a verdict returned over authenticated HTTPS by Google's decoder. */
export function validatePlayVerdict(verdict: any, payload: string, issuedAt: Date, now: Date) {
  const { bundle } = providerConfiguration("android");
  const request = verdict?.requestDetails;
  const app = verdict?.appIntegrity;
  const timestamp = Number(request?.timestampMillis);
  if (request?.requestPackageName !== bundle || request?.requestHash !== requestHash(payload) ||
      !Number.isFinite(timestamp) || timestamp < issuedAt.getTime() - 5000 ||
      timestamp < now.getTime() - 120_000 || timestamp > now.getTime() + 10_000 ||
      app?.appRecognitionVerdict !== "PLAY_RECOGNIZED" || app?.packageName !== bundle ||
      !Array.isArray(app?.certificateSha256Digest) || !app.certificateSha256Digest.includes(certificatePin()) ||
      verdict?.accountDetails?.appLicensingVerdict !== "LICENSED" ||
      !verdict?.deviceIntegrity?.deviceRecognitionVerdict?.includes("MEETS_DEVICE_INTEGRITY") ||
      verdict?.deviceIntegrity?.recentDeviceActivity?.deviceActivityLevel === "LEVEL_4") throw invalidProof();
}

export async function verifyPlayRequest(token: string | undefined, payload: string, issuedAt: Date) {
  const { bundle } = providerConfiguration("android");
  if (!token) throw invalidProof();
  try {
    const credentials = JSON.parse(process.env.THREAD_CASH_PLAY_SERVICE_ACCOUNT_JSON!);
    const auth = new GoogleAuth({ credentials, scopes: ["https://www.googleapis.com/auth/playintegrity"] });
    const accessToken = await auth.getAccessToken();
    if (!accessToken) throw unavailable();
    const response = await fetch(`https://playintegrity.googleapis.com/v1/${bundle}:decodeIntegrityToken`, {
      method: "POST", signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ integrity_token: token }),
    });
    if (!response.ok) {
      if (response.status === 400) throw invalidProof();
      throw unavailable();
    }
    const body = await response.json() as { tokenPayloadExternal?: unknown };
    validatePlayVerdict(body.tokenPayloadExternal, payload, issuedAt, new Date());
  } catch (error) {
    if (error instanceof ThreadCashError) throw error;
    // Never expose Google responses, tokens or service-account diagnostics.
    throw unavailable();
  }
}

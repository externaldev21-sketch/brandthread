import { Platform } from "react-native";
import Constants, { ExecutionEnvironment } from "expo-constants";
import * as SecureStore from "expo-secure-store";
import { digestStringAsync, CryptoDigestAlgorithm } from "expo-crypto";
import type { DailyAttestationApi, ThreadCashDailyProof } from "./threadCashAttestation.types";

type Installation = { installId: string; keyId?: string; registered: boolean; ownerHash: string };
const INSTALL_STORAGE_KEY = "bt.tc.attested-install.v1";
let preparedProject: string | undefined;
let installationQueue: Promise<unknown> = Promise.resolve();
export const isDailyAttestationSupported = () =>
  (Platform.OS === "ios" || Platform.OS === "android") &&
  Constants.executionEnvironment !== ExecutionEnvironment.StoreClient;

async function nativeIntegrity() {
  if (!isDailyAttestationSupported()) throw new Error("Daily rewards require a signed native app.");
  // Do not import custom native modules at web/Expo Go startup.
  const integrity = await import("@expo/app-integrity");
  if (Platform.OS === "ios" && !integrity.isSupported) throw new Error("App Attest is unavailable on this device.");
  return integrity;
}

async function googleToken(integrity: Awaited<ReturnType<typeof nativeIntegrity>>, project: string | undefined, hash: string) {
  if (!project) throw new Error("Play Integrity is not configured.");
  if (preparedProject !== project) {
    await integrity.prepareIntegrityTokenProviderAsync(project);
    preparedProject = project;
  }
  try { return await integrity.requestIntegrityCheckAsync(hash); }
  catch (error: any) {
    if (error?.code !== "ERR_APP_INTEGRITY_PROVIDER_INVALID") throw error;
    await integrity.prepareIntegrityTokenProviderAsync(project);
    return integrity.requestIntegrityCheckAsync(hash);
  }
}

async function installation(api: DailyAttestationApi, userId: string): Promise<Installation> {
  const ownerHash = await digestStringAsync(CryptoDigestAlgorithm.SHA256, userId);
  const storageKey = INSTALL_STORAGE_KEY;
  const integrity = await nativeIntegrity();
  const platform = Platform.OS === "ios" ? "ios" : "android";
  const raw = await SecureStore.getItemAsync(storageKey);
  if (raw) {
    const existing = JSON.parse(raw) as Installation;
    // Account switching must NOT silently mint a new installation identity.
    // A different account may still use the app, but not this install's
    // daily-reward credential. Never reuse one Apple key across accounts.
    if (existing.ownerHash !== ownerHash) {
      throw new Error("Daily rewards on this installation are bound to another account.");
    }
    if (existing.registered) return existing;
    // Recover a registration whose successful response was lost. Asking for
    // this challenge cannot create an install or earn any activity.
    try {
      await api.dailyChallenge({ platform, action: "heartbeat", installId: existing.installId });
      existing.registered = true;
      await SecureStore.setItemAsync(storageKey, JSON.stringify(existing));
      return existing;
    } catch (error: any) {
      if (error?.status !== 403 && error?.statusCode !== 403) throw error;
      // Initial registration never completed. This is not a registered-key
      // rotation: once registered, keys are never silently replaced.
    }
  }
  const challenge = await api.dailyChallenge({ platform, action: "register" });
  const record: Installation = {
    installId: challenge.installId, registered: false, ownerHash,
    ...(platform === "ios" ? { keyId: await integrity.generateKeyAsync() } : {}),
  };
  await SecureStore.setItemAsync(storageKey, JSON.stringify(record));
  const proof: ThreadCashDailyProof = {
    challengeId: challenge.challengeId, installId: challenge.installId, platform,
    ...(platform === "ios"
      ? { keyId: record.keyId!, attestation: await integrity.attestKeyAsync(record.keyId!, challenge.payload) }
      : { integrityToken: await googleToken(integrity, challenge.cloudProjectNumber, challenge.requestHash) }),
  };
  const registered = await api.dailyRegister(proof);
  record.installId = registered.installId;
  record.registered = true;
  await SecureStore.setItemAsync(storageKey, JSON.stringify(record));
  return record;
}

export async function createDailyProof(api: DailyAttestationApi, userId: string, action: "heartbeat" | "claim"): Promise<ThreadCashDailyProof> {
  // Serialize across ALL accounts, not just requests for the same account:
  // overlapping session changes must not each observe an empty SecureStore.
  const pending = installationQueue.then(() => installation(api, userId));
  installationQueue = pending.catch(() => undefined);
  const record = await pending;
  const integrity = await nativeIntegrity();
  const platform = Platform.OS === "ios" ? "ios" : "android";
  const challenge = await api.dailyChallenge({ platform, action, installId: record.installId });
  return {
    challengeId: challenge.challengeId, installId: record.installId, platform,
    ...(platform === "ios"
      ? { keyId: record.keyId!, assertion: await integrity.generateAssertionAsync(record.keyId!, challenge.payload) }
      : { integrityToken: await googleToken(integrity, challenge.cloudProjectNumber, challenge.requestHash) }),
  };
}

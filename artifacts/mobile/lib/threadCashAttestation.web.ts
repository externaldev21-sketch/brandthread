import type { DailyAttestationApi, ThreadCashDailyProof } from "./threadCashAttestation.types";
export const isDailyAttestationSupported = () => false;
export async function createDailyProof(_api: DailyAttestationApi, _userId: string, _action: "heartbeat" | "claim"): Promise<ThreadCashDailyProof> {
  throw new Error("Daily Thread Cash requires a verified native installation.");
}

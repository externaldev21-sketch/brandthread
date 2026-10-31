import type { ThreadCashDailyChallenge, ThreadCashDailyChallengeInput, ThreadCashDailyProof } from "@workspace/api-client-react";

export type DailyAttestationApi = {
  dailyChallenge(input: ThreadCashDailyChallengeInput): Promise<ThreadCashDailyChallenge>;
  dailyRegister(proof: ThreadCashDailyProof): Promise<{ installId: string }>;
};
export type { ThreadCashDailyProof };

import { describe, expectTypeOf, it } from "vitest";
import type * as Public from "@workspace/api-client-react";
import type * as Schema from "../../../../lib/api-client-react/src/generated/api.schemas";

describe("Thread Cash public client types", () => {
  // The complete mobile typecheck checks these assertions, including imports
  // through the client's built declarations. Vitest alone erases type imports.
  it("exports the generated attestation types without redefining their contracts", () => {
    expectTypeOf<Public.ThreadCashDailyChallenge>()
      .toEqualTypeOf<Schema.ThreadCashDailyChallenge>();
    expectTypeOf<Public.ThreadCashDailyChallengeInput>()
      .toEqualTypeOf<Schema.ThreadCashDailyChallengeInput>();
    expectTypeOf<Public.ThreadCashDailyProof>()
      .toEqualTypeOf<Schema.ThreadCashDailyProof>();
    expectTypeOf<Public.ThreadCashDailyHeartbeatInput>()
      .toEqualTypeOf<Schema.ThreadCashDailyHeartbeatInput>();
    expectTypeOf<Public.ThreadCashDailyClaimInput>()
      .toEqualTypeOf<Schema.ThreadCashDailyClaimInput>();
    expectTypeOf<Public.ThreadCashDailyProgress>()
      .toEqualTypeOf<Schema.ThreadCashDailyProgress>();
  });
});

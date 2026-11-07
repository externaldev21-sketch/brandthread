import { describe, expect, it, vi } from "vitest";
import { publicErrorMessage, toApiErrorEnvelope } from "../apiError";
import { logger } from "../logger";

vi.mock("../logger", () => ({ logger: { error: vi.fn() } }));

describe("public failure messages", () => {
  it.each([500, 502, 503, 504])("logs the real error and hides it for HTTP %i", status => {
    const error = Object.assign(new Error("Stripe/database private diagnostic"), { status });
    expect(publicErrorMessage(status, error)).toBe("Something went wrong. Try again.");
    expect(logger.error).toHaveBeenLastCalledWith({ err: error, status }, "API request failed");
    expect(toApiErrorEnvelope(status, { error: publicErrorMessage(status, error) }, "request").error.message)
      .toBe("Something went wrong. Try again.");
  });

  it.each([400, 401, 402, 403, 404, 409, 422, 429])("preserves the actionable HTTP %i message", status => {
    const before = vi.mocked(logger.error).mock.calls.length;
    expect(publicErrorMessage(status, new Error("Fix this specific input"))).toBe("Fix this specific input");
    expect(vi.mocked(logger.error).mock.calls).toHaveLength(before);
  });

  it("does not echo non-error objects or strings", () => {
    expect(publicErrorMessage(500, "private diagnostic")).toBe("Something went wrong. Try again.");
    expect(publicErrorMessage(500, null)).toBe("Something went wrong. Try again.");
  });
});

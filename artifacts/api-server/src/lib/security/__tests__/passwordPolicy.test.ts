import { describe, expect, it } from "vitest";
import { passwordPolicyMessage } from "../passwordPolicy";

describe("Clerk password policy classification", () => {
  it.each([
    ["form_password_pwned", "data breach"],
    ["form_password_not_strong_enough", "stronger password"],
    ["form_password_strength_insufficient", "stronger password"],
    ["form_password_validation_failed", "stronger password"],
    ["form_password_length_too_short", "8 characters"],
    ["form_password_size_in_bytes_exceeded", "too long"],
  ])("recognizes %s at the provider boundary", (code, expected) => {
    expect(passwordPolicyMessage({ errors: [{ code }] })).toContain(expected);
    expect(passwordPolicyMessage({ code })).toContain(expected);
  });
  it("does not turn a provider outage or an unknown validation error into a policy rejection", () => {
    expect(passwordPolicyMessage(new Error("Simulated outage"))).toBeNull();
    expect(passwordPolicyMessage({ errors: [{ code: "unknown", message: "private provider detail" }] })).toBeNull();
    expect(passwordPolicyMessage(null)).toBeNull();
  });
  it("uses Clerk's reason for other form_password errors, with a clear fallback", () => {
    expect(passwordPolicyMessage({ errors: [{ code: "form_password_custom", longMessage: "Choose a password with more unique characters.", message: "Password rejected" }] }))
      .toBe("Choose a password with more unique characters.");
    expect(passwordPolicyMessage({ errors: [{ code: "form_password_custom", message: "Choose another password." }] }))
      .toBe("Choose another password.");
    expect(passwordPolicyMessage({ errors: [{ code: "form_password_custom" }] }))
      .toBe("That password was rejected. Choose a different one.");
    expect(passwordPolicyMessage({ errors: [{ code: 123 }] })).toBeNull();
  });
});

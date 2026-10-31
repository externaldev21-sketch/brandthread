import { describe, expect, it } from "vitest";
import { RESERVED_PUBLIC_IDENTITY_NAMES } from "../reservedPublicIdentity";
import { validateSubdomain } from "../storeSubdomain";
import { validateHandle } from "../storeIdentity";

describe("shared public-name impersonation protection", () => {
  it.each([...RESERVED_PUBLIC_IDENTITY_NAMES])("reserves %s for both hosts and usernames", (name) => {
    expect(validateSubdomain(name).ok).toBe(false);
    expect(validateHandle(`@${name.toUpperCase()}`).problem).not.toBeNull();
  });

  it.each([
    "mybrandthread", "brandthread-shop", "brand-thread", "shop-brandthread-store",
    "account-update", "accounts-security", "support-center", "help-returns",
    "billing-verify", "payment-info", "payments-update", "secure-login",
    "login-help", "signin-verify", "verify-account", "security-check",
    "official-store", "update-account", "paypal-support", "apple-verify",
  ])("rejects impersonation variants %s on both surfaces", (name) => {
    expect(validateSubdomain(name)).toMatchObject({ ok: false, error: "reserved" });
    expect(validateHandle(name.replace(/-/g, "_")).problem?.code).toBe("RESERVED");
  });

  it.each(["atelier-noire", "applewood", "metamorph", "securely-made", "accountable", "night-shift"])(
    "does not block unrelated names such as %s", (name) => {
      expect(validateSubdomain(name).ok).toBe(true);
      expect(validateHandle(name.replace(/-/g, "_")).problem).toBeNull();
    },
  );
});

import { describe, expect, it } from "vitest";
import { summarizeProfile } from "../safety";

const profile = {
  clerkId: "public-name-test", name: "PRIVATE email-prefix",
  displayName: null, brandName: null, username: null, avatarUrl: null, accountType: "buyer",
};

describe("public profile identity and Agent initials", () => {
  it("never falls back to the private account name", () => {
    expect(summarizeProfile(profile).name).toBe("Brandthread member");
    expect(summarizeProfile({ ...profile, username: "public_handle" }).name).toBe("@public_handle");
    expect(summarizeProfile({ ...profile, displayName: "Public Name" }).name).toBe("Public Name");
    expect(summarizeProfile({ ...profile, accountType: "seller", brandName: "Public Brand" }).name).toBe("Public Brand");
  });

  it.each([
    ["John Smith", "JS"], ["John Sam Smith", "JS"], ["🔥 Fire Brand", "FB"], ["(Kai) Lee", "KL"],
  ])("uses the first letters of the first two usable words: %s", (name, initials) => {
    expect(summarizeProfile({ ...profile, displayName: name }).initials).toBe(initials);
  });
});

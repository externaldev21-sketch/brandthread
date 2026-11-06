import { describe, expect, it } from "vitest";
import { summarizeProfile } from "../safety";

const profile = {
  clerkId: "public-name-test", name: "PRIVATE email-prefix",
  displayName: null, brandName: null, username: null, avatarUrl: null, accountType: "buyer",
};

describe("public profile identity and Agent initials", () => {
  it.each([
    { displayName: "", brandName: "", username: "public_handle", accountType: "buyer", expected: "@public_handle" },
    { displayName: null, brandName: null, username: "public_handle", accountType: "seller", expected: "@public_handle" },
    { displayName: "", brandName: "", username: null, accountType: "seller", expected: "Brandthread member" },
    { displayName: null, brandName: null, username: null, accountType: "buyer", expected: "Brandthread member" },
    { displayName: "Public Person", brandName: "Public Brand", username: "public_handle", accountType: "buyer", expected: "Public Person" },
    { displayName: "Public Person", brandName: "Public Brand", username: "public_handle", accountType: "seller", expected: "Public Brand" },
  ])("summarizes $accountType as $expected without the private name", ({ expected, ...identity }) => {
    const summary = summarizeProfile({ ...profile, ...identity });
    expect(summary.name).toBe(expected);
    expect(JSON.stringify(summary)).not.toContain(profile.name);
  });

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

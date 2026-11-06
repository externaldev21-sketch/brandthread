import { describe, expect, it } from "vitest";
import { buildRulesTemplate, GIVEAWAY_ODDS, REQUIRED_RULES_FOOTER, validateGiveawayInput, withGiveawayDisclosures } from "../giveaways";

const input = {
  title: "Jacket giveaway", prizeText: "One jacket", prizeRetailValueCents: 150_001,
  sponsorBusinessAddress: "123 Example Street, New York, NY 10001, USA",
  winnerCount: 4, startsAt: "2030-01-01T00:00:00Z", endsAt: "2030-01-08T00:00:00Z",
  rulesText: "No purchase necessary. One entry per person.",
};

describe("giveaway public disclosures", () => {
  it("requires retail value and public sponsor address on new/edited payloads", () => {
    expect(validateGiveawayInput(input).ok).toBe(true);
    expect(validateGiveawayInput({ ...input, prizeRetailValueCents: undefined }).ok).toBe(false);
    expect(validateGiveawayInput({ ...input, sponsorBusinessAddress: undefined }).ok).toBe(false);
  });
  it.each([0, -1, 1.5, "15000", 100_000_001, Infinity, NaN])("rejects invalid cents: %s", (value) => {
    expect(validateGiveawayInput({ ...input, prizeRetailValueCents: value }).ok).toBe(false);
  });
  it.each(["", "short", "x".repeat(501), "123 Example Street\nForged rule"])("rejects invalid addresses", (value) => {
    expect(validateGiveawayInput({ ...input, sponsorBusinessAddress: value }).ok).toBe(false);
  });
  it("includes authoritative per-prize/total USD value, public address and odds once", () => {
    const text = buildRulesTemplate({
      ...input, sellerName: "Atelier", startsAt: new Date(input.startsAt), endsAt: new Date(input.endsAt), postEntry: false,
    });
    expect(text).toContain("$1,500.01 USD per prize; $6,000.04 USD total");
    expect(text).toContain(input.sponsorBusinessAddress);
    expect(text.split(GIVEAWAY_ODDS)).toHaveLength(2);
    expect(withGiveawayDisclosures(text, input)).toBe(text);
    expect(withGiveawayDisclosures(`${text}\n\n${REQUIRED_RULES_FOOTER}`, input)).toBe(text);
  });
  it("restores disclosures deleted from editable rules and replaces stale values", () => {
    const text = withGiveawayDisclosures("Edited rules.\nApproximate retail value: $1.\nSponsor business address: stale.", input);
    expect(text).toContain("Edited rules.");
    expect(text).not.toContain("stale");
    expect(text).toContain("$6,000.04");
    expect(text).toContain(GIVEAWAY_ODDS);
  });
  it("does not invent a value or address for existing giveaways", () => {
    expect(withGiveawayDisclosures("Legacy rules", { winnerCount: 1 })).toBe("Legacy rules");
  });
});

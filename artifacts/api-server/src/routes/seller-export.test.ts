import { describe, expect, it, vi } from "vitest";
// The router imports infrastructure at module load; these helper regressions
// must remain runnable without a database or authentication credentials.
vi.mock("@workspace/db", () => ({ db: {}, products: {}, orders: {}, customers: {} }));
vi.mock("../middlewares/requireAuth", () => ({ requireAuth: vi.fn() }));
vi.mock("../middlewares/requireRole", () => ({ teamContext: () => vi.fn(), requireRole: () => vi.fn() }));
vi.mock("../lib/customerPrivacySettings", () => ({
  DEFAULT_CUSTOMER_PRIVACY: {}, loadCustomerPrivacy: vi.fn(), maskExportRows: vi.fn(),
}));
import { toCSV } from "./seller-export";

describe("seller export CSV safety", () => {
  it("neutralizes spreadsheet formulas after leading whitespace", () => {
    const csv = toCSV([
      { name: "=HYPERLINK(\"https://bad.example\")" },
      { name: "  +SUM(1,1)" },
      { name: "@malicious" },
      { name: "-1+2" },
    ], ["name"]);
    expect(csv).toContain(`"'=HYPERLINK(""https://bad.example"")"`);
    expect(csv).toContain(`"'  +SUM(1,1)"`);
    expect(csv).toContain("'@malicious");
    expect(csv).toContain("'-1+2");
  });

  it("does not alter ordinary cells", () => {
    expect(toCSV([{ name: "Normal product" }], ["name"])).toBe("name\nNormal product");
  });

  it.each(["=1+1", "+1", "-1", "@SUM(A1)", "\ttext", "\rtext"])("neutralizes every formula prefix in data and headers: %j", value => {
    const csv = toCSV([{ [value]: value }], [value]);
    const expected = /[",\r\n]/.test(value) ? `"'${value.replace(/"/g, '""')}"` : `'${value}`;
    expect(csv).toBe(`${expected}\n${expected}`);
  });

  it.each(["=", "+", "-", "@", "\t", "\r"])("keeps multiline headers and values in one escaped cell for prefix %j", prefix => {
    const value = `${prefix}payload,"quoted"\nnext\rline`;
    const encoded = `"'${prefix}payload,""quoted""\nnext\rline"`;
    expect(toCSV([{ [value]: value, plain: "ordinary" }], [value, "plain"]))
      .toBe(`${encoded},plain\n${encoded},ordinary`);
  });
});
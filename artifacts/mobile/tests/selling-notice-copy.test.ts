import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SELLER_ARTICLES } from "../content/help/sellerArticles";

const read = (path: string) => readFileSync(resolve(__dirname, "..", path), "utf8");

describe("selling disclosure copy", () => {
  it("includes shipping, not tax, in the fee and identifies who pays processing", () => {
    const article = SELLER_ARTICLES.find(article => article.id === "fees")!;
    expect(article.body.join(" ")).toContain("after discounts plus shipping, excluding sales tax");
    expect(article.body.join(" ")).toContain("You pay Stripe");
    for (const path of ["content/legal/terms.md", "content/legal/seller-agreement.md"]) {
      const source = read(path);
      expect(source).not.toMatch(/excluding shipping|not counting shipping|not charged on shipping/);
      expect(source).toContain("after discounts plus shipping");
    }
  });
  it("explains the preorder fallback, cap, and one-time transit extension", () => {
    const copy = SELLER_ARTICLES.find(article => article.id === "delivery-deadlines")!.body.join(" ");
    for (const text of ["promised ship date", "180 days", "60 days after payment", "buyer to report it missing", "one five-day extension"]) {
      expect(copy).toContain(text);
    }
  });
  it("describes held payouts and the real deletion menu", () => {
    const source = read("content/legal/seller-agreement.md");
    expect(source).toContain("3 days after carrier-confirmed or buyer-confirmed delivery");
    expect(source).toContain("Settings → Delete account or store");
    expect(source).not.toContain("when you add shipment tracking");
  });
  it("shows the server's reward expiry rather than promising indefinite retention", () => {
    const source = read("app/thread-cash.tsx");
    expect(source).not.toContain("your balance is saved until then");
    expect(source).toContain("Rewards expire ${status.config.expiryDays} days after you earn them.");
    expect(source).toContain("status?.config.expiryDays");
  });
});

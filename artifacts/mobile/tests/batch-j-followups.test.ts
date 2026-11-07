import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { giftCardDeliveryCopy } from "../lib/giftCards";
import { referralCopy } from "../lib/referralCopy";
const source = (path: string) => readFileSync(resolve(__dirname, "..", path), "utf8");

describe("paused invite copy", () => {
  it("makes no money promise while paused or before availability loads", () => {
    for (const copy of [referralCopy(), referralCopy(true)]) {
      expect(JSON.stringify(copy)).not.toMatch(/\$5|Thread Cash/);
      expect(copy.headline).toBe("Invite friends");
    }
  });
  it("restores the normal reward wording when rewards resume", () => {
    expect(referralCopy(false).headline).toBe("Give $5. Get $5.");
    expect(JSON.stringify(referralCopy(false).steps)).toContain("$5 Thread Cash");
  });
  it("uses the server flag on both invite surfaces", () => {
    expect(source("app/buyer-invite.tsx")).toContain("referralCopy(invite?.rewardsPaused !== false)");
    expect(source("app/buyer-invite.tsx")).toContain("await api.referrals.code()");
    const landing = source("app/invite/[code].tsx");
    expect(landing).toContain("data?.rewardsPaused !== false");
    expect(landing).toContain("Join Brandthread with this invite.");
  });
});

describe("gift-card confirmation", () => {
  it.each([{ email: "friend@example.test" }, { email: "", phone: "+12025550123" }])("does not claim delivery before confirmation: %j", destination => {
    const copy = giftCardDeliveryCopy({ ...destination, confirmed: false });
    expect(copy.title).toBe("Payment received");
    expect(copy.body).toContain(('phone' in destination ? destination.phone : null) || destination.email);
    expect(copy.body).toContain("in a moment");
    expect(copy.body).not.toMatch(/We emailed|Sent to/);
  });
  it("claims email delivery only once paid confirmation is received", () => {
    expect(giftCardDeliveryCopy({ confirmed: true, email: "friend@example.test" })).toMatchObject({
      title: "Gift card sent", body: expect.stringContaining("We emailed it to friend@example.test."),
    });
  });
  it("keeps confirmed SMS and manual-text outcomes distinct", () => {
    expect(giftCardDeliveryCopy({ confirmed: true, email: "", phone: "+12025550123", textedTo: "0123" }).title).toBe("Gift card sent");
    expect(giftCardDeliveryCopy({ confirmed: true, email: "", phone: "+12025550123" }).title).toBe("Gift card ready");
  });
});

describe("refund and store controls", () => {
  it("selects the only pre-delivery reason and supplies the report-problem action", () => {
    const screen = source("app/buyer-refund-request.tsx");
    expect(screen).toContain("awaitingDelivery ? 'Order not received' : reason");
    expect(screen).toContain("awaitingDelivery ? ['Order not received'] : REFUND_REASONS");
    expect(screen).toContain("reason: selectedReason");
    expect(screen).toContain("/buyer-problem-report?orderId=");
  });
  it("offers the billing resume action in vacation mode", () => {
    const screen = source("app/vacation-mode.tsx");
    expect(screen).toContain("planPauseMessage");
    expect(screen).toContain("api.seller.subscriptionRetention.resume()");
    expect(screen).toContain("Resume plan and reopen store");
  });
  it("confirms address changes before saving", () => {
    const screen = source("app/store-domain.tsx");
    expect(screen).toContain("title: 'Change store address?'");
    expect(screen).toContain("30 days");
    expect(screen).toContain("cancel: 'Cancel', confirm: 'Change address'");
  });
});

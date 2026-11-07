import { describe, it, expect, vi } from "vitest";
import { isAllowedBrandthreadCallbackUrl } from "../brandthreadCallbackUrls";
import { formatUsd, notifyJob } from "../freelancerRelease";
import { publishNotification } from "../../routes/notifications-feed";

vi.mock("../../routes/notifications-feed", () => ({
  publishNotification: vi.fn(async () => undefined),
}));

describe("freelancer checkout and notifications", () => {
  it("accepts only the jobs callback, without arbitrary queries or fragments", () => {
    expect(isAllowedBrandthreadCallbackUrl("brandthread://freelancer-jobs", "freelancer_checkout")).toBe(true);
    for (const url of ["brandthread://profile", "brandthread://freelancer-jobs?next=https://evil.test",
      "https://evil.test/freelancer-jobs", "brandthread://freelancer-jobs#unsafe"]) {
      expect(isAllowedBrandthreadCallbackUrl(url, "freelancer_checkout")).toBe(false);
    }
  });
  it("formats job money with thousands separators", () => {
    expect(formatUsd(123456)).toBe("$1,234.56");
  });
  it("uses production notifications, preserving payout and dispute categories", () => {
    notifyJob("user", "job", "freelancer_delivered", "Delivered", "Review the work");
    expect(publishNotification).toHaveBeenLastCalledWith(expect.objectContaining({ category: "production" }));
    for (const category of ["payouts", "disputes"] as const) {
      notifyJob("user", "job", "update", "Update", "", category);
      expect(publishNotification).toHaveBeenLastCalledWith(expect.objectContaining({ category }));
    }
  });
});

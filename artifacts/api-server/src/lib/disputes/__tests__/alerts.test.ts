import { beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { DEEP_LINK_PATHS } from "../../../routes/wellKnown";

const state = vi.hoisted(() => ({
  row: null as null | Record<string, unknown>,
  send: vi.fn(),
}));

vi.mock("@workspace/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@workspace/db")>();
  const query = {
    from: () => query, innerJoin: () => query, leftJoin: () => query, where: () => query,
    limit: async () => state.row ? [state.row] : [],
  };
  return { ...actual, db: { select: () => query } };
});
vi.mock("../../brandthreadEmail", () => ({ sendDisputeEmail: state.send }));

import { deliverDisputeAlert } from "../alerts";

const notification = {
  userId: "seller", category: "dispute", type: "dispute_created",
  title: "New dispute", body: "Evidence required", targetId: "dispute-123",
  targetType: "dispute", cta: "/dispute-detail?disputeId=dispute-123",
};

beforeEach(() => {
  state.send.mockReset().mockResolvedValue(true);
  state.row = {
    email: "seller@example.test", timezone: "America/Chicago", savedTimezone: "America/Los_Angeles",
    orderNumber: "BT-4821", amountCents: 4200, currency: "usd",
    evidenceDueBy: new Date("2026-11-01T02:00:00Z"),
    notificationPreferences: { promotional: false, "email:seller_tips": false, "email:promotions": false },
  };
});

describe("transactional dispute emails", () => {
  it.each(["dispute_created", "dispute_evidence_due"])("emails %s even with promotional opt-outs", async (type) => {
    const notify = vi.fn(async () => {});
    await deliverDisputeAlert({ ...notification, type }, notify);
    expect(notify).toHaveBeenCalledOnce();
    expect(state.send).toHaveBeenCalledOnce();
    expect(state.send.mock.calls[0][0]).toMatchObject({
      to: "seller@example.test", timezone: "America/Chicago",
      amountCents: 4200, currency: "usd", orderNumber: "BT-4821", disputeId: "dispute-123",
      kind: type === "dispute_created" ? "created" : "evidence_due_soon",
    });
  });

  it("uses the saved timezone when the device timezone is invalid", async () => {
    state.row!.timezone = "invalid";
    await deliverDisputeAlert(notification, async () => {});
    expect(state.send.mock.calls[0][0].timezone).toBe("America/Los_Angeles");
  });

  it("still attempts email when push fails, and reuses its idempotency key on retry", async () => {
    const notify = vi.fn().mockRejectedValueOnce(new Error("push unavailable")).mockResolvedValue(undefined);
    await expect(deliverDisputeAlert(notification, notify)).rejects.toThrow("push unavailable");
    await deliverDisputeAlert(notification, notify);
    expect(state.send.mock.calls[0][0].idempotencyKey).toBe(state.send.mock.calls[1][0].idempotencyKey);
  });

  it("propagates email failure to the existing claim/retry mechanism without suppressing push", async () => {
    state.send.mockResolvedValueOnce(false);
    const notify = vi.fn(async () => {});
    await expect(deliverDisputeAlert(notification, notify)).rejects.toThrow("Dispute email delivery failed");
    expect(notify).toHaveBeenCalledOnce();
  });

  it("keys evidence reminders per deadline, allowing a genuinely extended deadline", async () => {
    await deliverDisputeAlert({ ...notification, type: "dispute_evidence_due" }, async () => {});
    state.row!.evidenceDueBy = new Date("2026-11-02T02:00:00Z");
    await deliverDisputeAlert({ ...notification, type: "dispute_evidence_due" }, async () => {});
    expect(state.send.mock.calls[0][0].idempotencyKey).not.toBe(state.send.mock.calls[1][0].idempotencyKey);
  });

  it.each(["dispute_won", "dispute_lost"])("preserves the existing %s notification without adding email", async (type) => {
    const notify = vi.fn(async () => {});
    await deliverDisputeAlert({ ...notification, type }, notify);
    expect(notify).toHaveBeenCalledOnce();
    expect(state.send).not.toHaveBeenCalled();
  });

  it("does not send to a deleted or missing seller, and keeps the other channel working", async () => {
    state.row = null;
    const notify = vi.fn(async () => {});
    await deliverDisputeAlert(notification, notify);
    expect(notify).toHaveBeenCalledOnce();
    expect(state.send).not.toHaveBeenCalled();
  });

  it("claims dispute links in both association-file implementations without duplicate paths", () => {
    const require = createRequire(import.meta.url);
    const { APP_LINK_PATHS } = require("../../../../../mobile/server/appLinks.js");
    expect(DEEP_LINK_PATHS).toContain("/dispute-detail*");
    expect(new Set(DEEP_LINK_PATHS).size).toBe(DEEP_LINK_PATHS.length);
    expect(new Set(APP_LINK_PATHS).size).toBe(APP_LINK_PATHS.length);
    expect([...APP_LINK_PATHS].sort()).toEqual([...DEEP_LINK_PATHS].sort());
  });
});

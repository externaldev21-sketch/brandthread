import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  recipients: [] as Array<Array<{ timezone: string | null; quietHoursTimezone: string | null }>>,
  published: [] as any[],
  intents: [] as any[],
}));
vi.mock("@workspace/db", () => ({
  users: { clerkId: "clerk_id", timezone: "timezone", quietHoursTimezone: "quiet_hours_timezone" },
  deliveryNotificationIntents: {},
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => state.recipients.shift() ?? [] }) }) }),
  },
}));
vi.mock("../../../routes/notifications-feed", () => ({
  publishNotification: vi.fn(async (input: any) => { state.published.push(input); }),
}));
vi.mock("../../orderItemImages", () => ({
  withOrderImage: async (_id: string, input: any) => input,
}));
vi.mock("../../orderNotifications", () => ({ buyerEmailOf: vi.fn() }));
vi.mock("../../brandthreadEmail", () => ({ sendOrderDeliveredEmail: vi.fn() }));

import { db } from "@workspace/db";
import { enqueueTransitExtension, notifyAutoRefunded, notifySellerDeadlineWarning, notifyTransitExtension } from "../notifications";

const order = { id: "order", orderNumber: "BT-4821", buyerId: "buyer", ownerId: "seller" };
const item = { id: "item", deliver_by: new Date("2026-11-14T01:00:00Z"), tracking_number: "UPS123", carrier: "UPS" };

beforeEach(() => {
  state.recipients.length = 0;
  state.published.length = 0;
  state.intents.length = 0;
});

describe("delivery notice copy and recipient dates", () => {
  it.each(["direct", "outbox"])("%s: formats each recipient's date and uses seller-specific copy", async mode => {
    state.recipients.push(
      [{ timezone: "America/Los_Angeles", quietHoursTimezone: "Asia/Tokyo" }],
      [{ timezone: "Asia/Tokyo", quietHoursTimezone: "America/Los_Angeles" }],
    );
    if (mode === "direct") await notifyTransitExtension(order, item);
    else {
      await enqueueTransitExtension({
        select: db.select,
        insert: () => ({ values: (input: any) => ({ onConflictDoNothing: async () => { state.intents.push(input.payload); } }) }),
      } as any, order, item);
    }
    const notices = mode === "direct" ? state.published : state.intents;
    expect(notices[0]).toMatchObject({ userId: "buyer", title: "Your package is still moving", targetType: "buyer_order" });
    expect(notices[0].body).toContain("Nov 13");
    expect(notices[1]).toMatchObject({ userId: "seller", title: "Order delivery deadline extended", targetType: "order" });
    expect(notices[1].body).toContain("Nov 14");
    expect(notices[1].body).not.toContain("If it hasn't arrived");
  });

  it.each([
    [null, "America/Los_Angeles", "Nov 13"],
    ["invalid/zone", "America/Los_Angeles", "Nov 13"],
    [null, null, "Nov 14"],
  ])("falls back from %s to %s, then UTC", async (timezone, quietHoursTimezone, date) => {
    state.recipients.push([{ timezone, quietHoursTimezone }]);
    await notifySellerDeadlineWarning({ ...order, deliverBy: item.deliver_by, unscannedLabel: true }, 1);
    expect(state.published[0].body).toContain(date);
    expect(state.published[0].body).toContain("hasn't been scanned by the carrier yet");
    expect(state.published[0].cta).toBe("View tracking");
  });

  it.each([{ refundedCents: 8900, amount: "$89" }, { refundedCents: 8950, amount: "$89.50" }, { refundedCents: 124000, amount: "$1,240" }])("formats $refundedCents cents consistently", async ({ refundedCents, amount }) => {
    await notifyAutoRefunded({ ...order, refundedCents, partial: false, windowDays: 15 });
    expect(state.published[0].title).toBe(`You've been refunded ${amount}`);
    expect(state.published[1].body).toContain(`refunded ${amount}.`);
  });
});

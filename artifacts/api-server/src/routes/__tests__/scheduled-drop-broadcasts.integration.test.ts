import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import crypto from "node:crypto";
import { db, dropAlertSubscriptions, dropBroadcasts, drops, users } from "@workspace/db";
import { eq } from "drizzle-orm";
import { publishNotification } from "../notifications-feed";

const TEST_OWNER = `test-scheduled-drop-${crypto.randomBytes(4).toString("hex")}`;
const launchAt = new Date(Date.now() + 10 * 60 * 1000);
const testDropIds: string[] = [];
let dropId = "";
const subscriberId = `${TEST_OWNER}-subscriber`;
const vacation = vi.hoisted(() => ({ active: false }));
vi.mock("../../lib/sellerAvailability", () => ({
  getSellerVacationStatus: vi.fn(async () => ({ active: vacation.active, message: "", until: null })),
}));
vi.mock("../notifications-feed", async (importOriginal) => ({
  ...await importOriginal<typeof import("../notifications-feed")>(),
  publishNotification: vi.fn(async () => undefined),
}));

vi.mock("../../middlewares/requireAuth", () => ({
  requireAuth: (req: any, _res: any, next: any) => {
    req.clerkUserId = TEST_OWNER;
    next();
  },
}));

// The drops router gates writes with requireRole, which resolves team roles
// through Clerk; this suite exercises scheduling, not role resolution.
vi.mock("../../middlewares/requireRole", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  teamContext: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  requireRole: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

let server: Server;
let base: string;

async function patchDrop(body: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`${base}/api/drops/${dropId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

beforeAll(async () => {
  const [drop] = await db.insert(drops).values({
    ownerId: TEST_OWNER,
    name: "Scheduled Broadcast Test",
    type: "pre-order",
    status: "active",
    releaseAt: launchAt,
  }).returning({ id: drops.id });
  dropId = drop.id;
  testDropIds.push(drop.id);

  const { default: dropsRouter } = await import("../drops");
  const app = express();
  app.use(express.json());
  app.use("/api/drops", dropsRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  for (const id of testDropIds) {
    await db.delete(dropAlertSubscriptions).where(eq(dropAlertSubscriptions.dropId, id));
    await db.delete(dropBroadcasts).where(eq(dropBroadcasts.dropId, id));
    await db.delete(drops).where(eq(drops.id, id));
  }
  await db.delete(users).where(eq(users.clerkId, subscriberId));
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("scheduled drop broadcasts", () => {
  it("keeps launch subscriptions pending on vacation and uses the broadcast copy after return", async () => {
    await db.insert(users).values({
      clerkId: subscriberId, email: `${subscriberId}@test.local`, name: "Subscriber", ageBand: "18_plus",
    });
    const [drop] = await db.insert(drops).values({
      ownerId: TEST_OWNER, name: "Launch alert", type: "pre-order", status: "active",
      releaseAt: new Date(Date.now() - 1000),
    }).returning({ id: drops.id });
    testDropIds.push(drop.id);
    await db.insert(dropAlertSubscriptions).values({ dropId: drop.id, userId: subscriberId });
    const { deliverDropLaunchAlerts } = await import("../../lib/dropBroadcast");
    vacation.active = true;
    try {
      expect(await deliverDropLaunchAlerts()).toBe(0);
      const [pending] = await db.select().from(dropAlertSubscriptions).where(eq(dropAlertSubscriptions.dropId, drop.id));
      expect(pending.notifiedAt).toBeNull();
    } finally {
      vacation.active = false;
    }
    vi.mocked(publishNotification).mockClear();
    expect(await deliverDropLaunchAlerts()).toBeGreaterThanOrEqual(1);
    expect(publishNotification).toHaveBeenCalledWith(expect.objectContaining({
      userId: subscriberId, title: "Drop is live", body: "Launch alert is out now.",
    }));
  });
  it("refuses manual announcements before release without consuming the broadcast claim", async () => {
    const response = await fetch(`${base}/api/drops/${dropId}/broadcast`, { method: "POST" });
    expect(response.status).toBe(400);
    const body = await response.json() as { error: string };
    expect(body.error).toBe("You can announce this drop once its release time arrives.");
    const claims = await db.select().from(dropBroadcasts).where(eq(dropBroadcasts.dropId, dropId));
    expect(claims).toHaveLength(0);
    const { deliverDropBroadcast } = await import("../../lib/dropBroadcast");
    await expect(deliverDropBroadcast(dropId, TEST_OWNER)).rejects.toThrow("release time");
  });
  it("only schedules the notification for the drop launch time", async () => {
    const inactive = await patchDrop({
      status: "closed",
      scheduledBroadcastAt: launchAt.toISOString(),
    });
    expect(inactive.status).toBe(400);
    expect(inactive.body.code).toBe("DROP_NOT_ACTIVE");

    const wrongTime = new Date(launchAt.getTime() + 60_000).toISOString();
    const rejected = await patchDrop({ scheduledBroadcastAt: wrongTime });
    expect(rejected.status).toBe(400);
    expect(rejected.body.code).toBe("SCHEDULE_MUST_MATCH_RELEASE");

    const scheduled = await patchDrop({ scheduledBroadcastAt: launchAt.toISOString() });
    expect(scheduled.status).toBe(200);
    expect(new Date(scheduled.body.scheduledBroadcastAt).getTime()).toBe(launchAt.getTime());
  });

  it("fires once when launch arrives, even when the worker runs again", async () => {
    const { runScheduledDropBroadcasts } = await import("../../jobs/scheduledDropBroadcasts");
    const afterLaunch = new Date(launchAt.getTime() + 1_000);

    await runScheduledDropBroadcasts(afterLaunch);
    await runScheduledDropBroadcasts(afterLaunch);

    const broadcasts = await db.select({ id: dropBroadcasts.id })
      .from(dropBroadcasts)
      .where(eq(dropBroadcasts.dropId, dropId));
    expect(broadcasts).toHaveLength(1);

    const [deliveredDrop] = await db.select({
      scheduledBroadcastAt: drops.scheduledBroadcastAt,
    }).from(drops).where(eq(drops.id, dropId)).limit(1);
    expect(deliveredDrop.scheduledBroadcastAt).toBeNull();
  });

  it("does not consume a broadcast while its seller is on vacation", async () => {
    const [drop] = await db.insert(drops).values({
      ownerId: TEST_OWNER, name: "Vacation Broadcast", type: "pre-order", status: "active",
      releaseAt: new Date(Date.now() - 1000), scheduledBroadcastAt: new Date(Date.now() - 1000),
    }).returning({ id: drops.id });
    testDropIds.push(drop.id);
    const { deliverDropBroadcast } = await import("../../lib/dropBroadcast");
    vacation.active = true;
    try {
      expect(await deliverDropBroadcast(drop.id, TEST_OWNER, { scheduledNow: new Date() })).toBeNull();
      expect(await db.select().from(dropBroadcasts).where(eq(dropBroadcasts.dropId, drop.id))).toHaveLength(0);
      const [pending] = await db.select().from(drops).where(eq(drops.id, drop.id));
      expect(pending.scheduledBroadcastAt).not.toBeNull();
    } finally {
      vacation.active = false;
    }
    expect(await deliverDropBroadcast(drop.id, TEST_OWNER, { scheduledNow: new Date() })).not.toBeNull();
  });

  it("rechecks active status at the claim boundary", async () => {
    const dueAt = new Date(Date.now() - 1_000);
    const [closedDrop] = await db.insert(drops).values({
      ownerId: TEST_OWNER,
      name: "Closed Scheduled Drop",
      type: "pre-order",
      status: "closed",
      releaseAt: dueAt,
      scheduledBroadcastAt: dueAt,
    }).returning({ id: drops.id });
    testDropIds.push(closedDrop.id);

    const { deliverDropBroadcast } = await import("../../lib/dropBroadcast");
    const result = await deliverDropBroadcast(closedDrop.id, TEST_OWNER, {
      scheduledNow: new Date(),
    });
    expect(result).toBeNull();

    const claims = await db.select({ id: dropBroadcasts.id })
      .from(dropBroadcasts)
      .where(eq(dropBroadcasts.dropId, closedDrop.id));
    expect(claims).toHaveLength(0);
  });

  it("lets only one manual or scheduled sender win a concurrent claim", async () => {
    const dueAt = new Date(Date.now() - 1_000);
    const [raceDrop] = await db.insert(drops).values({
      ownerId: TEST_OWNER,
      name: "Broadcast Race Drop",
      type: "pre-order",
      status: "active",
      releaseAt: dueAt,
      scheduledBroadcastAt: dueAt,
    }).returning({ id: drops.id });
    testDropIds.push(raceDrop.id);

    const { deliverDropBroadcast } = await import("../../lib/dropBroadcast");
    const results = await Promise.all([
      deliverDropBroadcast(raceDrop.id, TEST_OWNER),
      deliverDropBroadcast(raceDrop.id, TEST_OWNER, { scheduledNow: new Date() }),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);

    const claims = await db.select({ id: dropBroadcasts.id })
      .from(dropBroadcasts)
      .where(eq(dropBroadcasts.dropId, raceDrop.id));
    expect(claims).toHaveLength(1);
  });
});
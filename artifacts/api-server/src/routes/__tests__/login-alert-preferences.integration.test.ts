import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import crypto from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { db, users, userSettings } from "@workspace/db";
import { eq } from "drizzle-orm";
import { getLoginAlerts, resolveLoginAlerts } from "../../lib/security/loginAlertPreference";

vi.mock("../../middlewares/requireAuth", () => ({
  requireAuth: (req: any, _res: any, next: () => void) => { req.clerkUserId = USER; next(); },
}));
const USER = `login-prefs-${crypto.randomBytes(6).toString("hex")}`;
let server: Server;
let base: string;

async function call(path: string, method = "GET", body?: unknown) {
  const response = await fetch(`${base}${path}`, {
    method, headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json() as { settings: Record<string, unknown>; categories: Record<string, boolean> };
  expect(response.status, JSON.stringify(result)).toBe(200);
  return result;
}

beforeAll(async () => {
  await db.insert(users).values({ clerkId: USER, email: `${USER}@test.local`, name: "Test", username: USER, role: "buyer", accountType: "buyer" });
  const [{ default: settings }, { default: prefs }] = await Promise.all([import("../user-settings"), import("../notification-prefs")]);
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => { req.log = { error: (...args: unknown[]) => console.error(...args), warn: vi.fn() }; next(); });
  app.use("/settings", settings);
  app.use("/prefs", prefs);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
beforeEach(async () => {
  await db.delete(userSettings).where(eq(userSettings.userId, USER));
  await db.update(users).set({ notificationPreferences: {} }).where(eq(users.clerkId, USER));
});
afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.delete(userSettings).where(eq(userSettings.userId, USER));
  await db.delete(users).where(eq(users.clerkId, USER));
});

describe("one login-alert preference through both settings APIs", () => {
  it("preserves either historical opt-out", () => {
    expect(resolveLoginAlerts({ login_alerts: true }, { loginAlerts: false })).toBe(false);
    expect(resolveLoginAlerts({ login_alerts: false }, { loginAlerts: true })).toBe(false);
    expect(resolveLoginAlerts({}, {})).toBe(true);
  });
  it("reads a legacy opt-out as off in both screens, even after an unrelated notification edit", async () => {
    await db.insert(userSettings).values({ userId: USER, settings: { loginAlerts: false, captions: false } });
    expect((await call("/settings")).settings.loginAlerts).toBe(false);
    expect((await call("/prefs")).categories.login_alerts).toBe(false);
    expect((await call("/prefs", "PUT", { categories: { login_alerts: true } })).categories.login_alerts).toBe(true);
    expect((await call("/settings")).settings.loginAlerts).toBe(true);
    expect((await call("/settings")).settings.captions).toBe(false);
  });
  it("writes the account switch to the notification switch and delivery gate", async () => {
    await call("/settings", "PATCH", { loginAlerts: false });
    expect((await call("/prefs")).categories.login_alerts).toBe(false);
    expect(await getLoginAlerts(USER)).toBe(false);
    await call("/settings", "PATCH", { captions: true });
    expect(await getLoginAlerts(USER)).toBe(false);
    await call("/prefs", "PUT", { categories: { login_alerts: true } });
    expect((await call("/settings")).settings.loginAlerts).toBe(true);
    expect(await getLoginAlerts(USER)).toBe(true);
  });
  it("writes notification opt-outs to the account switch without losing other preferences", async () => {
    await db.update(users).set({ notificationPreferences: { saved_alerts: false } }).where(eq(users.clerkId, USER));
    await call("/prefs", "PUT", { categories: { login_alerts: false } });
    expect((await call("/settings")).settings.loginAlerts).toBe(false);
    await call("/prefs", "PUT", { categories: { saved_alerts: true } });
    expect((await call("/prefs")).categories.login_alerts).toBe(false);
    await call("/settings", "PATCH", { loginAlerts: true });
    expect((await call("/prefs")).categories).toMatchObject({ login_alerts: true, saved_alerts: true });
  });
});

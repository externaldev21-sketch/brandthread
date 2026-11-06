/**
 * Exercise the real response builders, not just toCSV. Only data sources and
 * unrelated authorization/delivery dependencies are mocked; no CSV code is.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

const state = vi.hoisted(() => ({
  subscribers: [] as Record<string, unknown>[],
  products: [] as Record<string, unknown>[],
  orderRows: [] as Record<string, unknown>[],
  analyticsRows: [] as Record<string, unknown>[],
  execute: vi.fn(),
}));

vi.mock("../../middlewares/requireAuth", () => ({
  requireAuth: (req: any, _res: unknown, next: () => void) => { req.clerkUserId = "csv-seller"; next(); },
  requirePlan: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../middlewares/requireRole", () => ({
  teamContext: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  requireRole: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  requirePermission: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../middlewares/featureGate", () => ({
  featureGate: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../middlewares/rateLimit", () => ({ consumeRateLimitBucket: vi.fn() }));
vi.mock("../../lib/customerPrivacySettings", () => ({
  DEFAULT_CUSTOMER_PRIVACY: { maskContactInExports: false },
  loadCustomerPrivacy: async () => ({ maskContactInExports: false }),
  maskExportRows: vi.fn(),
}));
vi.mock("../../lib/emailMarketing/allowance", () => ({
  checkMonthlyEmailAllowance: vi.fn(), monthlyAllowanceView: vi.fn(),
}));
vi.mock("../../lib/emailMarketing/audience", () => ({ countAudiences: vi.fn(), resolveAudience: vi.fn() }));
vi.mock("../../lib/emailMarketing/provider", () => ({ getEmailProvider: vi.fn(), isTrackingConfigured: vi.fn() }));
vi.mock("../../lib/emailMarketing/render", () => ({ renderCampaign: vi.fn() }));
vi.mock("../../lib/emailMarketing/tokens", () => ({ tokenSecret: vi.fn() }));
vi.mock("../../lib/emailMarketing/sender", () => ({
  dailySendCap: vi.fn(), enqueueCampaign: vi.fn(), loadRenderProducts: vi.fn(), loadSenderContext: vi.fn(),
  missingSenderFields: vi.fn(), processCampaign: vi.fn(), sentToday: vi.fn(),
}));
vi.mock("@workspace/db", () => {
  const table = () => new Proxy({}, { get: (_target, key) => String(key) });
  const products = table();
  const emailSubscribers = table();
  return {
    products, emailSubscribers, orders: table(), customers: table(), users: table(),
    sellerGoalTargets: table(), emailCampaigns: table(), emailSettings: table(),
    db: {
      execute: state.execute,
      select: () => {
        let source: unknown;
        const chain: any = {
          from: (t: unknown) => { source = t; return chain; },
          where: () => chain, orderBy: () => chain, limit: () => chain,
          then: (resolve: any, reject: any) => Promise.resolve(
            source === emailSubscribers ? state.subscribers : source === products ? state.products : [],
          ).then(resolve, reject),
        };
        return chain;
      },
    },
  };
});

import sellerExportRouter from "../seller-export";
import emailRouter from "../email-marketing";
import analyticsRouter from "../analytics-insights";

let server: Server;
let base: string;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => { req.log = { error: vi.fn(), warn: vi.fn() }; next(); });
  app.use("/seller/export", sellerExportRouter);
  app.use("/marketing/email", emailRouter);
  app.use("/analytics/insights", analyticsRouter);
  await new Promise<void>(resolve => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));
beforeEach(() => {
  state.subscribers = [];
  state.products = [];
  state.orderRows = [];
  state.analyticsRows = [];
  state.execute.mockReset();
  // buildExportTables executes orders, then analytics for these sections.
  state.execute.mockImplementationOnce(async () => ({ rows: state.orderRows }))
    .mockImplementationOnce(async () => ({ rows: state.analyticsRows }));
});

function post(path: string, body: unknown) {
  return fetch(`${base}${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
}

describe.each(["=", "+", "-", "@", "\t", "\r"])("actual CSV export paths for prefix %j", prefix => {
  const value = `${prefix}payload,"quoted"\nnext\rline`;
  const encoded = `"'${prefix}payload,""quoted""\nnext\rline"`;

  it("protects dynamic seller-export headers as well as product values", async () => {
    state.products = [{ [value]: value, ordinary: 'say "hi",\nnext\rline' }];
    const res = await post("/seller/export", { format: "csv", include: ["products"] });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="brandthread-export-\d+\.csv"$/);
    const csv = await res.text();
    expect(csv).toMatch(/^Brandthread Data Export — \d{4}-\d{2}-\d{2}T/);
    expect(csv).toContain(`\n\n=== PRODUCTS (1 rows) ===\n${encoded},ordinary\n${encoded},"say ""hi"",\nnext\rline"\n\n`);
  });

  it("protects audience email and source without breaking dates or the download header", async () => {
    state.subscribers = [{
      email: value, status: "subscribed", source: value,
      subscribed_at: null, joined_at: new Date("2026-08-01T00:00:00.000Z"),
    }];
    const res = await fetch(`${base}/marketing/email/audience/export`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="email-subscribers-\d{4}-\d{2}-\d{2}\.csv"$/);
    expect(await res.text()).toBe(
      `email,status,source,subscribed_at,joined_at\n${encoded},subscribed,${encoded},,2026-08-01T00:00:00.000Z`,
    );
  });

  it("protects analytics order cells after replacing field names with display headers", async () => {
    state.orderRows = [{
      order_number: value, created_at: "2026-08-01T00:00:00.000Z", status: "paid", paid_at: "2026-08-01",
      units: 2, subtotal_cents: 12345, shipping_cents: 100, tax_cents: 5,
      discount_amount_cents: 50, total_cents: 12400, refunded_cents: 0,
      discount_code: value, source_post_id: null, country: "US", region: value,
    }];
    state.analyticsRows = [{
      bucket: "2026-08-01T00:00:00.000Z", visits: 3, product_views: 2, orders: 1,
      revenue_cents: 12400, net_cents: -5, followers: 0,
    }];
    const res = await post("/analytics/insights/export", {
      format: "csv", range: "today", sections: ["orders", "analytics"], tz: 0,
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { data: string; filename: string; mimeType: string; encoding: string };
    expect(body).toMatchObject({ mimeType: "text/csv", encoding: "utf8" });
    expect(body.filename).toMatch(/^brandthread-analytics-today-\d{4}-\d{2}-\d{2}\.csv$/);
    expect(body.data).toContain(
      `Orders\nOrder,Date,Status,Paid,Units,Subtotal,Shipping,Tax,Discount,Total,Refunded,Discount code,Channel,Country,Region\n${encoded},2026-08-01T00:00:00.000Z,paid,yes,2,123.45,1.00,0.05,0.50,124.00,0.00,${encoded},store,US,${encoded}\n`,
    );
    expect(body.data).toContain(
      "Period start,Visits,Product views,Orders,Revenue,Net revenue,New followers\n2026-08-01T00:00:00.000Z,3,2,1,124.00,'-0.05,0\n",
    );
    expect(state.execute).toHaveBeenCalledTimes(2);
  });
});

it("exports an empty audience as the unchanged header-only CSV", async () => {
  const res = await fetch(`${base}/marketing/email/audience/export`);
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("email,status,source,subscribed_at,joined_at");
});

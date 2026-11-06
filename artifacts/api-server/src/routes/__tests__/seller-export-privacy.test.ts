/**
 * HTTP regressions for downloaded files. Keep customerPrivacySettings and the
 * route's response builders real; only database and auth boundaries are mocked.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express, { type RequestHandler } from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PgDialect } from "drizzle-orm/pg-core";

const state = vi.hoisted(() => ({
  execute: vi.fn(),
  error: vi.fn(),
  selected: [] as string[],
  rows: {} as Record<string, Record<string, unknown>[]>,
}));

vi.mock("@workspace/db", () => {
  const products = { ownerId: "products.ownerId", createdAt: "products.createdAt" };
  const orders = { ownerId: "orders.ownerId", createdAt: "orders.createdAt" };
  const customers = { ownerId: "customers.ownerId", createdAt: "customers.createdAt" };
  const tables = new Map<unknown, string>([
    [products, "products"], [orders, "orders"], [customers, "customers"],
  ]);
  return {
    products, orders, customers,
    db: {
      execute: state.execute,
      select: () => {
        let category: string;
        const chain = {
          from: (table: unknown) => {
            category = tables.get(table)!;
            state.selected.push(category);
            return chain;
          },
          where: () => chain,
          orderBy: () => chain,
          limit: () => chain,
          then: (resolve: (rows: Record<string, unknown>[]) => unknown) =>
            Promise.resolve(state.rows[category]).then(resolve),
        };
        return chain;
      },
    },
  };
});
vi.mock("../../middlewares/requireAuth", () => ({
  requireAuth: ((req, _res, next) => {
    (req as any).clerkUserId = "export-privacy-owner";
    next();
  }) satisfies RequestHandler,
}));
vi.mock("../../middlewares/requireRole", () => ({
  teamContext: () => ((_req, _res, next) => next()) satisfies RequestHandler,
  requireRole: () => ((_req, _res, next) => next()) satisfies RequestHandler,
}));

import sellerExportRouter from "../seller-export";

const fixtures = {
  products: [
    { id: "product-1", name: 'Shirt, "limited"\nsecond line', priceCents: 2500 },
  ],
  customers: [
    {
      id: "customer-1", name: "Buyer One",
      email: 'customer,"private"\nmail@example.test',
      phone: '+1555,"private"\r\n123',
      address: { street: '12 "Private", Lane\nUnit 4', city: "Customer City" },
      totalOrders: 2,
    },
    { id: "customer-2", name: "Buyer Two", email: null, phone: null, address: null, totalOrders: 0 },
  ],
  orders: [
    {
      id: "order-1", customerName: "Guest Buyer",
      guestEmail: 'guest,"private"\r\nmail@example.test',
      shippingAddress: { street: '34 "Private", Road\nFloor 2', city: "Shipping City" },
      totalCents: 5100, status: "paid",
    },
    { id: "order-2", customerName: "Buyer Two", guestEmail: null, shippingAddress: null, totalCents: 2500, status: "shipped" },
  ],
};
const maskedFixtures = {
  products: fixtures.products,
  customers: [
    { id: "customer-1", name: "Buyer One", totalOrders: 2 },
    { id: "customer-2", name: "Buyer Two", totalOrders: 0 },
  ],
  orders: [
    { id: "order-1", customerName: "Guest Buyer", totalCents: 5100, status: "paid" },
    { id: "order-2", customerName: "Buyer Two", totalCents: 2500, status: "shipped" },
  ],
};
const categories = ["products", "orders", "customers"] as const;
type Category = typeof categories[number];
const selections: Category[][] = [["customers"], ["orders"], [...categories]];

let server: Server;
let base: string;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.log = { error: state.error } as unknown as typeof req.log;
    next();
  });
  app.use("/api/seller/export", sellerExportRouter);
  await new Promise<void>((resolve, reject) => {
    server = app.listen(0, "127.0.0.1", err => err ? reject(err) : resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve, reject) => {
  server.close(err => err ? reject(err) : resolve());
}));
beforeEach(() => {
  state.execute.mockReset();
  state.error.mockReset();
  state.selected = [];
  state.rows = structuredClone(fixtures);
});

function download(format: string, include: readonly Category[]) {
  return fetch(`${base}/api/seller/export`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ format, include }),
  });
}

// Independent CSV reader: assertions inspect decoded cells, not substrings
// that could miss quotes, embedded newlines or accidentally shifted columns.
function readCSV(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < csv.length; i++) {
    const char = csv[i];
    if (char === '"') {
      if (quoted && csv[i + 1] === '"') { cell += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && (char === "," || char === "\n")) {
      row.push(cell);
      cell = "";
      if (char === "\n") { rows.push(row); row = []; }
    } else cell += char;
  }
  expect(quoted, "unterminated CSV quote").toBe(false);
  row.push(cell);
  rows.push(row);
  return rows;
}

function expectPrivacyLookup() {
  expect(state.execute).toHaveBeenCalledTimes(1);
  const query = new PgDialect().sqlToQuery(state.execute.mock.calls[0][0]);
  expect(query.sql).toContain("settings->'customerPrivacy'");
  expect(query.sql).toContain("WHERE owner_id = $1");
  expect(query.params).toEqual(["export-privacy-owner"]);
}

describe.each(["json", "csv"] as const)("%s seller export contact privacy", format => {
  describe.each([true, false])("maskContactInExports=%s", masked => {
    it.each(selections.map(include => [include.join("+"), include] as const))(
      "downloads %s with the saved privacy setting and unchanged layout",
      async (_label, include) => {
        state.execute.mockResolvedValue({ rows: [{ cp: { maskContactInExports: masked } }] });
        const res = await download(format, include);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain(format === "csv" ? "text/csv" : "application/json");
        expect(res.headers.get("content-disposition")).toMatch(
          new RegExp(`^attachment; filename="brandthread-export-\\d+\\.${format}"$`),
        );
        const text = await res.text();
        const expected = masked ? maskedFixtures : fixtures;
        if (format === "json") {
          const body = JSON.parse(text);
          expect(body.exportedAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
          expect(body).toEqual({
            exportedAt: body.exportedAt,
            counts: Object.fromEntries(categories.map(key => [key, include.includes(key) ? expected[key].length : 0])),
            ...Object.fromEntries(categories.filter(key => include.includes(key)).map(key => [key, expected[key]])),
          });
        } else {
          expect(text).toMatch(/^Brandthread Data Export — \d{4}-\d{2}-\d{2}T[^\n]+Z\n\n/);
          const sections = text.replace(/^Brandthread Data Export — [^\n]+\n\n/, "").split(/(?==== [A-Z]+ \()/);
          expect(sections).toHaveLength(include.length);
          for (const [index, key] of categories.filter(key => include.includes(key)).entries()) {
            const rows = expected[key];
            const heading = `=== ${key.toUpperCase()} (${rows.length} rows) ===\n`;
            expect(sections[index].startsWith(heading)).toBe(true);
            expect(sections[index].endsWith("\n\n")).toBe(true);
            const records = readCSV(sections[index].slice(heading.length, -2));
            const fields = Object.keys(rows[0]);
            expect(records).toEqual([
              fields,
              ...rows.map(row => fields.map(field => {
                const value = (row as Record<string, unknown>)[field];
                if (value == null) return "";
                if (typeof value === "object") return JSON.stringify(value);
                // The existing CSV formula protection also applies to phones.
                return typeof value === "string" && value.startsWith("+") ? `'${value}` : String(value);
              })),
            ]);
          }
        }
        if (masked) {
          for (const privateMarker of ["private", "Private", "Customer City", "Shipping City", "example.test", "+1555"]) {
            expect(text).not.toContain(privateMarker);
          }
        }
        expectPrivacyLookup();
        expect(state.selected).toEqual(categories.filter(key => include.includes(key)));
        // Masking a download must not mutate persisted/source contact data.
        expect(state.rows).toEqual(fixtures);
      },
    );
  });

  it.each(selections.map(include => [include.join("+"), include] as const))(
    "fails closed for %s when privacy settings cannot be read",
    async (_label, include) => {
      const failure = new Error("privacy database unavailable");
      state.execute.mockRejectedValue(failure);
      const res = await download(format, include);
      expect(res.status).toBe(500);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(res.headers.get("content-disposition")).toBeNull();
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ error: "Couldn't load your customer privacy settings. Try again." });
      expect(text).not.toMatch(/private|Private|example\.test|Buyer|customer-1|order-1|Brandthread Data Export|exportedAt/);
      expect(state.error).toHaveBeenCalledWith({ err: failure }, "Failed to load customer privacy settings for export");
      expectPrivacyLookup();
    },
  );
});

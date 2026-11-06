/**
 * Seller data export — generates a downloadable JSON or CSV snapshot.
 * POST /api/seller/export  { format: 'json'|'csv', include: ['products','orders','customers'] }
 */
import { Router } from "express";
import { db, products, orders, customers } from "@workspace/db";
import { eq, desc } from "drizzle-orm";
import { requireAuth } from "../middlewares/requireAuth";
import { requireRole, teamContext } from "../middlewares/requireRole";
import { DEFAULT_CUSTOMER_PRIVACY, loadCustomerPrivacy, maskExportRows } from "../lib/customerPrivacySettings";

const router = Router();
router.use(requireAuth);
router.use(teamContext());

export function toCSV(rows: Record<string, unknown>[], fields: string[]): string {
  const escape = (v: unknown): string => {
    if (v === null || v === undefined) return "";
    const raw = typeof v === "object" ? JSON.stringify(v) : String(v);
    const s = /^[=+\-@\t\r]/.test(raw) || /^\s*[=+\-@]/.test(raw) ? `'${raw}` : raw;
    return s.includes(",") || s.includes('"') || s.includes("\n") || s.includes("\r")
      ? `"${s.replace(/"/g, '""')}"`
      : s;
  };
  const header = fields.map(escape).join(",");
  const lines = rows.map((row) => fields.map((f) => escape(row[f])).join(","));
  return [header, ...lines].join("\n");
}

router.post("/", requireRole("owner"), async (req, res) => {
  const ownerId = (req as any).clerkUserId as string;
  const {
    format = "json",
    include = ["products", "orders", "customers"],
  }: {
    format?: "json" | "csv";
    include?: ("products" | "orders" | "customers")[];
  } = req.body ?? {};
  const allowed = new Set(["products", "orders", "customers"]);
  if (!["json", "csv"].includes(format) || !Array.isArray(include) || include.length === 0 || include.some((key) => !allowed.has(key))) {
    res.status(400).json({ error: "Choose a valid format and at least one export category" });
    return;
  }

  const result: Record<string, unknown[]> = {};

  if (include.includes("products")) {
    result.products = await db
      .select()
      .from(products)
      .where(eq(products.ownerId, ownerId))
      .orderBy(desc(products.createdAt));
  }
  if (include.includes("orders")) {
    result.orders = await db
      .select()
      .from(orders)
      .where(eq(orders.ownerId, ownerId))
      .orderBy(desc(orders.createdAt))
      .limit(5000);
  }
  if (include.includes("customers")) {
    result.customers = await db
      .select()
      .from(customers)
      .where(eq(customers.ownerId, ownerId))
      .orderBy(desc(customers.createdAt));
  }

  // Customer privacy → "Hide contact details in exports".
  let privacy = DEFAULT_CUSTOMER_PRIVACY;
  try {
    privacy = await loadCustomerPrivacy(ownerId);
  } catch (err) {
    req.log.error({ err }, "Failed to load customer privacy settings for export");
    res.status(500).json({ error: "Couldn't load your customer privacy settings. Try again." });
    return;
  }
  if (privacy.maskContactInExports) {
    if (result.customers) result.customers = maskExportRows("customers", result.customers as Record<string, unknown>[]);
    if (result.orders) result.orders = maskExportRows("orders", result.orders as Record<string, unknown>[]);
  }

  const ts = Date.now();

  if (format === "csv") {
    let csv = `Brandthread Data Export — ${new Date().toISOString()}\n\n`;
    for (const [key, rows] of Object.entries(result)) {
      if (!Array.isArray(rows) || rows.length === 0) continue;
      const fields = Object.keys(rows[0] as Record<string, unknown>);
      csv += `=== ${key.toUpperCase()} (${rows.length} rows) ===\n`;
      csv += toCSV(rows as Record<string, unknown>[], fields) + "\n\n";
    }
    res.setHeader("Content-Type", "text/csv");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="brandthread-export-${ts}.csv"`
    );
    res.send(csv);
    return;
  }

  res.setHeader("Content-Type", "application/json");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="brandthread-export-${ts}.json"`
  );
  res.json({
    exportedAt: new Date().toISOString(),
    counts: {
      products: result.products?.length ?? 0,
      orders: result.orders?.length ?? 0,
      customers: result.customers?.length ?? 0,
    },
    ...result,
  });
});

export default router;

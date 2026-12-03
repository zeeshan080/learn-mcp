/**
 * The inventory dashboard (core: screens chosen from intent), as in step 19.
 *
 * The MODEL chooses which panels to show for the question ("how's the stockroom?", "what's
 * overdue?", "what sells fastest?"), from a fixed library with fixed options (enums, strict
 * input). The SERVER fills each panel with the caller's company's live data, in one
 * row-level-secured transaction. The model never writes HTML or SQL and never names a company.
 */
import { z } from "zod";
import type { Db } from "./db";
import { stockLevels } from "./inventory";
import type { TenantContext } from "./tenant";
import { forTenant } from "./tenant-db";

export const PERIODS = { last_7_days: 7, last_30_days: 30, last_90_days: 90 } as const;
export const KPIS = ["stock_value", "products", "low_stock", "out_of_stock", "open_po_value", "pending_approvals", "overdue_deliveries", "units_sold"] as const;
export const CHARTS = ["sales_by_week", "receipts_by_week", "top_sellers", "stock_value_by_supplier"] as const;
export const TABLES = ["low_stock", "pending_approvals", "overdue_deliveries", "top_sellers", "recent_movements"] as const;

export const panelInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("kpis"), metrics: z.array(z.enum(KPIS)).min(1).max(6).describe("Headline numbers, as cards.") }).strict(),
  z.object({ kind: z.literal("chart"), show: z.enum(CHARTS).describe("sales_by_week / receipts_by_week: units per week; top_sellers: units sold per product; stock_value_by_supplier: what the stock on hand is worth, per usual supplier.") }).strict(),
  z.object({ kind: z.literal("table"), of: z.enum(TABLES).describe("low_stock: at or below reorder point; pending_approvals: POs waiting for a manager; overdue_deliveries: sent POs past their expected date; top_sellers; recent_movements."), limit: z.number().int().min(3).max(15).default(8) }).strict(),
]);
export type PanelInput = z.infer<typeof panelInput>;

type Format = "text" | "money" | "number" | "percent";
export type Panel =
  | { kind: "kpis"; items: { label: string; value: number; format: Format; note?: string }[] }
  | { kind: "chart"; title: string; format: Format; shape: "bars" | "columns"; points: { key: string; value: number }[] }
  | { kind: "table"; title: string; columns: { key: string; label: string; format: Format }[]; rows: Record<string, string | number | null>[] };

const LABEL: Record<(typeof KPIS)[number], [string, Format]> = {
  stock_value: ["Stock value", "money"],
  products: ["Products", "number"],
  low_stock: ["Low stock", "number"],
  out_of_stock: ["Out of stock", "number"],
  open_po_value: ["On order (value)", "money"],
  pending_approvals: ["Waiting for approval", "number"],
  overdue_deliveries: ["Overdue deliveries", "number"],
  units_sold: ["Units sold", "number"],
};
const round2 = (n: number) => Math.round(n * 100) / 100;

export async function buildDashboard(ctx: TenantContext, input: { title?: string; period: keyof typeof PERIODS; panels: PanelInput[] }) {
  const days = PERIODS[input.period];
  const panels = await forTenant(ctx, async (db) => {
    const levels = (await stockLevels(db, { orgId: ctx.orgId, limit: 1000 })).items;
    const orders = await openOrders(db, ctx.orgId);
    const out: Panel[] = [];
    for (const panel of input.panels) {
      if (panel.kind === "kpis") {
        const sold = await unitsSold(db, ctx.orgId, days);
        const value: Record<(typeof KPIS)[number], number> = {
          stock_value: round2(levels.reduce((s, r) => s + Math.max(0, r.on_hand) * r.unit_cost, 0)),
          products: levels.length,
          low_stock: levels.filter((r) => r.status === "low").length,
          out_of_stock: levels.filter((r) => r.status === "out").length,
          open_po_value: round2(orders.reduce((s, o) => s + o.outstanding_value, 0)),
          pending_approvals: orders.filter((o) => o.status === "pending_approval").length,
          overdue_deliveries: orders.filter((o) => o.overdue).length,
          units_sold: sold,
        };
        out.push({ kind: "kpis", items: panel.metrics.map((m) => ({ label: LABEL[m][0], value: value[m], format: LABEL[m][1], note: m === "units_sold" ? `last ${days} days` : undefined })) });
      } else if (panel.kind === "chart") {
        out.push(await chart(db, ctx.orgId, panel.show, days, levels));
      } else {
        out.push(await table(db, ctx.orgId, panel.of, panel.limit, days, levels, orders));
      }
    }
    return out;
  });
  return { title: input.title?.trim() || "Stockroom overview", period: input.period, days, panels };
}

async function openOrders(db: Db, orgId: string) {
  const { rows } = await db.query<{ po_number: number; status: string; supplier: string; expected_on: string | null; outstanding_value: number; overdue: boolean; created_at: string }>(
    `SELECT po.po_number, po.status, s.name AS supplier, to_char(po.expected_on, 'YYYY-MM-DD') AS expected_on, to_char(po.created_at, 'YYYY-MM-DD') AS created_at,
            coalesce((SELECT sum((l.qty_ordered - l.qty_received) * l.unit_cost) FROM po_lines l WHERE l.org_id = po.org_id AND l.po_id = po.po_id), 0)::float8 AS outstanding_value,
            (po.status = 'sent' AND po.expected_on < current_date) AS overdue
       FROM purchase_orders po JOIN suppliers s ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
      WHERE po.org_id = $1 AND po.status IN ('pending_approval', 'approved', 'sent')
      ORDER BY po.po_number`,
    [orgId],
  );
  return rows;
}

async function unitsSold(db: Db, orgId: string, days: number): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    "SELECT coalesce(-sum(qty), 0)::int AS n FROM stock_movements WHERE org_id = $1 AND kind = 'sale' AND created_at >= now() - make_interval(days => $2)",
    [orgId, days],
  );
  return rows[0]!.n;
}

async function topSellers(db: Db, orgId: string, days: number, limit: number) {
  const { rows } = await db.query<{ sku: string; product: string; units: number }>(
    `SELECT p.sku, p.name AS product, (-sum(m.qty))::int AS units
       FROM stock_movements m JOIN products p ON p.org_id = m.org_id AND p.product_id = m.product_id
      WHERE m.org_id = $1 AND m.kind = 'sale' AND m.created_at >= now() - make_interval(days => $2)
      GROUP BY p.sku, p.name ORDER BY units DESC, p.name LIMIT $3`,
    [orgId, days, limit],
  );
  return rows;
}

async function chart(db: Db, orgId: string, show: (typeof CHARTS)[number], days: number, levels: { supplier: string | null; on_hand: number; unit_cost: number }[]): Promise<Panel> {
  if (show === "top_sellers") {
    const rows = await topSellers(db, orgId, days, 10);
    return { kind: "chart", title: `Top sellers, last ${days} days (units)`, format: "number", shape: "bars", points: rows.map((r) => ({ key: r.product, value: r.units })) };
  }
  if (show === "stock_value_by_supplier") {
    const by = new Map<string, number>();
    for (const r of levels) by.set(r.supplier ?? "(no supplier)", (by.get(r.supplier ?? "(no supplier)") ?? 0) + Math.max(0, r.on_hand) * r.unit_cost);
    const points = [...by].map(([key, value]) => ({ key, value: round2(value) })).sort((a, b) => b.value - a.value);
    return { kind: "chart", title: "Stock value by supplier", format: "money", shape: "bars", points };
  }
  const kind = show === "sales_by_week" ? "sale" : "receipt";
  const { rows } = await db.query<{ key: string; value: number }>(
    `SELECT to_char(date_trunc('week', created_at), 'YYYY-MM-DD') AS key, abs(sum(qty))::int AS value
       FROM stock_movements WHERE org_id = $1 AND kind = $2 AND created_at >= now() - make_interval(days => $3)
      GROUP BY 1 ORDER BY 1`,
    [orgId, kind, days],
  );
  return { kind: "chart", title: `${kind === "sale" ? "Units sold" : "Units received"} per week, last ${days} days`, format: "number", shape: "columns", points: rows };
}

async function table(
  db: Db,
  orgId: string,
  of: (typeof TABLES)[number],
  limit: number,
  days: number,
  levels: { sku: string; product: string; on_hand: number; on_order: number; reorder_point: number; status: string; supplier: string | null }[],
  orders: Awaited<ReturnType<typeof openOrders>>,
): Promise<Panel> {
  if (of === "low_stock") {
    return {
      kind: "table", title: "Low and out of stock",
      columns: [{ key: "product", label: "Product", format: "text" }, { key: "on_hand", label: "On hand", format: "number" }, { key: "reorder_point", label: "Reorder at", format: "number" }, { key: "on_order", label: "On order", format: "number" }],
      rows: levels.filter((r) => r.status !== "ok").slice(0, limit).map((r) => ({ product: r.product, on_hand: r.on_hand, reorder_point: r.reorder_point, on_order: r.on_order })),
    };
  }
  if (of === "pending_approvals" || of === "overdue_deliveries") {
    const pick = of === "pending_approvals" ? orders.filter((o) => o.status === "pending_approval") : orders.filter((o) => o.overdue);
    return {
      kind: "table", title: of === "pending_approvals" ? "Waiting for approval" : "Overdue deliveries",
      columns: [{ key: "po", label: "PO", format: "text" }, { key: "supplier", label: "Supplier", format: "text" }, { key: of === "pending_approvals" ? "created_at" : "expected_on", label: of === "pending_approvals" ? "Created" : "Expected", format: "text" }, { key: "value", label: "Value", format: "money" }],
      rows: pick.slice(0, limit).map((o) => ({ po: `PO-${o.po_number}`, supplier: o.supplier, created_at: o.created_at, expected_on: o.expected_on, value: round2(o.outstanding_value) })),
    };
  }
  if (of === "top_sellers") {
    const rows = await topSellers(db, orgId, days, limit);
    return { kind: "table", title: `Top sellers, last ${days} days`, columns: [{ key: "product", label: "Product", format: "text" }, { key: "units", label: "Units sold", format: "number" }], rows };
  }
  const { rows } = await db.query<{ at: string; product: string; kind: string; qty: number }>(
    `SELECT to_char(m.created_at, 'MM-DD HH24:MI') AS at, p.name AS product, m.kind, m.qty
       FROM stock_movements m JOIN products p ON p.org_id = m.org_id AND p.product_id = m.product_id
      WHERE m.org_id = $1 ORDER BY m.created_at DESC, m.movement_id DESC LIMIT $2`,
    [orgId, limit],
  );
  return { kind: "table", title: "Recent stock movements", columns: [{ key: "at", label: "When", format: "text" }, { key: "product", label: "Product", format: "text" }, { key: "kind", label: "Kind", format: "text" }, { key: "qty", label: "Qty", format: "number" }], rows };
}

/** The same numbers as text, for the model (and apps without widgets). */
export function dashboardText(d: Awaited<ReturnType<typeof buildDashboard>>): string {
  const lines = [`${d.title} (movements over the last ${d.days} days):`];
  for (const p of d.panels) {
    if (p.kind === "kpis") for (const k of p.items) lines.push(`- ${k.label}: ${k.value.toLocaleString("en-US")}${k.note ? ` (${k.note})` : ""}`);
    else if (p.kind === "chart") lines.push(`- ${p.title}: ${p.points.map((x) => `${x.key} ${x.value.toLocaleString("en-US")}`).join(", ") || "nothing yet"}`);
    else lines.push(`- ${p.title}: ${p.rows.map((r) => Object.values(r).filter((v) => v !== null).join(" ")).join("; ") || "none"}`);
  }
  return lines.join("\n");
}

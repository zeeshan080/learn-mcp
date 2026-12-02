/**
 * Step 19: the intent-driven sales dashboard (show_sales_dashboard).
 *
 * Generative UI with guard rails: the MODEL chooses the screen, from a fixed library of panels
 * (KPI cards, a chart, a table, live activity), with fixed options for each (an enum per
 * metric, grouping and table). The SERVER fills every panel with this company's live data, and
 * the dashboard widget draws them. The model never writes HTML or SQL, and no panel takes a
 * company or user ID: everything comes from the verified token (ctx).
 *
 * Where each panel's data comes from:
 *   kpis, chart, table  Neon (one row-level-secured transaction, forTenant)
 *   target_progress     the company playbook's monthly target (step 10), same transaction
 *   activity.draft      the user's own Durable Object (step 11)
 *   activity.imports    the caller's imports, fed by the queue (step 12)
 *   activity.reports    the company's report runs, driven by the Workflow (step 13)
 *   activity.events     the company's recent events (step 15)
 */
import { env } from "cloudflare:workers";
import { z } from "zod";
import type { Db } from "./db";
import { recentEvents } from "./events";
import { importStatus } from "./imports";
import { listOrders, OrderInputError } from "./orders";
import { getPlaybook } from "./playbook";
import type { TenantContext } from "./tenant";
import { forTenant } from "./tenant-db";
import { userState } from "./user-state";

// ---- The panel library: what the model may ask for ----

export const PERIODS = ["this_month", "last_month", "this_quarter", "last_quarter", "this_year", "last_year", "last_30_days", "last_90_days"] as const;
export const KPI_METRICS = ["revenue", "orders", "units", "average_order_value", "active_customers", "target_progress"] as const;
export const CHART_MEASURES = ["revenue", "orders", "units"] as const;
export const CHART_GROUPS = ["month", "week", "product", "customer"] as const;
export const TABLES = ["top_customers", "top_products", "slowing_products", "recent_orders"] as const;
export const ACTIVITY = ["draft", "imports", "reports", "events"] as const;

type Period = (typeof PERIODS)[number];
type Metric = (typeof KPI_METRICS)[number];
type Measure = (typeof CHART_MEASURES)[number];
type Group = (typeof CHART_GROUPS)[number];
type TableName = (typeof TABLES)[number];
type ActivityName = (typeof ACTIVITY)[number];

/** One panel request. A discriminated union: each kind has only its own, fixed options. */
export const panelInput = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("kpis"),
      metrics: z.array(z.enum(KPI_METRICS)).min(1).max(5).describe("Headline numbers, shown as cards with the change from the comparison period."),
    })
    .strict(),
  z
    .object({
      kind: z.literal("chart"),
      measure: z.enum(CHART_MEASURES).default("revenue"),
      by: z.enum(CHART_GROUPS).describe("month or week for a trend over time; product or customer for a ranking."),
      limit: z.number().int().min(3).max(15).default(10).describe("Bars to show for product or customer (ignored for month and week)."),
    })
    .strict(),
  z
    .object({
      kind: z.literal("table"),
      of: z.enum(TABLES).describe("top_customers / top_products: biggest by revenue with the change from the comparison period. slowing_products: the biggest drops. recent_orders: newest orders."),
      limit: z.number().int().min(3).max(15).default(5),
    })
    .strict(),
  z
    .object({
      kind: z.literal("activity"),
      show: z.array(z.enum(ACTIVITY)).min(1).max(4).describe("What's happening now: the user's draft order, their imports, the company's report runs, recent events."),
    })
    .strict(),
]);
export type PanelInput = z.infer<typeof panelInput>;

export interface DashboardInput {
  title?: string;
  period: Period;
  compare: boolean;
  customer?: string;
  product?: string;
  panels: PanelInput[];
}

// ---- Periods: always computed by the server, from today's date ----

export interface Range { label: string; from: string; to: string }

const iso = (d: Date) => d.toISOString().slice(0, 10);
const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d));
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** The date range for a period name, ending today at the latest. */
export function periodRange(period: Period, today = new Date()): Range {
  const y = today.getUTCFullYear();
  const m = today.getUTCMonth();
  const q = Math.floor(m / 3);
  switch (period) {
    case "this_month":
      return { label: `${MONTHS[m]} ${y} so far`, from: iso(utc(y, m, 1)), to: iso(today) };
    case "last_month": {
      const start = utc(y, m - 1, 1);
      return { label: `${MONTHS[start.getUTCMonth()]} ${start.getUTCFullYear()}`, from: iso(start), to: iso(utc(y, m, 0)) };
    }
    case "this_quarter":
      return { label: `Q${q + 1} ${y} so far`, from: iso(utc(y, q * 3, 1)), to: iso(today) };
    case "last_quarter": {
      const start = utc(y, (q - 1) * 3, 1);
      return { label: `Q${Math.floor(start.getUTCMonth() / 3) + 1} ${start.getUTCFullYear()}`, from: iso(start), to: iso(utc(y, q * 3, 0)) };
    }
    case "this_year":
      return { label: `${y} so far`, from: `${y}-01-01`, to: iso(today) };
    case "last_year":
      return { label: `${y - 1}`, from: `${y - 1}-01-01`, to: `${y - 1}-12-31` };
    case "last_30_days":
      return { label: "Last 30 days", from: iso(addDays(today, -29)), to: iso(today) };
    case "last_90_days":
      return { label: "Last 90 days", from: iso(addDays(today, -89)), to: iso(today) };
  }
}

/**
 * The period to compare with: the one before, of the same kind. A "so far" period is compared
 * with the same number of days at the start of the previous one, so a half month isn't
 * compared with a whole month.
 */
export function comparisonRange(period: Period, today = new Date()): Range {
  const current = periodRange(period, today);
  const from = new Date(`${current.from}T00:00:00Z`);
  const to = new Date(`${current.to}T00:00:00Z`);
  const days = Math.round((to.getTime() - from.getTime()) / 86_400_000);
  switch (period) {
    case "this_month":
    case "last_month": {
      const start = utc(from.getUTCFullYear(), from.getUTCMonth() - 1, 1);
      const end = period === "last_month" ? utc(from.getUTCFullYear(), from.getUTCMonth(), 0) : minDate(addDays(start, days), utc(from.getUTCFullYear(), from.getUTCMonth(), 0));
      return { label: period === "last_month" ? `${MONTHS[start.getUTCMonth()]} ${start.getUTCFullYear()}` : `same days of ${MONTHS[start.getUTCMonth()]}`, from: iso(start), to: iso(end) };
    }
    case "this_quarter":
    case "last_quarter": {
      const start = utc(from.getUTCFullYear(), from.getUTCMonth() - 3, 1);
      const end = period === "last_quarter" ? addDays(from, -1) : minDate(addDays(start, days), addDays(from, -1));
      const label = `Q${Math.floor(start.getUTCMonth() / 3) + 1} ${start.getUTCFullYear()}`;
      return { label: period === "last_quarter" ? label : `same days of ${label}`, from: iso(start), to: iso(end) };
    }
    case "this_year":
    case "last_year": {
      const start = utc(from.getUTCFullYear() - 1, 0, 1);
      const end = period === "last_year" ? utc(from.getUTCFullYear() - 1, 11, 31) : addDays(start, days);
      return { label: period === "last_year" ? `${start.getUTCFullYear()}` : `same days of ${start.getUTCFullYear()}`, from: iso(start), to: iso(end) };
    }
    case "last_30_days":
    case "last_90_days":
      return { label: `the ${days + 1} days before`, from: iso(addDays(from, -(days + 1))), to: iso(addDays(from, -1)) };
  }
}
const minDate = (a: Date, b: Date) => (a < b ? a : b);

// ---- Queries: every one filtered by org_id AND run under row-level security ----

interface Scope { orgId: string; from: string; to: string; customer: string | null; product: string | null }

/** The shared FROM/WHERE for sales lines in a period, optionally for one customer or product. */
const LINES = `
       FROM order_items i
       JOIN orders o    ON o.org_id = i.org_id AND o.order_id = i.order_id
       JOIN products p  ON p.org_id = i.org_id AND p.product_id = i.product_id
       JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      WHERE i.org_id = $1 AND o.order_date BETWEEN $2::date AND $3::date
        AND ($4::text IS NULL OR lower(c.name) = lower($4))
        AND ($5::text IS NULL OR lower(p.name) = lower($5))`;
const args = (s: Scope) => [s.orgId, s.from, s.to, s.customer, s.product];

interface Totals { revenue: number; orders: number; units: number; active_customers: number }

async function totals(db: Db, s: Scope): Promise<Totals> {
  const { rows } = await db.query<Totals>(
    `SELECT coalesce(sum(i.quantity * i.unit_price), 0)::float8 AS revenue,
            count(DISTINCT o.order_id)::int AS orders,
            coalesce(sum(i.quantity), 0)::int AS units,
            count(DISTINCT o.customer_id)::int AS active_customers ${LINES}`,
    args(s),
  );
  return rows[0]!;
}

/** The SQL for each grouping and measure comes from these fixed maps (enums), never from text. */
const GROUP_SQL: Record<Group, string> = {
  month: "to_char(o.order_date, 'YYYY-MM')",
  week: "to_char(date_trunc('week', o.order_date), 'YYYY-MM-DD')",
  product: "p.name",
  customer: "c.name",
};
const MEASURE_SQL: Record<Measure, string> = {
  revenue: "sum(i.quantity * i.unit_price)::float8",
  orders: "count(DISTINCT o.order_id)::float8",
  units: "sum(i.quantity)::float8",
};

async function grouped(db: Db, s: Scope, by: Group, measure: Measure, limit: number) {
  const timeline = by === "month" || by === "week";
  const { rows } = await db.query<{ key: string; value: number }>(
    `SELECT ${GROUP_SQL[by]} AS key, ${MEASURE_SQL[measure]} AS value ${LINES}
      GROUP BY 1 ORDER BY ${timeline ? "1" : "2 DESC, 1"} LIMIT $6`,
    [...args(s), timeline ? 60 : limit],
  );
  return rows.map((r) => ({ key: r.key, value: round(r.value) }));
}

/** Revenue per customer or product in two periods, for the ranking and "slowing" tables. */
async function compared(db: Db, s: Scope, prev: Range, by: "customer" | "product") {
  const { rows } = await db.query<{ name: string; current: number; previous: number }>(
    `SELECT ${GROUP_SQL[by]} AS name,
            coalesce(sum(i.quantity * i.unit_price) FILTER (WHERE o.order_date BETWEEN $2::date AND $3::date), 0)::float8 AS current,
            coalesce(sum(i.quantity * i.unit_price) FILTER (WHERE o.order_date BETWEEN $6::date AND $7::date), 0)::float8 AS previous
       FROM order_items i
       JOIN orders o    ON o.org_id = i.org_id AND o.order_id = i.order_id
       JOIN products p  ON p.org_id = i.org_id AND p.product_id = i.product_id
       JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      WHERE i.org_id = $1
        AND (o.order_date BETWEEN $2::date AND $3::date OR o.order_date BETWEEN $6::date AND $7::date)
        AND ($4::text IS NULL OR lower(c.name) = lower($4))
        AND ($5::text IS NULL OR lower(p.name) = lower($5))
      GROUP BY 1`,
    [...args(s), prev.from, prev.to],
  );
  return rows.map((r) => ({ name: r.name, current: round(r.current), previous: round(r.previous), change_pct: pct(r.current, r.previous) }));
}

/** The customer and product filters must name real ones: a typo gets a fixable error, not zeros. */
async function checkFilters(db: Db, orgId: string, customer: string | null, product: string | null) {
  if (customer) {
    const found = await db.query("SELECT 1 FROM customers WHERE org_id = $1 AND lower(name) = lower($2)", [orgId, customer]);
    if (!found.rows.length) {
      const known = await db.query<{ name: string }>("SELECT name FROM customers WHERE org_id = $1 ORDER BY name LIMIT 20", [orgId]);
      throw new OrderInputError(`No customer is called '${customer}'. Your customers are: ${known.rows.map((r) => r.name).join(", ")}.`);
    }
  }
  if (product) {
    const found = await db.query("SELECT 1 FROM products WHERE org_id = $1 AND lower(name) = lower($2)", [orgId, product]);
    if (!found.rows.length) {
      const known = await db.query<{ name: string }>("SELECT name FROM products WHERE org_id = $1 ORDER BY name LIMIT 20", [orgId]);
      throw new OrderInputError(`No product is called '${product}'. Your products are: ${known.rows.map((r) => r.name).join(", ")}.`);
    }
  }
}

const round = (n: number) => Math.round(n * 100) / 100;
const pct = (current: number, previous: number) => (previous > 0 ? Math.round(((current - previous) / previous) * 1000) / 10 : null);

// ---- What the widget receives ----

export interface Kpi { metric: Metric; label: string; value: number | null; format: "money" | "number" | "percent"; previous: number | null; change_pct: number | null; note?: string }
export type Panel =
  | { kind: "kpis"; items: Kpi[] }
  | { kind: "chart"; title: string; measure: Measure; by: Group; points: { key: string; value: number }[] }
  | { kind: "table"; title: string; of: TableName; columns: { key: string; label: string; format: "text" | "money" | "number" | "percent" }[]; rows: Record<string, string | number | null>[] }
  | { kind: "activity"; draft?: { customer: string | null; items: { product: string; quantity: number }[] } | null; imports?: { started_at: string; status: string; rows_done: number; total_rows: number; rows_failed: number }[]; reports?: { year: number; status: string; step: string; started: string }[]; events?: { name: string; at: string; summary: string }[] };

export interface Dashboard {
  title: string;
  period: Range;
  compared_to: Range | null;
  filters: { customer: string | null; product: string | null };
  panels: Panel[];
}

const KPI_LABEL: Record<Metric, string> = {
  revenue: "Revenue",
  orders: "Orders",
  units: "Units sold",
  average_order_value: "Average order",
  active_customers: "Active customers",
  target_progress: "Of sales target",
};

const TABLE_TITLE: Record<TableName, string> = {
  top_customers: "Top customers",
  top_products: "Top products",
  slowing_products: "Slowing products",
  recent_orders: "Recent orders",
};

/** Builds the whole dashboard: one database transaction for the data panels, then the live state. */
export async function buildDashboard(ctx: TenantContext, input: DashboardInput, today = new Date()): Promise<Dashboard> {
  const period = periodRange(input.period, today);
  const previous = input.compare ? comparisonRange(input.period, today) : null;
  const customer = input.customer?.trim() || null;
  const product = input.product?.trim() || null;
  const scope: Scope = { orgId: ctx.orgId, from: period.from, to: period.to, customer, product };

  const dataPanels = await forTenant(ctx, async (db) => {
    await checkFilters(db, ctx.orgId, customer, product);
    const out: (Panel | null)[] = [];
    let now: Totals | null = null;
    let before: Totals | null = null;
    for (const panel of input.panels) {
      if (panel.kind === "kpis") {
        now ??= await totals(db, scope);
        if (previous) before ??= await totals(db, { ...scope, from: previous.from, to: previous.to });
        const items: Kpi[] = [];
        for (const metric of panel.metrics) items.push(await kpi(db, ctx, metric, now, before, period, customer, product));
        out.push({ kind: "kpis", items });
      } else if (panel.kind === "chart") {
        out.push({ kind: "chart", title: `${cap(panel.measure)} by ${panel.by}`, measure: panel.measure, by: panel.by, points: await grouped(db, scope, panel.by, panel.measure, panel.limit) });
      } else if (panel.kind === "table") {
        out.push(await table(db, ctx, scope, previous ?? comparisonRange(input.period, today), panel.of, panel.limit));
      } else {
        out.push(null); // activity: filled below, outside the transaction
      }
    }
    return out;
  });

  const panels: Panel[] = [];
  for (let i = 0; i < input.panels.length; i++) {
    const request = input.panels[i]!;
    panels.push(request.kind === "activity" ? await activity(ctx, request.show) : dataPanels[i]!);
  }

  const subject = customer ?? product;
  return {
    title: input.title?.trim() || `${subject ? `${subject}: ` : ""}${period.label}`,
    period,
    compared_to: previous,
    filters: { customer, product },
    panels,
  };
}

async function kpi(db: Db, ctx: TenantContext, metric: Metric, now: Totals, before: Totals | null, period: Range, customer: string | null, product: string | null): Promise<Kpi> {
  const avg = (t: Totals) => (t.orders > 0 ? round(t.revenue / t.orders) : 0);
  const pick = (t: Totals) => (metric === "average_order_value" ? avg(t) : round(t[metric as keyof Totals]));
  if (metric !== "target_progress") {
    const value = pick(now);
    const prev = before ? pick(before) : null;
    return { metric, label: KPI_LABEL[metric], value, format: metric === "revenue" || metric === "average_order_value" ? "money" : "number", previous: prev, change_pct: prev === null ? null : pct(value, prev) };
  }
  // Progress against the company's own monthly target (playbook), pro-rated to the period's days.
  const playbook = await getPlaybook(db, ctx.orgId);
  if (!playbook.monthly_sales_target) return { metric, label: KPI_LABEL[metric], value: null, format: "percent", previous: null, change_pct: null, note: "No monthly target set in the company playbook." };
  if (customer || product) return { metric, label: KPI_LABEL[metric], value: null, format: "percent", previous: null, change_pct: null, note: "The target is for the whole company, not one customer or product." };
  const days = Math.round((Date.parse(period.to) - Date.parse(period.from)) / 86_400_000) + 1;
  const target = round((playbook.monthly_sales_target * 12 * days) / 365);
  return { metric, label: KPI_LABEL[metric], value: round((now.revenue / target) * 100), format: "percent", previous: null, change_pct: null, note: `${round(now.revenue).toLocaleString("en-US")} of a ${target.toLocaleString("en-US")} target for ${days} days` };
}

async function table(db: Db, ctx: TenantContext, scope: Scope, prev: Range, of: TableName, limit: number): Promise<Panel> {
  if (of === "recent_orders") {
    const page = await listOrders(db, { orgId: ctx.orgId, from: scope.from, to: scope.to, customer: scope.customer ?? undefined, product: scope.product ?? undefined, limit });
    return {
      kind: "table",
      title: TABLE_TITLE[of],
      of,
      columns: [
        { key: "order_ref", label: "Order", format: "text" },
        { key: "date", label: "Date", format: "text" },
        { key: "customer", label: "Customer", format: "text" },
        { key: "total", label: "Total", format: "money" },
      ],
      rows: page.orders.map((o) => ({ order_ref: o.order_ref, date: o.date, customer: o.customer, total: o.total })),
    };
  }
  const by = of === "top_customers" ? "customer" : "product";
  const all = await compared(db, scope, prev, by);
  const rows =
    of === "slowing_products"
      ? all.filter((r) => r.previous > 0 && r.current < r.previous).sort((a, b) => a.current - a.previous - (b.current - b.previous)).slice(0, limit)
      : all.filter((r) => r.current > 0).sort((a, b) => b.current - a.current).slice(0, limit);
  return {
    kind: "table",
    title: TABLE_TITLE[of],
    of,
    columns: [
      { key: "name", label: by === "customer" ? "Customer" : "Product", format: "text" },
      { key: "current", label: "Revenue", format: "money" },
      { key: "previous", label: "Before", format: "money" },
      { key: "change_pct", label: "Change", format: "percent" },
    ],
    rows,
  };
}

async function activity(ctx: TenantContext, show: ActivityName[]): Promise<Panel> {
  const panel: Extract<Panel, { kind: "activity" }> = { kind: "activity" };
  if (show.includes("draft")) {
    const draft = await userState(env, ctx).getDraft();
    panel.draft = draft ? { customer: draft.customer, items: draft.items } : null;
  }
  if (show.includes("imports") || show.includes("reports")) {
    await forTenant(ctx, async (db) => {
      if (show.includes("imports")) {
        panel.imports = (await importStatus(db, ctx)).slice(0, 3).map((i) => ({ started_at: i.started_at, status: i.finished ? i.status : "running", rows_done: i.rows_done, total_rows: i.total_rows, rows_failed: i.rows_failed }));
      }
      if (show.includes("reports")) {
        const { rows } = await db.query<{ year: number; status: string; current_step: string; created_at: Date }>(
          "SELECT year, status, current_step, created_at FROM reports WHERE org_id = $1 ORDER BY created_at DESC LIMIT 3",
          [ctx.orgId],
        );
        panel.reports = rows.map((r) => ({ year: r.year, status: r.status, step: r.current_step, started: r.created_at.toISOString() }));
      }
    });
  }
  if (show.includes("events")) {
    panel.events = (await recentEvents(ctx, undefined, 5)).map((e) => ({ name: e.name, at: e.timestamp, summary: eventSummary(e.data) }));
  }
  return panel;
}

/** A short, plain description of an event's data (its fields are our own, never free text). */
function eventSummary(data: unknown): string {
  if (!data || typeof data !== "object") return "";
  const d = data as Record<string, unknown>;
  // order.created: { order_ref, customer, total, date }; sales.threshold_reached: { month, total, threshold }
  const parts = [d.order_ref, d.month, d.customer, typeof d.total === "number" ? `total ${d.total.toLocaleString("en-US")}` : null];
  return parts.filter((p) => typeof p === "string" && p).join(" · ");
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The text part of the reply: the same numbers, so the model can talk about them (and apps without widgets show them). */
export function dashboardText(d: Dashboard): string {
  const lines = [`${d.title} (${d.period.from} to ${d.period.to})${d.compared_to ? `, compared with ${d.compared_to.label} (${d.compared_to.from} to ${d.compared_to.to})` : ""}:`];
  for (const p of d.panels) {
    if (p.kind === "kpis") {
      for (const k of p.items) lines.push(`- ${k.label}: ${k.value === null ? "n/a" : k.format === "percent" ? `${k.value}%` : k.value.toLocaleString("en-US")}${k.change_pct !== null ? ` (${k.change_pct > 0 ? "+" : ""}${k.change_pct}% vs before)` : ""}${k.note ? `; ${k.note}` : ""}`);
    } else if (p.kind === "chart") {
      lines.push(`- ${p.title}: ${p.points.map((x) => `${x.key} ${x.value.toLocaleString("en-US")}`).join(", ") || "no sales"}`);
    } else if (p.kind === "table") {
      lines.push(`- ${p.title}: ${p.rows.map((r) => Object.values(r).filter((v) => v !== null).join(" ")).join("; ") || "none"}`);
    } else {
      if (p.draft !== undefined) lines.push(`- Draft order: ${p.draft ? `${p.draft.customer ?? "no customer yet"}, ${p.draft.items.length} item(s)` : "none"}`);
      if (p.imports) lines.push(`- Imports: ${p.imports.map((i) => `${i.status} ${i.rows_done}/${i.total_rows}`).join("; ") || "none"}`);
      if (p.reports) lines.push(`- Report runs: ${p.reports.map((r) => `${r.year} ${r.status} (${r.step})`).join("; ") || "none"}`);
      if (p.events) lines.push(`- Recent events: ${p.events.map((e) => `${e.name} ${e.summary}`).join("; ") || "none"}`);
    }
  }
  return lines.join("\n");
}

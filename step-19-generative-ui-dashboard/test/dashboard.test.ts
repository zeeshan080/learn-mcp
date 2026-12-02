/**
 * Step 19: the intent-driven dashboard (show_sales_dashboard, src/dashboard.ts).
 * Periods, the panel library, agreement with the other tools, input limits and tenant isolation.
 */
import { describe, expect, it } from "vitest";
import { comparisonRange, periodRange } from "../src/dashboard";
import { addUser, callTool, rpc } from "./helpers";

const TODAY = new Date("2026-12-02T10:00:00Z");
type Kpi = { metric: string; value: number | null; previous: number | null; change_pct: number | null; note?: string };
type Panel = { kind: string; items?: Kpi[]; points?: { key: string; value: number }[]; rows?: Record<string, unknown>[]; columns?: unknown[] } & Record<string, unknown>;
const kpi = (panels: Panel[], metric: string) => panels.find((p) => p.kind === "kpis")!.items!.find((k) => k.metric === metric)!;

describe("periods are computed by the server from today's date", () => {
  it("names each period and its comparison, never comparing a part period with a whole one", () => {
    expect(periodRange("this_month", TODAY)).toEqual({ label: "December 2026 so far", from: "2026-12-01", to: "2026-12-02" });
    expect(comparisonRange("this_month", TODAY)).toMatchObject({ from: "2026-11-01", to: "2026-11-02" });
    expect(periodRange("last_month", TODAY)).toEqual({ label: "November 2026", from: "2026-11-01", to: "2026-11-30" });
    expect(comparisonRange("last_month", TODAY)).toEqual({ label: "October 2026", from: "2026-10-01", to: "2026-10-31" });
    expect(periodRange("last_quarter", TODAY)).toEqual({ label: "Q3 2026", from: "2026-07-01", to: "2026-09-30" });
    expect(comparisonRange("last_quarter", TODAY)).toEqual({ label: "Q2 2026", from: "2026-04-01", to: "2026-06-30" });
    expect(periodRange("this_quarter", TODAY)).toMatchObject({ from: "2026-10-01", to: "2026-12-02" });
    // Oct 1 to Dec 2 is 63 days; the same 63 days of Q3 end on Sep 1.
    expect(comparisonRange("this_quarter", TODAY)).toMatchObject({ from: "2026-07-01", to: "2026-09-01" });
    expect(periodRange("this_year", TODAY)).toMatchObject({ from: "2026-01-01", to: "2026-12-02" });
    expect(comparisonRange("this_year", TODAY)).toMatchObject({ from: "2025-01-01", to: "2025-12-02" });
    expect(periodRange("last_30_days", TODAY)).toMatchObject({ from: "2026-11-03", to: "2026-12-02" });
    expect(comparisonRange("last_30_days", TODAY)).toMatchObject({ from: "2026-10-04", to: "2026-11-02" });
  });

  it("handles January (last month is December of the year before)", () => {
    const jan = new Date("2027-01-15T00:00:00Z");
    expect(periodRange("last_month", jan)).toMatchObject({ from: "2026-12-01", to: "2026-12-31" });
    expect(periodRange("last_quarter", jan)).toMatchObject({ label: "Q4 2026", from: "2026-10-01", to: "2026-12-31" });
  });
});

describe("show_sales_dashboard", () => {
  it("fills each requested panel, in order, with live data, and opens the dashboard widget", async () => {
    const user = await addUser("Manager", "test-a", "member");
    const result = await callTool(
      "show_sales_dashboard",
      {
        period: "this_year",
        panels: [
          { kind: "kpis", metrics: ["revenue", "orders", "average_order_value", "active_customers"] },
          { kind: "chart", by: "month" },
          { kind: "table", of: "top_customers", limit: 3 },
          { kind: "activity", show: ["draft", "imports", "reports", "events"] },
        ],
      },
      user,
    );
    expect(result.isError).toBeFalsy();
    const d = result.structuredContent;
    expect(d.panels.map((p: Panel) => p.kind)).toEqual(["kpis", "chart", "table", "activity"]);
    const revenue = kpi(d.panels, "revenue");
    expect(revenue.value).toBeGreaterThan(0);
    expect(kpi(d.panels, "average_order_value").value).toBeCloseTo(revenue.value! / kpi(d.panels, "orders").value!, 0);
    expect(d.compared_to).toMatchObject({ from: `${new Date().getUTCFullYear() - 1}-01-01` });
    expect(d.panels[2].rows).toHaveLength(3);
    // The draft and imports are this user's own (a new user has none); report runs are the
    // company's, so other tests' runs may show.
    expect(d.panels[3]).toMatchObject({ kind: "activity", draft: null, imports: [] });
    expect(Array.isArray(d.panels[3].reports)).toBe(true);
    // The text part carries the same numbers for the model (and for apps without widgets).
    expect(result.content[0]!.text).toContain("Revenue:");

    const { result: list } = await rpc("tools/list", {}, undefined, user);
    expect(list.tools.find((t: { name: string }) => t.name === "show_sales_dashboard")._meta.ui.resourceUri).toBe("ui://stockroom/dashboard.html");
  });

  it("agrees with get_sales_summary: the year's revenue and the monthly chart are the same numbers", async () => {
    const user = await addUser("Checker", "test-a", "member");
    const { from, to } = periodRange("this_year");
    const dash = (await callTool("show_sales_dashboard", { period: "this_year", compare: false, panels: [{ kind: "kpis", metrics: ["revenue"] }, { kind: "chart", by: "month" }] }, user)).structuredContent;
    const summary = (await callTool("get_sales_summary", { group_by: "month", from, to, limit: 24 }, user)).structuredContent;
    expect(kpi(dash.panels, "revenue").value).toBeCloseTo(summary.shown_revenue, 2);
    expect(dash.panels[1].points).toEqual(summary.rows.map((r: { key: string; revenue: number }) => ({ key: r.key, value: r.revenue })));
    expect(dash.compared_to).toBeNull();
  });

  it("narrows to one customer, and refuses a customer that isn't one of yours with a fixable error", async () => {
    const user = await addUser("Focus", "test-a", "member");
    const one = await callTool("show_sales_dashboard", { period: "this_year", customer: "karachi foods", panels: [{ kind: "table", of: "recent_orders", limit: 5 }] }, user);
    expect(one.isError).toBeFalsy();
    expect(one.structuredContent.title).toMatch(/^karachi foods: /i);
    for (const row of one.structuredContent.panels[0].rows) expect(String(row.customer).toLowerCase()).toBe("karachi foods");

    const typo = await callTool("show_sales_dashboard", { period: "this_year", customer: "Karachi Food", panels: [{ kind: "kpis", metrics: ["revenue"] }] }, user);
    expect(typo.isError).toBe(true);
    expect(typo.content[0]!.text).toContain("No customer is called 'Karachi Food'. Your customers are:");
  });

  it("shows progress against the company's monthly target from its playbook", async () => {
    const admin = await addUser("Target", `org-dash-target-${crypto.randomUUID().slice(0, 8)}`, "admin");
    const none = await callTool("show_sales_dashboard", { period: "this_month", panels: [{ kind: "kpis", metrics: ["target_progress"] }] }, admin);
    expect(kpi(none.structuredContent.panels, "target_progress")).toMatchObject({ value: null, note: "No monthly target set in the company playbook." });
    await callTool("update_company_playbook", { monthly_sales_target: 1_000_000 }, admin);
    const set = await callTool("show_sales_dashboard", { period: "this_month", panels: [{ kind: "kpis", metrics: ["target_progress"] }] }, admin);
    expect(kpi(set.structuredContent.panels, "target_progress")).toMatchObject({ value: 0 });
    expect(kpi(set.structuredContent.panels, "target_progress").note).toMatch(/^0 of a [\d,.]+ target for \d+ days$/);
  });

  it("accepts only the panel library: unknown panels, options or extra fields are refused", async () => {
    const user = await addUser("Strict", "test-a", "member");
    const bad = [
      { period: "this_year", panels: [{ kind: "html", content: "<script>alert(1)</script>" }] },
      { period: "this_year", panels: [{ kind: "kpis", metrics: ["profit"] }] },
      { period: "this_year", panels: [{ kind: "table", of: "all_customers_everywhere" }] },
      { period: "this_year", panels: [{ kind: "chart", by: "month", sql: "SELECT 1" }] },
      { period: "this_year", org_id: "test-b", panels: [{ kind: "kpis", metrics: ["revenue"] }] },
      { period: "since_forever", panels: [{ kind: "kpis", metrics: ["revenue"] }] },
      { period: "this_year", panels: [] },
      { period: "this_year", panels: Array(7).fill({ kind: "kpis", metrics: ["revenue"] }) },
    ];
    for (const args of bad) {
      const reply = await rpc("tools/call", { name: "show_sales_dashboard", arguments: args }, "show_sales_dashboard", user);
      const refused = reply.error !== undefined || reply.result?.isError === true;
      expect(refused, JSON.stringify(args).slice(0, 80)).toBe(true);
    }
  });
});

describe("tenant isolation: every panel is the caller's own company", () => {
  it("a company with no sales sees zeros and empty panels, though other companies have plenty", async () => {
    const empty = await addUser("Newco", "org-dash-empty", "admin");
    const d = (await callTool("show_sales_dashboard", { period: "this_year", panels: [{ kind: "kpis", metrics: ["revenue", "orders", "active_customers"] }, { kind: "chart", by: "customer" }, { kind: "table", of: "top_products" }, { kind: "table", of: "recent_orders" }, { kind: "activity", show: ["events", "reports"] }] }, empty)).structuredContent;
    expect(kpi(d.panels, "revenue").value).toBe(0);
    expect(kpi(d.panels, "orders").value).toBe(0);
    expect(d.panels[1].points).toEqual([]);
    expect(d.panels[2].rows).toEqual([]);
    expect(d.panels[3].rows).toEqual([]);
    expect(d.panels[4]).toMatchObject({ events: [], reports: [] });
  });

  it("an order in one company shows in its dashboard and nowhere else", async () => {
    // test-w is shared with other tests that also add orders, so its counts are checked as "at
    // least"; the other company is a fresh one that no other test touches, so it must stay at 0.
    const writer = await addUser("DashWriter", "test-w", "member");
    const other = await addUser("DashOther", `org-dash-other-${crypto.randomUUID().slice(0, 8)}`, "admin");
    const args = { period: "this_month", compare: false, panels: [{ kind: "kpis", metrics: ["revenue", "orders"] }, { kind: "table", of: "recent_orders", limit: 15 }] };
    const before = (await callTool("show_sales_dashboard", args, writer)).structuredContent;
    const created = await callTool("create_order", { customer: "Karachi Foods", items: [{ product: "Sugar 5kg", quantity: 2 }] }, writer);
    expect(created.isError).toBeFalsy();
    const after = (await callTool("show_sales_dashboard", args, writer)).structuredContent;
    expect(kpi(after.panels, "orders").value).toBeGreaterThanOrEqual(kpi(before.panels, "orders").value! + 1);
    expect(kpi(after.panels, "revenue").value).toBeGreaterThanOrEqual(kpi(before.panels, "revenue").value! + created.structuredContent.total - 0.01);
    expect(after.panels[1].rows.map((r: { order_ref: string }) => r.order_ref)).toContain(created.structuredContent.order_ref);
    const theirs = (await callTool("show_sales_dashboard", args, other)).structuredContent;
    expect(kpi(theirs.panels, "orders").value).toBe(0);
    expect(kpi(theirs.panels, "revenue").value).toBe(0);
    expect(theirs.panels[1].rows).toEqual([]);
  });

  it("the dedicated-tier company's dashboard comes from its own database", async () => {
    const ent = await addUser("EntManager", "test-ent", "member", "dedicated");
    const d = await callTool("show_sales_dashboard", { period: "this_year", panels: [{ kind: "kpis", metrics: ["revenue"] }, { kind: "table", of: "top_customers" }] }, ent);
    expect(d.isError).toBeFalsy();
    expect(kpi(d.structuredContent.panels, "revenue").value).toBeGreaterThan(0);
  });

  it("the dashboard widget's page holds no company data", async () => {
    const read = await rpc("resources/read", { uri: "ui://stockroom/dashboard.html" }, "ui://stockroom/dashboard.html", await addUser("Viewer", "test-a", "member"));
    const page = read.result.contents[0];
    expect(page.mimeType).toBe("text/html;profile=mcp-app");
    expect(page.text).not.toMatch(/<(script|link)[^>]+(src|href)=["']https?:\/\//i);
    expect(page.text).not.toContain("Karachi Foods");
  });
});

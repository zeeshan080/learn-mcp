/**
 * Screens (core): the stock table, reorder form, purchase-order card and dashboard. Each tool
 * names its widget; each widget is a self-contained page with no company data in it; the
 * dashboard is composed from the panel library and agrees with the stock table.
 */
import { describe, expect, it } from "vitest";
import { addUser, callTool, rpc } from "./helpers";

const WIDGETS = {
  get_stock_levels: "ui://stockroom-inventory/stock-table.html",
  open_reorder_form: "ui://stockroom-inventory/reorder-form.html",
  get_purchase_order: "ui://stockroom-inventory/po-card.html",
  show_inventory_dashboard: "ui://stockroom-inventory/dashboard.html",
} as const;

describe("tools point at their screens", () => {
  it("each screen tool names its ui:// page, and the other tools stay plain", async () => {
    const { result } = await rpc("tools/list", {}, undefined, await addUser("Lister", "test-a", "member"));
    for (const [tool, uri] of Object.entries(WIDGETS)) expect(result.tools.find((t: { name: string }) => t.name === tool)?._meta?.ui?.resourceUri, tool).toBe(uri);
    expect(result.tools.filter((t: { _meta?: { ui?: unknown } }) => t._meta?.ui).length).toBe(4);
  });

  for (const uri of Object.values(WIDGETS)) {
    it(`${uri} is a self-contained MCP App page with no company data inside`, async () => {
      const read = await rpc("resources/read", { uri }, uri, await addUser("Reader", "test-a", "member"));
      const page = read.result.contents[0];
      expect(page.mimeType).toBe("text/html;profile=mcp-app");
      expect(page.text).toMatch(/^<!doctype html>/i);
      expect(page.text).toContain('name="color-scheme" content="light dark"');
      expect(page.text).not.toMatch(/<(script|link)[^>]+(src|href)=["']https?:\/\//i);
      expect(page.text).not.toContain("Basmati");
      expect(page.text).not.toContain("Punjab Rice Mills");
    });
  }
});

describe("the dashboard: panels chosen by the model, filled by the server", () => {
  it("fills KPIs, a chart and tables in the order asked, agreeing with the stock table", async () => {
    const user = await addUser("Manager", "test-a", "admin");
    const r = await callTool("show_inventory_dashboard", {
      title: "Monday check",
      panels: [
        { kind: "kpis", metrics: ["stock_value", "low_stock", "out_of_stock", "overdue_deliveries", "units_sold"] },
        { kind: "chart", show: "sales_by_week" },
        { kind: "table", of: "low_stock" },
        { kind: "table", of: "overdue_deliveries" },
      ],
    }, user);
    expect(r.isError).toBeFalsy();
    const d = r.structuredContent;
    expect(d.title).toBe("Monday check");
    expect(d.panels.map((p: { kind: string }) => p.kind)).toEqual(["kpis", "chart", "table", "table"]);
    const kpis = Object.fromEntries(d.panels[0].items.map((k: { label: string; value: number }) => [k.label, k.value]));
    const stock = (await callTool("get_stock_levels", { limit: 50 }, user)).structuredContent.items as { status: string; on_hand: number; unit_cost: number }[];
    expect(kpis["Low stock"]).toBe(stock.filter((s) => s.status === "low").length);
    expect(kpis["Out of stock"]).toBe(stock.filter((s) => s.status === "out").length);
    expect(kpis["Stock value"]).toBeCloseTo(stock.reduce((sum, s) => sum + Math.max(0, s.on_hand) * s.unit_cost, 0), 0);
    expect(kpis["Overdue deliveries"]).toBe(1); // the sample PO-1002
    expect(kpis["Units sold"]).toBeGreaterThan(0);
    expect(d.panels[1].points.length).toBeGreaterThan(2);
    expect(d.panels[3].rows).toEqual([expect.objectContaining({ po: "PO-1002", supplier: "Indus Oils" })]);
    expect(r.content[0]!.text).toContain("Low stock:");
  });

  it("accepts only the panel library", async () => {
    const user = await addUser("Strict", "test-a", "member");
    for (const panels of [[{ kind: "html", body: "<b>" }], [{ kind: "kpis", metrics: ["profit"] }], [{ kind: "table", of: "everyone" }], [], Array(6).fill({ kind: "kpis", metrics: ["products"] })]) {
      const reply = await rpc("tools/call", { name: "show_inventory_dashboard", arguments: { panels } }, "show_inventory_dashboard", user);
      expect(reply.error !== undefined || reply.result?.isError === true, JSON.stringify(panels).slice(0, 50)).toBe(true);
    }
  });
});

describe("the reorder form", () => {
  it("suggests the reorder quantity less what's on order, grouped by supplier, only for low or out products", async () => {
    const user = await addUser("Planner", "test-a", "member");
    const form = (await callTool("open_reorder_form", {}, user)).structuredContent as { lines: { sku: string; on_hand: number; on_order: number; reorder_point: number; suggested: number; supplier: string }[] };
    expect(form.lines.length).toBeGreaterThan(0);
    for (const line of form.lines) {
      expect(line.on_hand).toBeLessThanOrEqual(line.reorder_point);
      expect(line.suggested).toBeGreaterThan(0);
    }
    expect(form.lines.map((l) => l.sku)).toContain("ATTA-20KG"); // out of stock in the sample data
    const spice = (await callTool("open_reorder_form", { supplier: "Spice Route Traders" }, user)).structuredContent.lines as { supplier: string }[];
    for (const l of spice) expect(l.supplier).toBe("Spice Route Traders");
  });
});

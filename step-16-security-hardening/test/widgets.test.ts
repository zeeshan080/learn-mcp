/**
 * MCP Apps widgets (step 9): each tool points at its widget, each widget is a
 * self-contained HTML resource with no company data inside, and the order form only ever
 * offers the caller's own company's customers and products.
 */
import { describe, expect, it } from "vitest";
import { addUser, callTool, rpc } from "./helpers";

const WIDGETS = {
  list_orders: "ui://stockroom/orders-table.html",
  get_sales_summary: "ui://stockroom/sales-chart.html",
  open_order_form: "ui://stockroom/order-form.html",
} as const;

describe("tools point at their widgets", () => {
  it("list_orders, get_sales_summary and open_order_form each name their ui:// resource", async () => {
    const { result } = await rpc("tools/list", {}, undefined, await addUser("Lister", "test-a", "member"));
    for (const [tool, uri] of Object.entries(WIDGETS)) {
      const t = result.tools.find((x: { name: string }) => x.name === tool);
      expect(t?._meta?.ui?.resourceUri, tool).toBe(uri);
    }
    // Tools without a widget stay plain.
    expect(result.tools.find((x: { name: string }) => x.name === "create_order")._meta?.ui).toBeUndefined();
  });
});

describe("widget resources", () => {
  for (const uri of Object.values(WIDGETS)) {
    it(`${uri} is a self-contained MCP App page with no company data inside`, async () => {
      const read = await rpc("resources/read", { uri }, uri, await addUser("Reader", "test-a", "member"));
      expect(read.error).toBeUndefined();
      const content = read.result.contents[0];
      expect(content.mimeType).toBe("text/html;profile=mcp-app");
      expect(content.text).toMatch(/^<!doctype html>/i);
      // The sealed iframe blocks outside scripts and styles: everything must be inlined.
      expect(content.text).not.toMatch(/<(script|link)[^>]+(src|href)=["']https?:\/\//i);
      // Data only ever arrives in tool results, never baked into the page.
      expect(content.text).not.toContain("Karachi Foods");
    });
  }
});

describe("open_order_form", () => {
  it("offers this company's customers and products, with prices, and pre-selects a customer", async () => {
    const result = await callTool("open_order_form", { customer: "karachi foods" }, await addUser("Seller", "test-a", "member"));
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.customers).toHaveLength(10);
    expect(result.structuredContent.products).toContainEqual({ name: "Cooking Oil 5L", list_price: 2890 });
    expect(result.structuredContent.customer).toBe("Karachi Foods");
  });

  it("offers nothing from other companies to a company with no data", async () => {
    const result = await callTool("open_order_form", {}, await addUser("Empty", "org-form-empty", "admin"));
    expect(result.structuredContent).toEqual({ customers: [], products: [], customer: null });
  });

  it("the form's submit is an ordinary create_order call, checked for the caller's company", async () => {
    // What the OrderForm widget sends through the host when the person clicks "Create order".
    const writer = await addUser("FormUser", "test-w", "member");
    const created = await callTool("create_order", { customer: "Karachi Foods", items: [{ product: "Sugar 5kg", quantity: 3 }] }, writer);
    expect(created.structuredContent).toMatchObject({ customer: "Karachi Foods", total: 2280 });
    const outsider = await callTool("create_order", { customer: "Karachi Foods", items: [{ product: "Sugar 5kg", quantity: 3 }] }, await addUser("Outsider", "org-form-empty", "admin"));
    expect(outsider.isError).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import { addUser, callTool } from "./helpers";

/* list_orders, get_sales_summary and create_order. Reads use test-a; writes use test-w. */

describe("list_orders", () => {
  it("pages through all 179 orders, newest first, without skipping or repeating any", async () => {
    const reader = await addUser("Pager", "test-a", "member");
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await callTool("list_orders", { limit: 50, ...(cursor ? { cursor } : {}) }, reader);
      expect(page.isError).toBeFalsy();
      seen.push(...page.structuredContent.orders.map((o: { order_ref: string }) => o.order_ref));
      cursor = page.structuredContent.next_cursor ?? undefined;
      pages++;
    } while (cursor && pages < 10);

    expect(pages).toBe(4); // 50 + 50 + 50 + 29
    expect(seen).toHaveLength(179);
    expect(new Set(seen).size).toBe(179);
  });

  it("filters by customer, product and date range", async () => {
    const reader = await addUser("Filterer", "test-a", "member");
    const byCustomer = await callTool("list_orders", { customer: "karachi foods", limit: 50 }, reader);
    expect(byCustomer.structuredContent.orders.every((o: { customer: string }) => o.customer === "Karachi Foods")).toBe(true);

    const saffron = await callTool("list_orders", { product: "Saffron 1g" }, reader);
    expect(saffron.structuredContent.orders.map((o: { order_ref: string }) => o.order_ref)).toEqual(["SO-1179"]);

    const october = await callTool("list_orders", { from: "2026-10-01", to: "2026-10-31", limit: 50 }, reader);
    expect(october.structuredContent.orders).toHaveLength(15);
  });

  it("refuses a made-up cursor with a recoverable message", async () => {
    const reader = await addUser("Cursor", "test-a", "member");
    const result = await callTool("list_orders", { cursor: "not-a-real-cursor" }, reader);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("without a cursor");
  });
});

describe("get_sales_summary", () => {
  it("totals by month add up to the whole year", async () => {
    const reader = await addUser("Summer", "test-a", "member");
    const result = await callTool("get_sales_summary", { group_by: "month", limit: 24 }, reader);
    expect(result.structuredContent.shown_revenue).toBe(7381920);
    const months = result.structuredContent.rows.map((r: { key: string }) => r.key);
    expect(months).toEqual([...months].sort());
  });

  it("ranks customers by revenue", async () => {
    const reader = await addUser("Ranker", "test-a", "member");
    const result = await callTool("get_sales_summary", { group_by: "customer", limit: 3 }, reader);
    expect(result.structuredContent.rows[0]).toMatchObject({ key: "Karachi Foods", orders: 29 });
  });
});

describe("create_order", () => {
  it("saves the order and its lines together, at today's list price, with the next number", async () => {
    const writer = await addUser("Writer", "test-w", "member");
    const result = await callTool(
      "create_order",
      { customer: "Lahore Traders", items: [{ product: "Cooking Oil 5L", quantity: 4 }, { product: "basmati rice 5kg", quantity: 10 }] },
      writer,
    );
    expect(result.isError).toBeFalsy();
    const order = result.structuredContent;
    expect(order.order_ref).toMatch(/^SO-\d+$/);
    expect(Number(order.order_ref.slice(3))).toBeGreaterThan(1179);
    // Cooking oil's list price is 2890 today, even though many old orders paid 2650.
    expect(order.lines).toEqual([
      { line_no: 1, product: "Cooking Oil 5L", quantity: 4, unit_price: 2890 },
      { line_no: 2, product: "Basmati Rice 5kg", quantity: 10, unit_price: 1450 },
    ]);
    expect(order.total).toBe(4 * 2890 + 10 * 1450);

    const listed = await callTool("list_orders", { customer: "Lahore Traders", limit: 1 }, writer);
    expect(listed.structuredContent.orders[0]).toMatchObject({ order_ref: order.order_ref, lines: 2, total: order.total });
  });

  it("gives clear, recoverable errors for an unknown customer or product, and saves nothing", async () => {
    const writer = await addUser("Careful", "test-w", "member");
    // Other test files place orders in test-w at the same time (step 11's draft tests), so
    // check this test's own product instead of the company's total: Sugar 5kg units unchanged.
    const sugarUnits = async () =>
      (await callTool("answer_business_question", { question: "top_products", limit: 20 }, writer)).structuredContent.rows.find(
        (r: { product: string }) => r.product === "Sugar 5kg",
      )?.units;
    const before = await sugarUnits();

    const noCustomer = await callTool("create_order", { customer: "Nobody Ltd", items: [{ product: "Sugar 5kg", quantity: 1 }] }, writer);
    expect(noCustomer.isError).toBe(true);
    expect(noCustomer.content[0]?.text).toContain("Your customers are:");

    const noProduct = await callTool("create_order", { customer: "Karachi Foods", items: [{ product: "Sugar 5kg", quantity: 1 }, { product: "Gold Bar", quantity: 1 }] }, writer);
    expect(noProduct.isError).toBe(true);
    expect(noProduct.content[0]?.text).toContain("Unknown product(s): Gold Bar");

    expect(before).toBeDefined();
    expect(await sugarUnits()).toBe(before);
  });

  it("rejects bad input before touching the database", async () => {
    const writer = await addUser("Sloppy", "test-w", "member");
    for (const bad of [
      { customer: "Karachi Foods", items: [] },
      { customer: "Karachi Foods", items: [{ product: "Sugar 5kg", quantity: 0 }] },
      { customer: "Karachi Foods", items: [{ product: "Sugar 5kg", quantity: 2.5 }] },
      { customer: "Karachi Foods", items: [{ product: "Sugar 5kg", quantity: 1 }, { product: "sugar 5KG", quantity: 2 }] },
    ]) {
      expect((await callTool("create_order", bad, writer)).isError, JSON.stringify(bad)).toBe(true);
    }
  });
});

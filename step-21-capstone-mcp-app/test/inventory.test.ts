/**
 * Core tools: stock levels, recording stock changes, transfers, history, products and suppliers.
 * Reads use test-a (a grocery distributor); writes use test-w (also grocery), so reads stay predictable.
 */
import { describe, expect, it } from "vitest";
import { addUser, callTool } from "./helpers";

const text = (r: { content: { text: string }[] }) => r.content[0]?.text ?? "";
type Item = { sku: string; product: string; on_hand: number; on_order: number; reorder_point: number; status: string };
const onHand = async (user: Awaited<ReturnType<typeof addUser>>, sku: string, location?: string) =>
  ((await callTool("get_stock_levels", { search: sku, ...(location ? { location } : {}) }, user)).structuredContent.items as Item[]).find((i) => i.sku === sku)!.on_hand;

describe("stock levels", () => {
  it("lists every product with on hand, on order and a status, worst first, and opens the stock table", async () => {
    const user = await addUser("Viewer", "test-a", "member");
    const r = await callTool("get_stock_levels", { limit: 50 }, user);
    expect(r.isError).toBeFalsy();
    const items = r.structuredContent.items as Item[];
    expect(r.structuredContent.total).toBe(12);
    const order = { out: 0, low: 1, ok: 2 } as Record<string, number>;
    for (let i = 1; i < items.length; i++) expect(order[items[i - 1]!.status]!).toBeLessThanOrEqual(order[items[i]!.status]!);
    for (const item of items) {
      expect(item.status).toBe(item.on_hand <= 0 ? "out" : item.on_hand <= item.reorder_point ? "low" : "ok");
    }
    // PO-1002 (sent, not received) is on order: 40 Cooking Oil 5L.
    expect(items.find((i) => i.sku === "OIL-5L")!.on_order).toBe(40);
    expect(text(r)).toContain("12 product(s) at all locations");
  });

  it("filters by status, search, location and supplier, and pages", async () => {
    const user = await addUser("Filterer", "test-a", "member");
    const low = (await callTool("get_stock_levels", { status: "low_or_out" }, user)).structuredContent.items as Item[];
    expect(low.length).toBeGreaterThan(0);
    for (const i of low) expect(["low", "out"]).toContain(i.status);
    const rice = (await callTool("get_stock_levels", { search: "rice" }, user)).structuredContent.items as Item[];
    expect(rice.map((i) => i.sku).sort()).toEqual(["RICE-5KG", "SELLA-5KG"]);
    const warehouse = await callTool("get_stock_levels", { location: "warehouse", limit: 3 }, user);
    expect(warehouse.structuredContent.location).toBe("Warehouse");
    expect(warehouse.structuredContent.next_offset).toBe(3);
    const spices = (await callTool("get_stock_levels", { supplier: "Spice Route Traders" }, user)).structuredContent.items as Item[];
    expect(spices.length).toBe(5);
    const typo = await callTool("get_stock_levels", { supplier: "Spice Road" }, user);
    expect(text(typo)).toMatch(/^No supplier is called 'Spice Road'\. Your suppliers are: Indus Oils, Punjab Rice Mills, Spice Route Traders\./);
  });
});

describe("recording stock changes (append-only)", () => {
  it("a sale takes stock off, and can't take more than there is", async () => {
    const user = await addUser("Seller", "test-w", "member");
    const before = await onHand(user, "TEA-950G", "Main store");
    const sold = await callTool("record_stock_change", { product: "Black Tea 950g", kind: "sale", quantity: 2 }, user);
    expect(sold.structuredContent).toMatchObject({ sku: "TEA-950G", location: "Main store", change: -2, on_hand: before - 2, recorded: true });
    const tooMany = await callTool("record_stock_change", { product: "TEA-950G", kind: "sale", quantity: 99999 }, user);
    expect(text(tooMany)).toMatch(/^Only \d+ pcs of Black Tea 950g on hand at Main store; can't record a sale of 99999\./);
  });

  it("a count records the difference; an adjustment needs a reason and can't go negative", async () => {
    const user = await addUser("Counter", "test-w", "member");
    const counted = await callTool("record_stock_change", { product: "SALT-800G", kind: "count", quantity: 77 }, user);
    expect(counted.structuredContent).toMatchObject({ on_hand: 77, recorded: true });
    const same = await callTool("record_stock_change", { product: "SALT-800G", kind: "count", quantity: 77 }, user);
    expect(same.structuredContent).toMatchObject({ change: 0, recorded: false });
    expect(text(await callTool("record_stock_change", { product: "SALT-800G", kind: "adjustment", quantity: -3 }, user))).toContain("adjustments need a reason");
    const damaged = await callTool("record_stock_change", { product: "SALT-800G", kind: "adjustment", quantity: -3, note: "torn bags" }, user);
    expect(damaged.structuredContent).toMatchObject({ change: -3, on_hand: 74 });
    expect(text(await callTool("record_stock_change", { product: "SALT-800G", kind: "adjustment", quantity: -1000, note: "x" }, user))).toContain("would make it negative");
    const history = (await callTool("list_stock_movements", { product: "SALT-800G", days: 1 }, user)).structuredContent.movements;
    expect(history.slice(0, 2).map((m: { kind: string; qty: number }) => [m.kind, m.qty])).toEqual([["adjustment", -3], ["count", expect.any(Number)]]);
  });

  it("transfers move stock between locations, never more than is there", async () => {
    const user = await addUser("Mover", "test-w", "member");
    const [main, back] = [await onHand(user, "DAAL-1KG", "Main store"), await onHand(user, "DAAL-1KG", "Warehouse")];
    const moved = await callTool("transfer_stock", { product: "DAAL-1KG", quantity: 5, from: "Main store", to: "Warehouse" }, user);
    expect(moved.structuredContent).toMatchObject({ quantity: 5, from: "Main store", to: "Warehouse", from_on_hand: main - 5 });
    expect(await onHand(user, "DAAL-1KG", "Warehouse")).toBe(back + 5);
    expect(text(await callTool("transfer_stock", { product: "DAAL-1KG", quantity: 99999, from: "Warehouse", to: "Main store" }, user))).toMatch(/^Only \d+ pack of Daal Chana 1kg at Warehouse\./);
    expect(text(await callTool("transfer_stock", { product: "DAAL-1KG", quantity: 1, from: "Warehouse", to: "warehouse" }, user))).toContain("two different locations");
  });

  it("an unknown product gets suggestions, not an error code", async () => {
    const user = await addUser("Typo", "test-a", "member");
    expect(text(await callTool("record_stock_change", { product: "Basmati", kind: "sale", quantity: 1 }, user))).toMatch(/^No product is called or numbered 'Basmati'\. Did you mean: RICE-5KG Basmati Rice 5kg\?/);
  });
});

describe("products and suppliers: managers change them", () => {
  it("a manager adds a supplier and a product; staff are refused", async () => {
    const manager = await addUser("Manager", "test-w", "admin");
    const staff = await addUser("Clerk", "test-w", "member");
    expect(text(await callTool("add_supplier", { name: "Mehran Foods" }, staff))).toContain("403 Forbidden: only a manager can add suppliers");
    expect((await callTool("add_supplier", { name: "Mehran Foods", lead_time_days: 2, terms: "Cash" }, manager)).isError).toBeFalsy();
    expect(text(await callTool("add_supplier", { name: "mehran foods" }, manager))).toContain("already exists");
    const added = await callTool("add_product", { sku: "honey-500g", name: "Honey 500g", unit: "pcs", unit_cost: 900, reorder_point: 10, reorder_qty: 24, supplier: "Mehran Foods" }, manager);
    expect(added.structuredContent).toMatchObject({ sku: "HONEY-500G", supplier: "Mehran Foods" });
    expect(await onHand(manager, "HONEY-500G")).toBe(0);
    expect(text(await callTool("add_product", { sku: "X-1", name: "x", unit_cost: 1, reorder_point: 1, reorder_qty: 1 }, staff))).toContain("403 Forbidden");
  });

  it("update_product changes reorder settings after confirming, and an inactive product can't be sold or ordered", async () => {
    const manager = await addUser("Tuner", "test-w", "admin");
    const r = await callTool("update_product", { product: "SAFFRON-1G", reorder_point: 15, reorder_qty: 40 }, manager);
    expect(r.structuredContent).toMatchObject({ sku: "SAFFRON-1G", reorder_point: 15, reorder_qty: 40 });
    await callTool("update_product", { product: "SAFFRON-1G", active: false }, manager);
    expect(text(await callTool("record_stock_change", { product: "SAFFRON-1G", kind: "sale", quantity: 1 }, manager))).toContain("marked inactive");
    expect(text(await callTool("create_purchase_order", { supplier: "Spice Route Traders", items: [{ product: "SAFFRON-1G", quantity: 1 }] }, manager))).toContain("marked inactive");
    await callTool("update_product", { product: "SAFFRON-1G", active: true }, manager);
  });

  it("lists suppliers with lead times, product counts and open orders", async () => {
    const user = await addUser("Buyer", "test-a", "member");
    const suppliers = (await callTool("list_suppliers", {}, user)).structuredContent.suppliers;
    expect(suppliers.map((s: { name: string }) => s.name)).toEqual(["Indus Oils", "Punjab Rice Mills", "Spice Route Traders"]);
    expect(suppliers.find((s: { name: string }) => s.name === "Indus Oils")).toMatchObject({ lead_time_days: 3, products: 2 });
    // At least the sample PO-1002 (other tests may add orders to test-a at the same time).
    expect(suppliers.find((s: { name: string }) => s.name === "Indus Oils").open_orders).toBeGreaterThanOrEqual(1);
  });
});

/**
 * The cross-tenant suite (core): two companies with deliberately different businesses,
 * test-a (a grocery distributor) and test-b (a hardware shop), must never see or touch each
 * other's data, through any tool, any widget's data, any purchase-order number, any per-user
 * object or the database itself. Their PO numbers overlap on purpose (both have PO-1001 and
 * PO-1002), so "found it" can't happen by accident.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { withDb } from "../src/db";
import { resolveTenant, type TenantContext } from "../src/tenant";
import { forTenant } from "../src/tenant-db";
import { userState } from "../src/user-state";
import { addUser, callTool, type TestUser } from "./helpers";

const text = (r: { content: { text: string }[] }) => r.content[0]?.text ?? "";
const ctxOf = async (u: TestUser) => (await resolveTenant(env.AUTH_DB, { sub: u.userId, org_id: u.orgId }, "t")) as TenantContext;
const GROCERY = /RICE|OIL|ATTA|SUGAR|TEA|MASALA|CHILLI|SALT|DAAL|SAFFRON|GHEE|SELLA|HONEY/;
const HARDWARE = /SCR|BOLT|NAIL|PAINT|BRUSH|PVC|ELBOW|TAPE|CEMENT|HAMMER/;

describe("every tool answers with the caller's company only", () => {
  it("stock, suppliers, history, the reorder form and the dashboard: grocery for A, hardware for B", async () => {
    const a = await addUser("GroceryA", "test-a", "admin");
    const b = await addUser("HardwareB", "test-b", "admin");
    for (const [user, mine, theirs] of [[a, GROCERY, HARDWARE], [b, HARDWARE, GROCERY]] as const) {
      const stock = JSON.stringify((await callTool("get_stock_levels", { limit: 50 }, user)).structuredContent);
      expect(stock).toMatch(mine);
      expect(stock).not.toMatch(theirs);
      const suppliers = JSON.stringify((await callTool("list_suppliers", {}, user)).structuredContent);
      expect(suppliers).not.toContain(user === a ? "Lahore Fasteners" : "Punjab Rice Mills");
      const history = JSON.stringify((await callTool("list_stock_movements", { days: 90, limit: 50 }, user)).structuredContent);
      expect(history).not.toMatch(theirs);
      const reorder = JSON.stringify((await callTool("open_reorder_form", {}, user)).structuredContent);
      expect(reorder).not.toMatch(theirs);
      const dashboard = await callTool("show_inventory_dashboard", { panels: [{ kind: "table", of: "low_stock", limit: 15 }, { kind: "chart", show: "top_sellers" }, { kind: "chart", show: "stock_value_by_supplier" }] }, user);
      expect(JSON.stringify(dashboard.structuredContent)).not.toMatch(theirs);
    }
  });

  it("another company's product or supplier 'doesn't exist', and suggestions never name theirs", async () => {
    const a = await addUser("Asker", "test-a", "member");
    const product = await callTool("record_stock_change", { product: "CEMENT-50KG", kind: "sale", quantity: 1 }, a);
    expect(text(product)).toContain("No product is called or numbered 'CEMENT-50KG'");
    // The message repeats what was typed; everything after it (suggestions) must be A's own.
    expect(text(product).replace("'CEMENT-50KG'", "")).not.toMatch(HARDWARE);
    const supplier = await callTool("create_purchase_order", { supplier: "Lahore Fasteners", items: [{ product: "OIL-5L", quantity: 1 }] }, a);
    expect(text(supplier)).toContain("No supplier is called 'Lahore Fasteners'. Your suppliers are: Indus Oils, Punjab Rice Mills, Spice Route Traders.");
  });

  it("the same PO number means each company's own order, and nobody can act on another's", async () => {
    const a = await addUser("BuyerA", "test-a", "admin");
    const b = await addUser("BuyerB", "test-b", "admin");
    const poA = (await callTool("get_purchase_order", { po_number: "PO-1002" }, a)).structuredContent;
    const poB = (await callTool("get_purchase_order", { po_number: "PO-1002" }, b)).structuredContent;
    expect(poA.supplier).toBe("Indus Oils");
    expect(poB.supplier).toBe("Colourcraft Paints");
    // B receiving "PO-1002" receives B's own order, never A's: A's order is unchanged.
    await callTool("receive_delivery", { po_number: "PO-1002", items: [{ product: "PAINT-WHT-4L", quantity: 1 }] }, b);
    expect((await callTool("get_purchase_order", { po_number: "PO-1002" }, a)).structuredContent.lines[0].qty_received).toBe(0);
    // A number only A has is simply not found for B.
    const onlyA = (await callTool("create_purchase_order", { supplier: "Indus Oils", items: [{ product: "OIL-5L", quantity: 1 }] }, await addUser("MakerA", "test-a", "member"))).structuredContent.po_number;
    const maxB = (await callTool("list_purchase_orders", { limit: 1 }, b)).structuredContent.orders[0].po_number;
    if (Number(String(onlyA).slice(3)) > Number(String(maxB).slice(3))) {
      expect(text(await callTool("approve_purchase_order", { po_number: onlyA }, b, { autoConfirm: false }))).toBe(`Your company has no purchase order ${onlyA}.`);
    }
  });

  it("the same person in two companies has two separate drafts", async () => {
    const person = await addUser("TwoHats", "test-a", "member");
    const now = Date.now();
    await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, 'test-b', ?, 'member', ?)").bind(crypto.randomUUID(), person.userId, now).run();
    const inB = { userId: person.userId, orgId: "test-b" };
    await callTool("add_to_po_draft", { supplier: "Indus Oils", add: [{ product: "OIL-5L", quantity: 3 }] }, person);
    expect((await callTool("view_po_draft", {}, inB)).structuredContent.draft).toBeNull();
    expect(await userState(env, inB).getDraft()).toBeNull();
    expect((await userState(env, person).getDraft())?.items).toEqual([{ sku: "OIL-5L", product: "Cooking Oil 5L", quantity: 3 }]);
  });
});

describe("the database enforces it too (row-level security)", () => {
  it("inside company A's transaction, B's rows are invisible and can't be written", async () => {
    const ctx = await ctxOf(await addUser("Sneaky", "test-a", "admin"));
    await forTenant(ctx, async (db) => {
      for (const table of ["products", "suppliers", "locations", "stock_movements", "purchase_orders", "po_lines", "po_events", "company_settings", "audit_log"]) {
        expect((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = 'test-b'`)).rows[0]!.n, table).toBe(0);
      }
    });
    await expect(forTenant(ctx, (db) => db.query("INSERT INTO locations (org_id, name) VALUES ('test-b', 'Planted')"))).rejects.toThrow(/row-level security/);
    await expect(forTenant(ctx, (db) => db.query("UPDATE products SET unit_cost = 0 WHERE org_id = 'test-b'"))).resolves.toMatchObject({ rowCount: 0 });
  });

  it("with no company set, a query sees nothing at all (fails safe)", async () => {
    const n = await withDb("HYPERDRIVE", async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM products")).rows[0]!.n);
    expect(n).toBe(0);
  });

  it("every table has forced row-level security; the app's role can't bypass it, delete or truncate", async () => {
    const rows = await withDb("HYPERDRIVE", async (db) =>
      (await db.query<{ table: string; rls: boolean; forced: boolean; policies: number; can_delete: boolean; can_truncate: boolean }>(
        `SELECT c.relname AS table, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
                (SELECT count(*)::int FROM pg_policies p WHERE p.tablename = c.relname) AS policies,
                has_table_privilege(c.oid, 'DELETE') AS can_delete, has_table_privilege(c.oid, 'TRUNCATE') AS can_truncate
           FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname <> 'schema_migrations' ORDER BY 1`,
      )).rows,
    );
    expect(rows.map((r) => r.table)).toEqual(["audit_log", "company_settings", "locations", "po_events", "po_lines", "products", "purchase_orders", "stock_movements", "suppliers"]);
    for (const r of rows) expect(r, r.table).toMatchObject({ rls: true, forced: true, policies: 1, can_delete: false, can_truncate: false });
    const role = await withDb("HYPERDRIVE", async (db) => (await db.query<{ bypass: boolean; definer: number }>(
      "SELECT rolbypassrls AS bypass, (SELECT count(*)::int FROM pg_proc WHERE prosecdef AND pronamespace = 'public'::regnamespace) AS definer FROM pg_roles WHERE rolname = current_user",
    )).rows[0]!);
    expect(role).toEqual({ bypass: false, definer: 0 });
  });
});

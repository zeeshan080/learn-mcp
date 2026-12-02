/**
 * The data matrix (book lesson 19.12): act as ONE company against EVERY table and EVERY
 * tool, and prove nothing of another company's ever comes back or can be written.
 *
 * Companies (reset by test/global-setup.ts): test-a and test-b hold identical copies of the
 * demo data. Identical on purpose: if anything leaked, test-a's numbers would double
 * (358 orders instead of 179), which these checks catch immediately.
 *
 * Every database check here runs as stockroom_app through Hyperdrive, like the Worker.
 */
import { env } from "cloudflare:workers";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { COMPARISON_NAMES, comparisonSql, QUESTION_NAMES, questionSql } from "../src/sales";
import { forTenant } from "../src/tenant-db";
import { addUser, callTool } from "./helpers";

const TABLES = ["categories", "products", "customers", "orders", "order_items", "staging.flat_sales", "policy_documents", "policy_passages"] as const;
const ONLY_A = { userId: "matrix", orgId: "test-a", role: "member" as const, tier: "shared" as const, database: "HYPERDRIVE" as const, requestId: "matrix" };

/** A raw connection as stockroom_app with NO company set: what a forgotten forTenant() would get. */
async function withoutTenant<T>(work: (db: pg.Client) => Promise<T>): Promise<T> {
  const db = new pg.Client({ connectionString: env.HYPERDRIVE.connectionString });
  db.on("error", () => {});
  await db.connect();
  try {
    return await work(db);
  } finally {
    await db.end().catch(() => {});
  }
}

describe("data matrix: every table", () => {
  for (const table of TABLES) {
    it(`${table}: test-a sees only its own rows`, async () => {
      const { rows } = await forTenant(ONLY_A, (db) =>
        db.query(`SELECT count(*)::int AS mine, count(*) FILTER (WHERE org_id <> 'test-a')::int AS others FROM ${table}`),
      );
      expect(rows[0].mine).toBeGreaterThan(0);
      expect(rows[0].others).toBe(0);
    });

    it(`${table}: with no company set, nothing is visible`, async () => {
      const { rows } = await withoutTenant((db) => db.query(`SELECT count(*)::int AS n FROM ${table}`));
      expect(rows[0].n).toBe(0);
    });
  }

  it("test-a can't write a row labelled as test-b (WITH CHECK)", async () => {
    await expect(
      forTenant(ONLY_A, (db) =>
        db.query("INSERT INTO orders (org_id, order_ref, customer_id, order_date) VALUES ('test-b', 'SO-SNEAKY', 1, current_date)"),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("test-a's order totals are exactly one company's worth (a leak would double them)", async () => {
    const { rows } = await forTenant(ONLY_A, (db) =>
      db.query("SELECT count(*)::int AS orders, sum(quantity * unit_price)::float8 AS revenue FROM orders JOIN order_items USING (org_id, order_id)"),
    );
    expect(rows[0]).toMatchObject({ revenue: 7381920 });
  });
});

describe("data matrix: every tool", () => {
  it("every question and comparison gives test-a exactly one company's data", async () => {
    const analyst = await addUser("Matrix", "test-a", "member");
    const avg = await callTool("answer_business_question", { question: "average_order_value" }, analyst);
    expect(avg.structuredContent.rows[0]).toMatchObject({ orders: 179, revenue: 7381920 });

    for (const question of QUESTION_NAMES) {
      expect((await callTool("answer_business_question", { question, limit: 20 }, analyst)).isError, question).toBeFalsy();
    }
    const total = await callTool("compare_designs", { comparison: "total_revenue" }, analyst);
    expect(total.structuredContent.normalized[0].revenue).toBe(7381920);

    const summary = await callTool("get_sales_summary", { group_by: "customer", limit: 24 }, analyst);
    expect(summary.structuredContent.shown_revenue).toBe(7381920);

    const first = await callTool("list_orders", { limit: 50 }, analyst);
    expect(first.structuredContent.orders.length).toBe(50);
  });

  it("a company with no data gets nothing from any tool", async () => {
    const empty = await addUser("Empty", "org-matrix-empty", "admin");
    const orders = await callTool("list_orders", {}, empty);
    expect(orders.structuredContent.orders).toEqual([]);
    const summary = await callTool("get_sales_summary", { group_by: "product" }, empty);
    expect(summary.structuredContent.rows).toEqual([]);
    const order = await callTool("create_order", { customer: "Karachi Foods", items: [{ product: "Sugar 5kg", quantity: 1 }] }, empty);
    expect(order.isError).toBe(true); // another company's customer doesn't exist for this one
    for (const comparison of COMPARISON_NAMES) {
      const result = await callTool("compare_designs", { comparison }, empty);
      const values = [...result.structuredContent.spreadsheet, ...result.structuredContent.normalized].flatMap((r: object) => Object.values(r));
      expect(values.filter((v) => v !== null && v !== 0), comparison).toEqual([]);
    }
  });

  it("every fixed query also filters by company itself (the second lock), and every join matches org_id", () => {
    for (const sql of [...QUESTION_NAMES.map(questionSql), ...COMPARISON_NAMES.flatMap(comparisonSql)]) {
      expect(sql).toMatch(/org_id = \$1/);
      for (const join of sql.match(/JOIN \w+(?: \w+)? ON [^\n]+/g) ?? []) expect(join).toMatch(/org_id/);
    }
  });
});

describe("data matrix: the database's own guarantees (lesson 19.10)", () => {
  it("row-level security is ENABLED and FORCED, with a policy that has USING and WITH CHECK, on every table", async () => {
    const { rows } = await withoutTenant((db) =>
      db.query(
        `SELECT c.relnamespace::regnamespace::text || '.' || c.relname AS name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
                p.qual AS using_expr, p.with_check AS check_expr
           FROM pg_class c
           LEFT JOIN pg_policies p ON p.schemaname = c.relnamespace::regnamespace::text AND p.tablename = c.relname
          WHERE c.relnamespace IN ('public'::regnamespace, 'staging'::regnamespace) AND c.relkind = 'r'
            AND c.relname <> 'schema_migrations'`,
      ),
    );
    for (const table of TABLES) {
      const name = table.includes(".") ? table : `public.${table}`;
      const row = rows.find((r) => r.name === name);
      expect(row, table).toMatchObject({ enabled: true, forced: true });
      expect(row.using_expr ?? "", `${table} has no USING clause`).toContain("current_setting('app.tenant_id'");
      expect(row.check_expr ?? "", `${table} has no WITH CHECK clause`).toContain("current_setting('app.tenant_id'");
    }
  });

  it("the app role can't bypass row-level security, change the schema or TRUNCATE", async () => {
    const { rows } = await withoutTenant((db) =>
      db.query(
        `SELECT r.rolbypassrls AS bypass, r.rolsuper AS super,
                has_schema_privilege(current_user, 'public', 'CREATE') AS can_create,
                bool_or(has_table_privilege(current_user, t, 'TRUNCATE')) AS can_truncate
           FROM pg_roles r, unnest($1::text[]) AS t
          WHERE r.rolname = current_user
          GROUP BY r.rolbypassrls, r.rolsuper`,
        [TABLES],
      ),
    );
    expect(rows[0]).toEqual({ bypass: false, super: false, can_create: false, can_truncate: false });
  });

  it("no SECURITY DEFINER function (except step 20's two narrow billing lookups), ordinary view or materialized view can route around the policies", async () => {
    const { rows } = await withoutTenant((db) =>
      db.query(
        `SELECT (SELECT coalesce(array_agg(proname::text ORDER BY proname), '{}') FROM pg_proc WHERE prosecdef AND pronamespace IN ('public'::regnamespace, 'staging'::regnamespace)) AS definer_functions,
                (SELECT count(*)::int FROM pg_class WHERE relkind = 'v' AND relnamespace IN ('public'::regnamespace, 'staging'::regnamespace)
                   AND NOT coalesce('security_invoker=true' = ANY(reloptions), false)) AS unsafe_views,
                (SELECT count(*)::int FROM pg_class WHERE relkind = 'm' AND relnamespace IN ('public'::regnamespace, 'staging'::regnamespace)) AS materialized_views`,
      ),
    );
    // Step 20: the webhook knows only Stripe's IDs. These two answer "which company is this
    // session / subscription ours for?" and nothing else (tested in billing.test.ts).
    expect(rows[0]).toEqual({ definer_functions: ["billing_org_for_checkout", "billing_org_for_subscription"], unsafe_views: 0, materialized_views: 0 });
  });
});

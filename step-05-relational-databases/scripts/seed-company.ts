/**
 * Copies the demo company's sales data into a real company, so a signed-in account has
 * data to ask about.
 *
 *   npm run db:seed -- --org <organization id>
 *
 * Find your company's id in the auth database (D1):
 *   npx wrangler d1 execute learn-mcp-auth-05 --remote --command "SELECT id, name FROM organization"
 *
 * It copies the messy spreadsheet (staging.flat_sales, so compare_designs works) and every
 * clean table, keeping the same ids under the new org_id: because every key includes
 * org_id, the copies can't collide with the demo rows. It refuses to run if the company
 * already has sales data, so it never mixes into or overwrites real data.
 */
import { existsSync, readFileSync } from "node:fs";
import pg from "pg";

const orgIndex = process.argv.indexOf("--org");
const orgId = orgIndex > 0 ? process.argv[orgIndex + 1] : undefined;
if (!orgId || orgId === "demo") {
  console.error("Usage: npm run db:seed -- --org <organization id>   (not 'demo')");
  process.exit(1);
}

function databaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const devVars = new URL("../.dev.vars", import.meta.url);
  const line = existsSync(devVars) ? readFileSync(devVars, "utf8").split("\n").find((l) => l.startsWith("DATABASE_URL=")) : undefined;
  if (!line) throw new Error("Set DATABASE_URL, or put it in .dev.vars.");
  return line.slice("DATABASE_URL=".length).trim();
}

const client = new pg.Client({ connectionString: databaseUrl().replace("sslmode=require", "sslmode=verify-full") });
await client.connect();
try {
  const existing = await client.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId]);
  if (existing.rows[0].n > 0) {
    console.error(`Company ${orgId} already has ${existing.rows[0].n} orders. Nothing copied.`);
    process.exitCode = 1;
  } else {
    await client.query("BEGIN");
    // Parents before children, so every foreign key finds its row.
    const copies = [
      `INSERT INTO staging.flat_sales (org_id, order_ref, order_date, customer_name, customer_email, customer_city, product, category, unit_price, quantity)
       SELECT $1, order_ref, order_date, customer_name, customer_email, customer_city, product, category, unit_price, quantity
       FROM staging.flat_sales WHERE org_id = 'demo' ORDER BY row_id`,
      `INSERT INTO categories (org_id, category_id, name) SELECT $1, category_id, name FROM categories WHERE org_id = 'demo'`,
      `INSERT INTO products (org_id, product_id, category_id, name, list_price) SELECT $1, product_id, category_id, name, list_price FROM products WHERE org_id = 'demo'`,
      `INSERT INTO customers (org_id, customer_id, name, email, city) SELECT $1, customer_id, name, email, city FROM customers WHERE org_id = 'demo'`,
      `INSERT INTO orders (org_id, order_id, order_ref, customer_id, order_date) SELECT $1, order_id, order_ref, customer_id, order_date FROM orders WHERE org_id = 'demo'`,
      `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) SELECT $1, order_id, line_no, product_id, quantity, unit_price FROM order_items WHERE org_id = 'demo'`,
    ];
    for (const sql of copies) await client.query(sql, [orgId]);
    await client.query("COMMIT");
    console.log(`Copied the demo sales data into company ${orgId}.`);
  }
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  throw error;
} finally {
  await client.end();
}

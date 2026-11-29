/**
 * Copies one company's sales data into another, keeping the same ids under the new org_id
 * (every key includes org_id, so the copies can't collide). Runs as the OWNER role, which
 * bypasses row-level security. Used by the seed script and by the tests' setup.
 */
import type pg from "pg";

const TABLES_PARENTS_FIRST = ["categories", "products", "customers", "orders", "order_items"] as const;

export async function companyHasOrders(client: pg.Client, orgId: string): Promise<number> {
  const { rows } = await client.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId]);
  return rows[0].n as number;
}

/** Deletes every sales row of a company (children first). For test companies only. */
export async function clearCompany(client: pg.Client, orgId: string): Promise<void> {
  for (const table of [...TABLES_PARENTS_FIRST].reverse()) {
    await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]);
  }
  await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]);
  await client.query("DELETE FROM company_settings WHERE org_id = $1", [orgId]);
}

export async function copyCompany(client: pg.Client, from: string, to: string): Promise<void> {
  const copies = [
    `INSERT INTO staging.flat_sales (org_id, order_ref, order_date, customer_name, customer_email, customer_city, product, category, unit_price, quantity)
     SELECT $2, order_ref, order_date, customer_name, customer_email, customer_city, product, category, unit_price, quantity
     FROM staging.flat_sales WHERE org_id = $1 ORDER BY row_id`,
    `INSERT INTO categories (org_id, category_id, name) SELECT $2, category_id, name FROM categories WHERE org_id = $1`,
    `INSERT INTO products (org_id, product_id, category_id, name, list_price) SELECT $2, product_id, category_id, name, list_price FROM products WHERE org_id = $1`,
    `INSERT INTO customers (org_id, customer_id, name, email, city) SELECT $2, customer_id, name, email, city FROM customers WHERE org_id = $1`,
    `INSERT INTO orders (org_id, order_id, order_ref, customer_id, order_date) SELECT $2, order_id, order_ref, customer_id, order_date FROM orders WHERE org_id = $1`,
    `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) SELECT $2, order_id, line_no, product_id, quantity, unit_price FROM order_items WHERE org_id = $1`,
  ];
  for (const sql of copies) await client.query(sql, [from, to]);
}

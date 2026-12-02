/**
 * Orders: paging through them, summarizing them, and creating one.
 *
 * Every function here receives `db` from forTenant(), so row-level security already limits
 * it to one company. The queries ALSO say org_id = $1 (the same company, from the token):
 * two locks, so a mistake in one doesn't leak data. Values always travel as parameters.
 */
import type { Db } from "./db";

// ---------------------------------------------------------------------------------------
// list_orders: filters and cursor pagination.

export interface ListOrdersInput {
  orgId: string;
  from?: string;
  to?: string;
  customer?: string;
  product?: string;
  limit: number;
  cursor?: string;
}

export interface OrderSummary {
  order_ref: string;
  date: string;
  customer: string;
  lines: number;
  total: number;
  /** Step 16: free text typed by a person. Data, never instructions. */
  note: string | null;
}

/**
 * A cursor is "where the last page ended": the last order's date and id, encoded so the
 * model treats it as an opaque token. Keyset paging (WHERE (date, id) < (last date, last id))
 * stays fast and never skips or repeats an order when new orders arrive between pages,
 * unlike OFFSET.
 */
export function encodeCursor(date: string, orderId: string | number): string {
  return btoa(`${date}|${orderId}`).replace(/=+$/, "");
}

export function decodeCursor(cursor: string): { date: string; orderId: string } | null {
  try {
    const [date, orderId] = atob(cursor).split("|");
    if (!date || !orderId || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{1,18}$/.test(orderId)) return null;
    return { date, orderId };
  } catch {
    return null;
  }
}

export async function listOrders(db: Db, input: ListOrdersInput) {
  const after = input.cursor ? decodeCursor(input.cursor) : null;
  const { rows } = await db.query<OrderSummary & { order_id: string }>(
    `SELECT o.order_id, o.order_ref, o.order_date::text AS date, c.name AS customer,
            count(i.line_no)::int AS lines, sum(i.quantity * i.unit_price)::float8 AS total, o.note
       FROM orders o
       JOIN customers c   ON c.org_id = o.org_id AND c.customer_id = o.customer_id
       JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1
        AND ($2::date IS NULL OR o.order_date >= $2::date)
        AND ($3::date IS NULL OR o.order_date <= $3::date)
        AND ($4::text IS NULL OR lower(c.name) = lower($4))
        AND ($5::text IS NULL OR EXISTS (
              SELECT 1 FROM order_items pi
              JOIN products p ON p.org_id = pi.org_id AND p.product_id = pi.product_id
             WHERE pi.org_id = o.org_id AND pi.order_id = o.order_id AND lower(p.name) = lower($5)))
        AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::bigint))
      GROUP BY o.order_id, o.order_ref, o.order_date, c.name, o.note
      ORDER BY o.order_date DESC, o.order_id DESC
      LIMIT $8`,
    [
      input.orgId,
      input.from ?? null,
      input.to ?? null,
      input.customer ?? null,
      input.product ?? null,
      after?.date ?? null,
      after?.orderId ?? null,
      input.limit + 1, // one extra row tells us whether another page exists
    ],
  );
  const hasMore = rows.length > input.limit;
  const page = rows.slice(0, input.limit);
  const last = page.at(-1);
  return {
    orders: page.map(({ order_id: _id, ...order }) => order),
    next_cursor: hasMore && last ? encodeCursor(last.date, last.order_id) : null,
  };
}

// ---------------------------------------------------------------------------------------
// get_sales_summary: totals grouped by month, product or customer.

export const SUMMARY_GROUPS = ["month", "product", "customer"] as const;
export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];

const GROUP_KEY: Record<SummaryGroup, string> = {
  month: "to_char(o.order_date, 'YYYY-MM')",
  product: "p.name",
  customer: "c.name",
};
const GROUP_ORDER: Record<SummaryGroup, string> = {
  month: "key", // months in date order
  product: "revenue DESC",
  customer: "revenue DESC",
};

export async function salesSummary(db: Db, input: { orgId: string; groupBy: SummaryGroup; from?: string; to?: string; limit: number }) {
  // The group column and its order come from fixed maps above, chosen by an enum, never from
  // free text, so they can be placed in the SQL safely. All values are still parameters.
  const { rows } = await db.query<{ key: string; orders: number; units: number; revenue: number }>(
    `SELECT ${GROUP_KEY[input.groupBy]} AS key,
            count(DISTINCT o.order_id)::int AS orders,
            sum(i.quantity)::int AS units,
            sum(i.quantity * i.unit_price)::float8 AS revenue
       FROM order_items i
       JOIN orders o    ON o.org_id = i.org_id AND o.order_id = i.order_id
       JOIN products p  ON p.org_id = i.org_id AND p.product_id = i.product_id
       JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      WHERE i.org_id = $1
        AND ($2::date IS NULL OR o.order_date >= $2::date)
        AND ($3::date IS NULL OR o.order_date <= $3::date)
      GROUP BY 1
      ORDER BY ${GROUP_ORDER[input.groupBy]}
      LIMIT $4`,
    [input.orgId, input.from ?? null, input.to ?? null, input.limit],
  );
  const total = rows.reduce((sum, r) => sum + r.revenue, 0);
  return { group_by: input.groupBy, rows, shown_revenue: Math.round(total * 100) / 100 };
}

// ---------------------------------------------------------------------------------------
// create_order: validated, in one transaction (forTenant's), at today's prices.

export interface NewOrder {
  orgId: string;
  customer: string;
  items: { product: string; quantity: number }[];
  /** Step 16: an optional note, stored as plain data (at most 200 characters). */
  note?: string;
}

/** A problem the model can fix (unknown customer or product). Shown to the model as-is. */
export class OrderInputError extends Error {}

export async function createOrder(db: Db, input: NewOrder) {
  const customer = await db.query<{ customer_id: string; name: string }>(
    "SELECT customer_id, name FROM customers WHERE org_id = $1 AND lower(name) = lower($2)",
    [input.orgId, input.customer],
  );
  if (!customer.rows[0]) {
    const known = await db.query<{ name: string }>("SELECT name FROM customers WHERE org_id = $1 ORDER BY name LIMIT 20", [input.orgId]);
    throw new OrderInputError(
      `No customer is called '${input.customer}'. Your customers are: ${known.rows.map((r) => r.name).join(", ")}.`,
    );
  }

  const names = input.items.map((i) => i.product.toLowerCase());
  const products = await db.query<{ product_id: string; name: string; list_price: string }>(
    "SELECT product_id, name, list_price FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])",
    [input.orgId, names],
  );
  const byName = new Map(products.rows.map((p) => [p.name.toLowerCase(), p]));
  const missing = input.items.filter((i) => !byName.has(i.product.toLowerCase())).map((i) => i.product);
  if (missing.length) {
    const known = await db.query<{ name: string }>("SELECT name FROM products WHERE org_id = $1 ORDER BY name LIMIT 30", [input.orgId]);
    throw new OrderInputError(`Unknown product(s): ${missing.join(", ")}. Your products are: ${known.rows.map((r) => r.name).join(", ")}.`);
  }

  // Two people creating orders at once could both read the same "highest number". This lock
  // makes the second wait until the first commits. It is per company and ends with the transaction.
  await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [input.orgId]);
  const next = await db.query<{ ref: string }>(
    `SELECT 'SO-' || (coalesce(max(substring(order_ref FROM 4)::int), 1000) + 1) AS ref
       FROM orders WHERE org_id = $1 AND order_ref ~ '^SO-[0-9]+$'`,
    [input.orgId],
  );
  const orderRef = next.rows[0]!.ref;

  // The org_id written is the token's company; row-level security's WITH CHECK refuses any other.
  const order = await db.query<{ order_id: string; order_date: string }>(
    `INSERT INTO orders (org_id, order_ref, customer_id, order_date, note)
     VALUES ($1, $2, $3, current_date, $4) RETURNING order_id, order_date::text AS order_date`,
    [input.orgId, orderRef, customer.rows[0].customer_id, input.note ?? null],
  );
  const orderId = order.rows[0]!.order_id;

  const lines = input.items.map((item, index) => {
    const product = byName.get(item.product.toLowerCase())!;
    // Today's list price is COPIED into unit_price, as designed in step 5: a later price
    // change never rewrites this order.
    return { line_no: index + 1, product: product.name, product_id: product.product_id, quantity: item.quantity, unit_price: Number(product.list_price) };
  });
  for (const line of lines) {
    await db.query(
      `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, $3, $4, $5, $6)`,
      [input.orgId, orderId, line.line_no, line.product_id, line.quantity, line.unit_price],
    );
  }

  const total = lines.reduce((sum, l) => sum + l.quantity * l.unit_price, 0);
  return {
    order_ref: orderRef,
    date: order.rows[0]!.order_date,
    customer: customer.rows[0].name,
    lines: lines.map(({ product_id: _id, ...line }) => line),
    total,
  };
}


/**
 * Checks names for a draft order (step 11) against the company's own customers and products,
 * and returns them in their exact spelling, so the draft only ever holds real names and
 * submit_draft can't fail on a typo made three messages earlier.
 */
export async function checkDraftNames(db: Db, orgId: string, input: { customer?: string; products: string[] }) {
  let customer: string | undefined;
  if (input.customer !== undefined) {
    const found = await db.query<{ name: string }>("SELECT name FROM customers WHERE org_id = $1 AND lower(name) = lower($2)", [orgId, input.customer]);
    if (!found.rows[0]) {
      const known = await db.query<{ name: string }>("SELECT name FROM customers WHERE org_id = $1 ORDER BY name LIMIT 20", [orgId]);
      throw new OrderInputError(`No customer is called '${input.customer}'. Your customers are: ${known.rows.map((r) => r.name).join(", ")}.`);
    }
    customer = found.rows[0].name;
  }
  const products = new Map<string, string>();
  if (input.products.length) {
    const found = await db.query<{ name: string }>("SELECT name FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])", [orgId, input.products.map((p) => p.toLowerCase())]);
    for (const row of found.rows) products.set(row.name.toLowerCase(), row.name);
    const missing = input.products.filter((p) => !products.has(p.toLowerCase()));
    if (missing.length) {
      const known = await db.query<{ name: string }>("SELECT name FROM products WHERE org_id = $1 ORDER BY name LIMIT 30", [orgId]);
      throw new OrderInputError(`Unknown product(s): ${missing.join(", ")}. Your products are: ${known.rows.map((r) => r.name).join(", ")}.`);
    }
  }
  return { customer, productName: (name: string) => products.get(name.toLowerCase())! };
}

/**
 * Step 16: the order a cancel_order call would delete, for the confirmation's summary.
 * Only the caller's company's orders exist here (row-level security).
 */
export async function findOrder(db: Db, orgId: string, orderRef: string) {
  const { rows } = await db.query<{ order_ref: string; date: string; customer: string; total: number; lines: number }>(
    `SELECT o.order_ref, o.order_date::text AS date, c.name AS customer,
            sum(i.quantity * i.unit_price)::float8 AS total, count(i.line_no)::int AS lines
       FROM orders o JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
       JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1 AND o.order_ref = $2
      GROUP BY o.order_ref, o.order_date, c.name`,
    [orgId, orderRef],
  );
  return rows[0] ?? null;
}

/** Deletes one order and its lines (ON DELETE CASCADE). Returns whether it existed. */
export async function cancelOrder(db: Db, orgId: string, orderRef: string): Promise<boolean> {
  const { rowCount } = await db.query("DELETE FROM orders WHERE org_id = $1 AND order_ref = $2", [orgId, orderRef]);
  return (rowCount ?? 0) > 0;
}

/**
 * The sales questions the model may ask, and the design comparison.
 *
 * The model NEVER sends SQL. It picks a question by name from a fixed list, and each
 * question is a fixed query written here. Values (the company, a month, a limit) are
 * passed as parameters ($1, $2 ...), never pasted into the SQL text, so nothing the model
 * or a user types can change what a query does.
 *
 * Every query filters by org_id = $1, and $1 is always the company from the verified
 * token (tenant.ts), never from tool input. Row-level security adds a second lock in step 6.
 */
import type { Db } from "./db";

export const QUESTIONS = {
  monthly_revenue: "Revenue and number of orders for each month.",
  top_products: "Best-selling products by revenue, with units sold.",
  top_customers: "Customers who spent the most, with their number of orders.",
  revenue_by_category: "Revenue for each product category.",
  revenue_by_city: "Revenue by the city each customer is in now.",
  average_order_value: "Number of orders, total revenue and the average order value.",
  repeat_customers: "How often each customer ordered, with their first and last order dates.",
  largest_orders: "The biggest single orders by value.",
  slow_moving_products: "Products that sold the fewest units, including any that never sold.",
  price_changes: "Products sold at more than one price, with the lowest and highest price paid.",
} as const;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];

export interface QuestionInput {
  orgId: string;
  /** Optional "YYYY-MM": only orders in that month. */
  month?: string;
  /** How many rows for "top" style questions. */
  limit: number;
}

/** Order lines with their order, plus any extra joins. The month filter is $2 (NULL = all months). */
const lines = (joins = "") => `
  FROM order_items i
  JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
  ${joins}
  WHERE i.org_id = $1
    AND ($2::text IS NULL OR to_char(o.order_date, 'YYYY-MM') = $2)`;

// Every join also matches org_id, so even a join can't reach another company's row.
const PRODUCT = "JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id";
const CUSTOMER = "JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id";
const CATEGORY = "JOIN categories cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id";

const SQL: Record<QuestionName, string> = {
  monthly_revenue: `
    SELECT to_char(o.order_date, 'YYYY-MM') AS month,
           count(DISTINCT o.order_id)::int   AS orders,
           sum(i.quantity * i.unit_price)    AS revenue
    ${lines()}
    GROUP BY 1 ORDER BY 1`,
  top_products: `
    SELECT p.name AS product, sum(i.quantity)::int AS units, sum(i.quantity * i.unit_price) AS revenue
    ${lines(PRODUCT)}
    GROUP BY p.name ORDER BY revenue DESC LIMIT $3`,
  top_customers: `
    SELECT c.name AS customer, c.city, count(DISTINCT o.order_id)::int AS orders, sum(i.quantity * i.unit_price) AS revenue
    ${lines(CUSTOMER)}
    GROUP BY c.name, c.city ORDER BY revenue DESC LIMIT $3`,
  revenue_by_category: `
    SELECT cat.name AS category, sum(i.quantity)::int AS units, sum(i.quantity * i.unit_price) AS revenue
    ${lines(`${PRODUCT} ${CATEGORY}`)}
    GROUP BY cat.name ORDER BY revenue DESC`,
  revenue_by_city: `
    SELECT c.city, count(DISTINCT c.customer_id)::int AS customers, sum(i.quantity * i.unit_price) AS revenue
    ${lines(CUSTOMER)}
    GROUP BY c.city ORDER BY revenue DESC`,
  average_order_value: `
    SELECT count(DISTINCT o.order_id)::int AS orders,
           sum(i.quantity * i.unit_price) AS revenue,
           round(sum(i.quantity * i.unit_price) / nullif(count(DISTINCT o.order_id), 0), 2) AS average_order_value
    ${lines()}`,
  repeat_customers: `
    SELECT c.name AS customer, count(DISTINCT o.order_id)::int AS orders,
           min(o.order_date)::text AS first_order, max(o.order_date)::text AS last_order
    ${lines(CUSTOMER)}
    GROUP BY c.name ORDER BY orders DESC, customer LIMIT $3`,
  largest_orders: `
    SELECT o.order_ref, o.order_date::text AS date, c.name AS customer,
           count(*)::int AS lines, sum(i.quantity * i.unit_price) AS value
    ${lines(CUSTOMER)}
    GROUP BY o.order_ref, o.order_date, c.name ORDER BY value DESC LIMIT $3`,
  // Starts from products with a LEFT JOIN, so a product that never sold still shows, with 0 units.
  slow_moving_products: `
    SELECT p.name AS product, coalesce(sum(s.quantity), 0)::int AS units
    FROM products p
    LEFT JOIN (
      SELECT i.org_id, i.product_id, i.quantity
      ${lines()}
    ) s ON s.org_id = p.org_id AND s.product_id = p.product_id
    WHERE p.org_id = $1
    GROUP BY p.name ORDER BY units, product LIMIT $3`,
  price_changes: `
    SELECT p.name AS product, p.list_price AS price_today,
           min(i.unit_price) AS lowest_paid, max(i.unit_price) AS highest_paid
    ${lines(PRODUCT)}
    GROUP BY p.name, p.list_price HAVING min(i.unit_price) <> max(i.unit_price) ORDER BY product`,
};

/** The SQL for a question (exported so tests can check every one filters by company). */
export function questionSql(name: QuestionName): string {
  return SQL[name];
}

export async function answerQuestion(db: Db, name: QuestionName, input: QuestionInput) {
  const text = questionSql(name);
  const params: unknown[] = [input.orgId, input.month ?? null];
  if (text.includes("$3")) params.push(input.limit);
  const { rows } = await db.query(text, params);
  return rows.map(numbersAsNumbers);
}

/** Postgres returns sums and prices as strings (exact decimals); give the model numbers. */
function numbersAsNumbers(row: Record<string, unknown>): Record<string, unknown> {
  const convert = (v: unknown): unknown =>
    typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : Array.isArray(v) ? v.map(convert) : v;
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, convert(v)]));
}

// ---------------------------------------------------------------------------------------
// compare_designs: the same question against the messy spreadsheet and the clean tables.

export const COMPARISONS = {
  customer_cities: "Where is each customer? The spreadsheet can give one customer several cities.",
  revenue_by_city: "Revenue by city. The spreadsheet splits a moved customer's revenue across two cities.",
  product_prices: "What does each product cost? The spreadsheet's price column disagrees with itself.",
  total_revenue: "Total revenue. Cells with several products can't be added up in the spreadsheet.",
} as const;

export type ComparisonName = keyof typeof COMPARISONS;
export const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];

const FLAT_SQL: Record<ComparisonName, string> = {
  customer_cities: `
    SELECT customer_name AS customer, array_agg(DISTINCT customer_city ORDER BY customer_city) AS cities, count(*)::int AS rows
    FROM staging.flat_sales WHERE org_id = $1 GROUP BY customer_name ORDER BY customer_name`,
  revenue_by_city: `
    SELECT customer_city AS city, sum(unit_price::numeric * quantity::int) AS revenue
    FROM staging.flat_sales WHERE org_id = $1 AND product NOT LIKE '%;%'
    GROUP BY customer_city ORDER BY revenue DESC`,
  product_prices: `
    SELECT product, array_agg(DISTINCT unit_price::numeric ORDER BY unit_price::numeric) AS prices_in_sheet
    FROM staging.flat_sales WHERE org_id = $1 AND product NOT LIKE '%;%'
    GROUP BY product ORDER BY product`,
  // Text columns can't be summed, and "1450; 520" can't even be turned into a number,
  // so a spreadsheet total silently leaves those rows out.
  total_revenue: `
    SELECT sum(unit_price::numeric * quantity::int) FILTER (WHERE product NOT LIKE '%;%') AS revenue_from_simple_rows,
           count(*) FILTER (WHERE product LIKE '%;%')::int AS rows_that_cannot_be_added
    FROM staging.flat_sales WHERE org_id = $1`,
};

const CLEAN_SQL: Record<ComparisonName, string> = {
  customer_cities: `
    SELECT name AS customer, ARRAY[city] AS cities FROM customers WHERE org_id = $1 ORDER BY name`,
  revenue_by_city: `
    SELECT c.city, sum(i.quantity * i.unit_price) AS revenue
    FROM order_items i
    JOIN orders o    ON o.org_id = i.org_id AND o.order_id = i.order_id
    JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    WHERE i.org_id = $1 GROUP BY c.city ORDER BY revenue DESC`,
  product_prices: `
    SELECT p.name AS product, p.list_price AS price_today,
           array_agg(DISTINCT i.unit_price ORDER BY i.unit_price) AS prices_paid
    FROM products p
    LEFT JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
    WHERE p.org_id = $1 GROUP BY p.name, p.list_price ORDER BY p.name`,
  total_revenue: `
    SELECT sum(quantity * unit_price) AS revenue FROM order_items WHERE org_id = $1`,
};

export async function compareDesigns(db: Db, name: ComparisonName, orgId: string) {
  const [flat, clean] = await Promise.all([db.query(FLAT_SQL[name], [orgId]), db.query(CLEAN_SQL[name], [orgId])]);
  return { spreadsheet: flat.rows.map(numbersAsNumbers), normalized: clean.rows.map(numbersAsNumbers) };
}

export function comparisonSql(name: ComparisonName): [string, string] {
  return [FLAT_SQL[name], CLEAN_SQL[name]];
}

// ---------------------------------------------------------------------------------------
// describe_schema: the clean tables, their columns and keys, read from Postgres itself.

export const SALES_TABLES = ["categories", "products", "customers", "orders", "order_items"] as const;

export async function describeSchema(db: Db) {
  const columns = await db.query<{ table_name: string; column_name: string; data_type: string; is_nullable: string }>(
    `SELECT table_name, column_name, data_type, is_nullable
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ANY($1)
      ORDER BY table_name, ordinal_position`,
    [SALES_TABLES],
  );
  const constraints = await db.query<{ table_name: string; kind: string; definition: string }>(
    `SELECT c.conrelid::regclass::text AS table_name,
            CASE c.contype WHEN 'p' THEN 'primary key' WHEN 'f' THEN 'foreign key' WHEN 'u' THEN 'unique' ELSE 'check' END AS kind,
            pg_get_constraintdef(c.oid) AS definition
       FROM pg_constraint c
      WHERE c.connamespace = 'public'::regnamespace AND c.conrelid::regclass::text = ANY($1)
      ORDER BY 1, 2, 3`,
    [SALES_TABLES],
  );
  return SALES_TABLES.map((table) => ({
    table,
    columns: columns.rows
      .filter((c) => c.table_name === table)
      .map((c) => ({ name: c.column_name, type: c.data_type, required: c.is_nullable === "NO" })),
    keys: constraints.rows.filter((k) => k.table_name === table && k.kind !== "check").map((k) => `${k.kind}: ${k.definition}`),
    rules: constraints.rows.filter((k) => k.table_name === table && k.kind === "check").map((k) => k.definition),
  }));
}

-- 0002: First normal form (1NF).
--
-- The rule: every cell holds ONE value, and every row is identified by a key.
-- What breaks it in staging.flat_sales:
--   * product, category, unit_price and quantity sometimes hold several values in one
--     cell ("Basmati Rice 5kg; Green Tea 200g" with "1450; 520" and "4; 2").
--   * every column is text, so dates aren't dates and prices aren't numbers.
--   * the only key, row_id, is just the spreadsheet's row number.
--
-- The fix: one row per product per order, with real types and a real key:
-- (org_id, order_ref, line_no) = "this company's order, line N".

CREATE TABLE staging.sales_1nf (
  org_id         text          NOT NULL,
  order_ref      text          NOT NULL,
  line_no        integer       NOT NULL CHECK (line_no > 0),
  order_date     date          NOT NULL,
  customer_name  text          NOT NULL,
  customer_email text          NOT NULL,
  customer_city  text          NOT NULL,
  product        text          NOT NULL,
  category       text          NOT NULL,
  unit_price     numeric(12,2) NOT NULL CHECK (unit_price >= 0),
  quantity       integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_ref, line_no)
);

INSERT INTO staging.sales_1nf
WITH split AS (
  -- unnest() with several arrays walks them side by side, so the 2nd product keeps the
  -- 2nd category, 2nd price and 2nd quantity. A one-value cell becomes a one-item array.
  SELECT f.row_id, f.org_id, f.order_ref, f.order_date, f.customer_name, f.customer_email, f.customer_city,
         trim(x.product) AS product, trim(x.category) AS category, trim(x.price) AS price, trim(x.qty) AS qty, x.n
  FROM staging.flat_sales AS f
  CROSS JOIN LATERAL unnest(
    string_to_array(f.product, ';'),
    string_to_array(f.category, ';'),
    string_to_array(f.unit_price, ';'),
    string_to_array(f.quantity, ';')
  ) WITH ORDINALITY AS x(product, category, price, qty, n)
)
SELECT org_id,
       order_ref,
       -- Number the lines of each order 1, 2, 3 in spreadsheet order.
       row_number() OVER (PARTITION BY org_id, order_ref ORDER BY row_id, n) AS line_no,
       order_date::date,
       customer_name,
       customer_email,
       customer_city,
       product,
       category,
       price::numeric(12,2),
       qty::integer
FROM split;

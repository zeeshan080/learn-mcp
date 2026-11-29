-- 0003: Second normal form (2NF).
--
-- The rule: (in 1NF, and) every non-key column depends on the WHOLE key, not part of it.
-- What breaks it in staging.sales_1nf, whose key is (org_id, order_ref, line_no):
--   order_date, customer_name, customer_email and customer_city depend only on
--   (org_id, order_ref), the order. Every line of an order repeats them.
--
-- The fix: the order's own facts move to one row per order; the lines keep only what
-- depends on the whole line key, and point to their order with a foreign key.

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_ref      text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_ref)
);

CREATE TABLE staging.order_lines_2nf (
  org_id     text          NOT NULL,
  order_ref  text          NOT NULL,
  line_no    integer       NOT NULL CHECK (line_no > 0),
  product    text          NOT NULL,
  category   text          NOT NULL,
  unit_price numeric(12,2) NOT NULL CHECK (unit_price >= 0),
  quantity   integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_ref, line_no),
  -- The foreign key includes org_id, so a line can only point at an order of its own company.
  FOREIGN KEY (org_id, order_ref) REFERENCES staging.orders_2nf (org_id, order_ref)
);

-- One row per order. Every line of an order carries the same date and customer, so
-- DISTINCT collapses them. (If two lines disagreed, this would fail on the primary key:
-- a good thing, because it would mean the spreadsheet contradicts itself.)
INSERT INTO staging.orders_2nf
SELECT DISTINCT org_id, order_ref, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf;

INSERT INTO staging.order_lines_2nf
SELECT org_id, order_ref, line_no, product, category, unit_price, quantity
FROM staging.sales_1nf;

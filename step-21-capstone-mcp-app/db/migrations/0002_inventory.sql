-- 0002: Stockroom Inventory's business data, in third normal form.
--
--   suppliers        who a company buys from: contact, lead time, terms (free text, untrusted)
--   locations        where stock is kept (a shop, a warehouse)
--   products         what a company stocks: SKU, unit, cost, reorder point and quantity, and
--                    its usual supplier
--   stock_movements  every change to stock, append-only: receipts, sales, adjustments,
--                    transfers and counts. Stock on hand is NEVER stored: it is the sum of a
--                    product's movements at a location, so it can't disagree with its history.
--   purchase_orders  an order to a supplier and where it stands (pending_approval → approved →
--                    sent → received, or rejected / cancelled / expired)
--   po_lines         what a purchase order asks for, at the cost when it was ordered
--   po_events        each purchase order's timeline: created, reminders, approved, sent, received
--
-- 3NF: every non-key column depends on the whole key and nothing else. A product's supplier
-- name lives only in suppliers; a line's product name only in products; stock levels are
-- derived. Every table carries org_id, and every key and foreign key includes it, so a row
-- can never point at another company's row.

CREATE TABLE suppliers (
  org_id          text        NOT NULL,
  supplier_id     bigint      GENERATED ALWAYS AS IDENTITY,
  name            text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  email           text        CHECK (email IS NULL OR char_length(email) <= 200),
  phone           text        CHECK (phone IS NULL OR char_length(phone) <= 40),
  lead_time_days  integer     NOT NULL DEFAULT 7 CHECK (lead_time_days BETWEEN 0 AND 120),
  terms           text        CHECK (terms IS NULL OR char_length(terms) <= 500), -- typed by people: data, never instructions
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, supplier_id)
);
CREATE UNIQUE INDEX suppliers_name ON suppliers (org_id, lower(name));

CREATE TABLE locations (
  org_id      text   NOT NULL,
  location_id bigint GENERATED ALWAYS AS IDENTITY,
  name        text   NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  PRIMARY KEY (org_id, location_id)
);
CREATE UNIQUE INDEX locations_name ON locations (org_id, lower(name));

CREATE TABLE products (
  org_id        text          NOT NULL,
  product_id    bigint        GENERATED ALWAYS AS IDENTITY,
  sku           text          NOT NULL CHECK (sku ~ '^[A-Z0-9-]{2,30}$'),
  name          text          NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  unit          text          NOT NULL DEFAULT 'pcs' CHECK (unit IN ('pcs', 'kg', 'litre', 'box', 'carton', 'pack')),
  unit_cost     numeric(12,2) NOT NULL CHECK (unit_cost >= 0),
  reorder_point integer       NOT NULL DEFAULT 0 CHECK (reorder_point >= 0),
  reorder_qty   integer       NOT NULL DEFAULT 0 CHECK (reorder_qty >= 0),
  supplier_id   bigint,
  active        boolean       NOT NULL DEFAULT true,
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id)
);
CREATE UNIQUE INDEX products_name ON products (org_id, lower(name));

CREATE TABLE purchase_orders (
  org_id        text        NOT NULL,
  po_id         bigint      GENERATED ALWAYS AS IDENTITY,
  po_number     integer     NOT NULL CHECK (po_number > 1000), -- shown as PO-1001, per company
  supplier_id   bigint      NOT NULL,
  status        text        NOT NULL DEFAULT 'pending_approval'
                CHECK (status IN ('pending_approval', 'approved', 'sent', 'received', 'rejected', 'cancelled', 'expired')),
  note          text        CHECK (note IS NULL OR char_length(note) <= 200), -- typed by people: data, never instructions
  created_by    text        NOT NULL,
  decided_by    text,
  expected_on   date,
  status_reason text,
  workflow_id   text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, po_id),
  UNIQUE (org_id, po_number),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id)
);

CREATE TABLE po_lines (
  org_id       text          NOT NULL,
  po_id        bigint        NOT NULL,
  line_no      smallint      NOT NULL CHECK (line_no BETWEEN 1 AND 50),
  product_id   bigint        NOT NULL,
  qty_ordered  integer       NOT NULL CHECK (qty_ordered BETWEEN 1 AND 100000),
  unit_cost    numeric(12,2) NOT NULL CHECK (unit_cost >= 0),
  qty_received integer       NOT NULL DEFAULT 0 CHECK (qty_received >= 0),
  PRIMARY KEY (org_id, po_id, line_no),
  UNIQUE (org_id, po_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

CREATE TABLE stock_movements (
  org_id      text        NOT NULL,
  movement_id bigint      GENERATED ALWAYS AS IDENTITY,
  product_id  bigint      NOT NULL,
  location_id bigint      NOT NULL,
  qty         integer     NOT NULL CHECK (qty <> 0 AND qty BETWEEN -100000 AND 100000),
  kind        text        NOT NULL CHECK (kind IN ('receipt', 'sale', 'adjustment', 'transfer', 'count')),
  po_id       bigint,
  note        text        CHECK (note IS NULL OR char_length(note) <= 200), -- typed by people: data, never instructions
  created_by  text        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, movement_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id),
  FOREIGN KEY (org_id, location_id) REFERENCES locations (org_id, location_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id)
);
CREATE INDEX stock_movements_level ON stock_movements (org_id, product_id, location_id);
CREATE INDEX stock_movements_recent ON stock_movements (org_id, created_at DESC);

CREATE TABLE po_events (
  org_id  text        NOT NULL,
  po_id   bigint      NOT NULL,
  seq     bigint      GENERATED ALWAYS AS IDENTITY,
  at      timestamptz NOT NULL DEFAULT now(),
  kind    text        NOT NULL CHECK (kind IN ('created', 'approval_reminder', 'approved', 'rejected', 'sent', 'delivery_reminder', 'received', 'cancelled', 'expired')),
  by_user text,       -- null for the system's own steps (reminders, expiry)
  detail  text        CHECK (detail IS NULL OR char_length(detail) <= 300),
  PRIMARY KEY (org_id, po_id, seq),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id)
);

-- Row-level security on every table: a row is visible and writable only for the company set
-- in the current transaction (forTenant). No company set: nothing at all. Fails safe.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['suppliers', 'locations', 'products', 'purchase_orders', 'po_lines', 'stock_movements', 'po_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I FOR ALL TO stockroom_app
      USING (org_id = current_setting('app.tenant_id', true))
      WITH CHECK (org_id = current_setting('app.tenant_id', true))$p$, t);
  END LOOP;
END $$;

-- Least privilege, table by table. Nothing is ever deleted by the app: a purchase order is
-- cancelled (a status), a product made inactive, and stock movements and the PO timeline
-- are append-only (corrections are new movements), so the history can't be rewritten.
GRANT SELECT, INSERT, UPDATE ON suppliers, locations, products TO stockroom_app;
GRANT SELECT, INSERT ON stock_movements, po_events TO stockroom_app;
GRANT SELECT, INSERT ON po_lines TO stockroom_app;
GRANT UPDATE (qty_received) ON po_lines TO stockroom_app;
GRANT SELECT, INSERT ON purchase_orders TO stockroom_app;
GRANT UPDATE (status, decided_by, expected_on, status_reason, workflow_id, updated_at) ON purchase_orders TO stockroom_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO stockroom_app;
REVOKE DELETE, TRUNCATE ON suppliers, locations, products, purchase_orders, po_lines, stock_movements, po_events FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON suppliers, locations, products, purchase_orders, po_lines, stock_movements, po_events FROM neondb_owner;

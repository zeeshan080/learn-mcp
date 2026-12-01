-- 0011: bulk order imports through a queue (step 12).
--
-- bulk_import_orders records an import here, splits the CSV rows into batches and puts them
-- on the order-imports queue. The queue consumer writes the orders and records every row's
-- outcome. Delivery is AT LEAST ONCE, so the same batch can arrive twice: the keys below
-- make a second delivery change nothing.

-- One row per import. Finished when every batch is done (or dead), or refused if the person
-- who started it lost the right to import while it ran.
CREATE TABLE imports (
  org_id        text        NOT NULL,
  import_id     uuid        NOT NULL,
  started_by    text        NOT NULL,  -- the user ID from the verified token
  started_at    timestamptz NOT NULL DEFAULT now(),
  total_rows    integer     NOT NULL CHECK (total_rows > 0),
  total_batches integer     NOT NULL CHECK (total_batches > 0),
  status        text        NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'refused')),
  status_reason text,
  finished_at   timestamptz,
  PRIMARY KEY (org_id, import_id)
);

-- One row per batch, so "finished" can be worked out without counting queue messages.
CREATE TABLE import_batches (
  org_id    text    NOT NULL,
  import_id uuid    NOT NULL,
  batch_no  integer NOT NULL CHECK (batch_no > 0),
  status    text    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'dead')),
  PRIMARY KEY (org_id, import_id, batch_no),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id) ON DELETE CASCADE
);

-- One row per CSV row: imported (with its order number) or failed (with a reason).
-- The primary key is what makes a retried batch safe: a row is recorded once.
CREATE TABLE import_rows (
  org_id    text    NOT NULL,
  import_id uuid    NOT NULL,
  row_no    integer NOT NULL CHECK (row_no > 0),  -- the CSV line number, header = line 1
  status    text    NOT NULL CHECK (status IN ('done', 'failed')),
  order_ref text,
  reason    text,
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id) ON DELETE CASCADE
);

-- Which import created an order, and the order's number in the customer's old system.
-- UNIQUE per company and import: a batch delivered twice can't create the order twice.
-- (Orders created in the chat leave both NULL, and NULLs never clash.)
ALTER TABLE orders ADD COLUMN import_id uuid;
ALTER TABLE orders ADD COLUMN source_ref text;
ALTER TABLE orders ADD CONSTRAINT orders_import_source_unique UNIQUE (org_id, import_id, source_ref);

-- Same row-level security as every business table (migration 0006).
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['imports', 'import_batches', 'import_rows']
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL TO stockroom_app
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t
    );
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %s TO stockroom_app', t);
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, stockroom_app, neondb_owner', t);
  END LOOP;
END
$$;

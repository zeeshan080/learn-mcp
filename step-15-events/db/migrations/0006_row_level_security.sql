-- 0006: Row-level security (book lessons 19.8 and 19.9).
--
-- Until now, keeping companies apart relied on every query remembering "org_id = $1".
-- From here, Postgres itself enforces it: a row is visible, and may be written, only if
-- its org_id equals the company set for the current transaction by forTenant().
--
--   ENABLE  turns row-level security on for the table.
--   FORCE   applies it to the table's owner too. (Our owner, neondb_owner, has BYPASSRLS on
--           Neon, so migrations and seeding still see everything: that role never serves
--           requests. The Worker's role, stockroom_app, has NOBYPASSRLS, so it can't escape.)
--
--   USING       which existing rows a query can see, update or delete.
--   WITH CHECK  which rows an INSERT or UPDATE may write. Without it, a company could
--               write a row labelled with another company's id.
--
-- current_setting('app.tenant_id', true) returns NULL when no company is set (the `true`
-- means "don't raise an error if missing"), and org_id = NULL is never true, so a query
-- that forgot forTenant() sees NOTHING. It fails safe.

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['categories', 'products', 'customers', 'orders', 'order_items', 'staging.flat_sales']
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL TO stockroom_app
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t
    );
  END LOOP;
END
$$;

-- The intermediate normalization tables from step 5 (staging.sales_1nf, orders_2nf,
-- order_lines_2nf) are not granted to stockroom_app at all, so it can't read them.
-- Lock them too, so a future GRANT can't open them up by accident.
ALTER TABLE staging.sales_1nf      ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.sales_1nf      FORCE ROW LEVEL SECURITY;
ALTER TABLE staging.orders_2nf     ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.orders_2nf     FORCE ROW LEVEL SECURITY;
ALTER TABLE staging.order_lines_2nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.order_lines_2nf FORCE ROW LEVEL SECURITY;

-- Lesson 19.10's other gaps:
--   * No SECURITY DEFINER functions, no views and no materialized views exist in our schemas
--     (a definer function or an ordinary view runs as its owner and would skip the policies).
--     test/data-matrix.test.ts checks this stays true.
--   * TRUNCATE ignores row-level security; migration 0005 revoked it from every role.
--   * Functions created later shouldn't be callable by everyone by default.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public, staging FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public, staging REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

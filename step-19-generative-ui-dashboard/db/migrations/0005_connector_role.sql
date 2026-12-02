-- 0005: a least-privilege role for the Worker.
--
-- Two roles, two jobs:
--   neondb_owner   runs migrations and seeding from my terminal. It owns the tables and,
--                  on Neon, has BYPASSRLS, so the Worker must never use it.
--   stockroom_app  is what the Worker (through Hyperdrive) connects as. It can read and
--                  write business ROWS, but can't create, change or drop tables, can't
--                  TRUNCATE, and has NOBYPASSRLS, so row-level security (0006) always applies.
--
-- The role is created WITHOUT a password and without LOGIN, so no secret is ever in git.
-- scripts/connector-url.ts gives it a fresh password on one branch and prints its
-- connection string, which goes straight into Hyperdrive or the local .env file.

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
  END IF;
END
$$;

-- Nobody but the owner may create objects in our schemas.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA staging FROM PUBLIC;
GRANT USAGE ON SCHEMA public, staging TO stockroom_app;

-- Reference data and history: read only.
GRANT SELECT ON categories, products, customers TO stockroom_app;
GRANT SELECT ON staging.flat_sales TO stockroom_app;
-- Orders: read and write (create_order). UPDATE/DELETE are not granted until a tool needs them.
GRANT SELECT, INSERT ON orders, order_items TO stockroom_app;
-- New order ids come from the identity sequence.
GRANT USAGE ON SEQUENCE orders_order_id_seq TO stockroom_app;
-- describe_schema only reads the system catalogs, which every role can read.
-- The migration log (public.schema_migrations) stays owner-only.

-- Row-level security doesn't apply to TRUNCATE, so nobody gets it: not the connector,
-- and not even the owner (an owner can revoke privileges from itself).
REVOKE TRUNCATE ON categories, products, customers, orders, order_items, staging.flat_sales FROM PUBLIC, stockroom_app, neondb_owner;

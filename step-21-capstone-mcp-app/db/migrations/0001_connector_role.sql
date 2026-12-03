-- 0001: a least-privilege role for the Worker (as in the sales server, step 6).
--
--   neondb_owner   runs migrations and seeding from my terminal. It owns the tables and, on
--                  Neon, has BYPASSRLS, so the Worker never uses it.
--   stockroom_app  is what the Worker connects as, through Hyperdrive. It reads and writes
--                  ROWS only, never TRUNCATE, never DDL, and has NOBYPASSRLS, so row-level
--                  security always applies. Created without a password or LOGIN: no secret
--                  is ever in git (scripts/connector-url.ts sets one per branch).

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
  END IF;
END
$$;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO stockroom_app;

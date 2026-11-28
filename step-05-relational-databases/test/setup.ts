import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Create Better Auth's tables in the test database (safe to run more than once).
// TEST_MIGRATIONS is read from ./migrations in vitest.config.ts.
await applyD1Migrations(env.AUTH_DB, (env as unknown as { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS);

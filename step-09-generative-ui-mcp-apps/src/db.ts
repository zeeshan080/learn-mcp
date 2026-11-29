/**
 * The connection to Neon Postgres, the business database (sales data), through Hyperdrive.
 *
 * Hyperdrive keeps a pool of warm connections close to Neon. The Worker still "opens" a
 * connection per tool call, but Hyperdrive hands it an existing one, so there is no fresh
 * TLS handshake to Singapore each time. The connection is made as the least-privilege
 * stockroom_app role (no BYPASSRLS), so row-level security always applies.
 *
 * Tools never use this directly: they go through forTenant() in tenant-db.ts, which sets
 * the company for one transaction.
 */
import { env } from "cloudflare:workers";
import pg from "pg";
import type { DatabaseBinding } from "./tenant";

export type Db = pg.Client;

/** Opens a connection through one of the Hyperdrive bindings (shared, or an enterprise company's own). */
export async function withDb<T>(binding: DatabaseBinding, work: (db: Db) => Promise<T>): Promise<T> {
  const db = new pg.Client({ connectionString: env[binding].connectionString });
  // A connection can report an error after we're done with it (for example when the socket
  // is already closed as we end it). Listening here keeps that from becoming an unhandled
  // error; a failure DURING the work still rejects the query and reaches the tool's guard.
  db.on("error", (error) => console.warn("database connection:", error.message));
  await db.connect();
  try {
    return await work(db);
  } finally {
    await db.end().catch(() => {});
  }
}

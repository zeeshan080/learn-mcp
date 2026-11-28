/**
 * The connection to Neon Postgres, the business database (sales data).
 *
 * A Worker can't keep anything between requests, so each tool call opens one connection,
 * runs its queries and closes it. Step 6 puts Cloudflare Hyperdrive in front, which keeps
 * a warm pool of connections close to Neon, so this stays fast without changing the code.
 */
import { env } from "cloudflare:workers";
import pg from "pg";

export type Db = pg.Client;

export async function withDb<T>(work: (db: Db) => Promise<T>): Promise<T> {
  const db = new pg.Client({ connectionString: env.DATABASE_URL });
  await db.connect();
  try {
    return await work(db);
  } finally {
    await db.end();
  }
}

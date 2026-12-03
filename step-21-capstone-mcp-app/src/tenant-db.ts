/**
 * forTenant: the ONLY way tools reach the business database. It is also the tenant router:
 * shared-tier companies reach the shared database, an enterprise company its own.
 *
 * It opens one transaction, tells Postgres which company this is, runs the tool's queries
 * and commits. Row-level security (migration 0006) then shows and accepts only that
 * company's rows, whatever the queries say.
 *
 *   set_config('app.tenant_id', $1, true)
 *     - $1 is the company from the VERIFIED TOKEN (ctx.orgId), passed as a parameter,
 *       never pasted into the SQL text and never taken from tool input.
 *     - `true` means "for this transaction only". Hyperdrive reuses connections between
 *       requests; a setting that outlived the transaction could hand the next request
 *       another company's rows (book lesson 19.9). With `true`, it ends at COMMIT/ROLLBACK.
 *
 * If anything fails, the whole transaction rolls back: a half-saved order can't happen.
 */
import { withDb, type Db } from "./db";
import type { TenantContext } from "./tenant";

import { span } from "./observability";

export async function forTenant<T>(ctx: TenantContext, work: (db: Db) => Promise<T>): Promise<T> {
  // The tenant router: the context says which database this company lives in (shared, or
  // its own). Tool code never knows which one it got.
  return span("db.transaction", { db: ctx.database, org: ctx.orgId, request: ctx.requestId }, () => withDb(ctx.database, async (db) => {
    await db.query("BEGIN");
    try {
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
      // If a vector search uses the shared HNSW index (migration 0009), keep searching until
      // enough of THIS company's rows pass the filter, in exact distance order, rather than
      // returning fewer matches because other companies' vectors were nearer. Transaction-only.
      await db.query("SELECT set_config('hnsw.iterative_scan', 'strict_order', true)");
      const result = await work(db);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK").catch(() => {});
      throw error;
    }
  }));
}

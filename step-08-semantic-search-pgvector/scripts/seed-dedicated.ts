/**
 * Sets up an enterprise (dedicated-tier) company's own database with the demo sales data,
 * and removes the demo company from that database, so it holds only this one company.
 *
 *   npm run db:seed:dedicated -- --org <organization id>
 *   (copies the demo data from OWNER_DATABASE_URL, the shared database, into
 *    OWNER_DATABASE_URL_ENTERPRISE, from the environment or .env)
 *
 * Then route the company there by adding its row to the tenants catalog (D1):
 *   npx wrangler d1 execute learn-mcp-auth-08 --remote --command \
 *     "INSERT INTO tenants (org_id, tier, database_binding) VALUES ('<id>', 'dedicated', 'HYPERDRIVE_ENTERPRISE')"
 */
import pg from "pg";
import { clearCompany, copyCompanyAcross } from "./copy-company.ts";
import { ownerDatabaseUrl } from "./env.ts";

const orgIndex = process.argv.indexOf("--org");
const orgId = orgIndex > 0 ? process.argv[orgIndex + 1] : undefined;
if (!orgId || orgId === "demo") {
  console.error("Usage: npm run db:seed:dedicated -- --org <organization id>   (not 'demo')");
  process.exit(1);
}

// The demo data lives in the SHARED database; a dedicated database holds only its company.
const shared = new pg.Client({ connectionString: ownerDatabaseUrl("OWNER_DATABASE_URL") });
const client = new pg.Client({ connectionString: ownerDatabaseUrl("OWNER_DATABASE_URL_ENTERPRISE") });
await Promise.all([shared.connect(), client.connect()]);
try {
  await client.query("BEGIN");
  await clearCompany(client, orgId);
  await copyCompanyAcross(shared, client, "demo", orgId);
  // A dedicated database holds one company: remove any demo rows left by migrations 0001-0004.
  await clearCompany(client, "demo");
  await client.query("COMMIT");
  const { rows } = await client.query<{ org_id: string; orders: number }>("SELECT org_id, count(*)::int AS orders FROM orders GROUP BY org_id");
  console.log(`The dedicated database now holds: ${rows.map((r) => `${r.org_id === orgId ? "this company" : r.org_id} (${r.orders} orders)`).join(", ")}`);
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  throw error;
} finally {
  await Promise.all([shared.end(), client.end()]);
}

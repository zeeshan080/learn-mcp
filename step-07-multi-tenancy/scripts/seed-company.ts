/**
 * Copies the demo company's sales data into a real company, so a signed-in account has
 * data to ask about.
 *
 *   npm run db:seed -- --org <organization id>
 *
 * Find your company's id in the auth database (D1):
 *   npx wrangler d1 execute learn-mcp-auth-07 --remote --command "SELECT id, name FROM organization"
 *
 * It copies the messy spreadsheet (staging.flat_sales, so compare_designs works) and every
 * clean table, keeping the same ids under the new org_id: because every key includes
 * org_id, the copies can't collide with the demo rows. It refuses to run if the company
 * already has sales data, so it never mixes into or overwrites real data.
 */
import pg from "pg";
import { companyHasOrders, copyCompany } from "./copy-company.ts";
import { ownerDatabaseUrl } from "./env.ts";

const orgIndex = process.argv.indexOf("--org");
const orgId = orgIndex > 0 ? process.argv[orgIndex + 1] : undefined;
if (!orgId || orgId === "demo") {
  console.error("Usage: npm run db:seed -- --org <organization id>   (not 'demo')");
  process.exit(1);
}


const client = new pg.Client({ connectionString: ownerDatabaseUrl() });
await client.connect();
try {
  const existing = await companyHasOrders(client, orgId);
  if (existing > 0) {
    console.error(`Company ${orgId} already has ${existing} orders. Nothing copied.`);
    process.exitCode = 1;
  } else {
    await client.query("BEGIN");
    await copyCompany(client, "demo", orgId);
    await client.query("COMMIT");
    console.log(`Copied the demo sales data into company ${orgId}.`);
  }
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  throw error;
} finally {
  await client.end();
}

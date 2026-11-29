/**
 * Runs once in Node before the tests (not inside the Worker runtime). As the database
 * OWNER, it resets the test companies to fresh copies of the demo data:
 *
 *   Shared database (dev branch):
 *     test-a   the shared-tier company most tests act as (reads)
 *     test-b   another shared-tier company: its rows must never reach test-a
 *     test-w   where write tests create orders, so reads stay predictable
 *   Enterprise database (its own Neon project, dev branch):
 *     test-ent the dedicated-tier company. It has NO rows in the shared database, so if the
 *              router ever sent it there, it would see nothing.
 *
 * The tests themselves run as the least-privilege stockroom_app role, through Hyperdrive.
 */
import pg from "pg";
import { clearCompany, copyCompany } from "../scripts/copy-company.ts";
import { ownerDatabaseUrl } from "../scripts/env.ts";

async function reset(url: string, companies: string[]) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("BEGIN");
    for (const org of companies) {
      await clearCompany(client, org);
      await copyCompany(client, "demo", org);
    }
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
}

export default async function setup() {
  await reset(ownerDatabaseUrl(), ["test-a", "test-b", "test-w"]);
  await reset(ownerDatabaseUrl("OWNER_DATABASE_URL_ENTERPRISE"), ["test-ent"]);
}

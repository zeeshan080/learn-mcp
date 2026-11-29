/**
 * Runs once in Node before the tests (not inside the Worker runtime). As the database
 * OWNER, it resets three test companies on the dev branch to fresh copies of the demo data:
 *
 *   test-a  the company most tests act as (reads)
 *   test-b  "another company": its rows must never appear in test-a's answers
 *   test-w  where create_order tests write, so reads stay predictable
 *
 * The tests themselves then run as the least-privilege stockroom_app role, through
 * Hyperdrive, exactly like the deployed Worker.
 */
import pg from "pg";
import { clearCompany, copyCompany } from "../scripts/copy-company.ts";
import { ownerDatabaseUrl } from "../scripts/env.ts";

export const TEST_COMPANIES = ["test-a", "test-b", "test-w"];

export default async function setup() {
  const client = new pg.Client({ connectionString: ownerDatabaseUrl() });
  await client.connect();
  try {
    await client.query("BEGIN");
    for (const org of TEST_COMPANIES) {
      await clearCompany(client, org);
      await copyCompany(client, "demo", org);
    }
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
}

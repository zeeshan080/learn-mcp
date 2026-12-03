/**
 * Runs once in Node before the tests (not in the Worker runtime). As the database OWNER, it
 * resets the test companies on the step-21-dev branch to fresh sample data:
 *
 *   test-a   a grocery distributor most tests read from
 *   test-b   a hardware shop: a different business, whose rows must never reach test-a
 *   test-w   a grocery distributor where write tests change things, so reads stay predictable
 *
 * The tests themselves run as the least-privilege stockroom_app role, through Hyperdrive.
 */
import pg from "pg";
import { ownerDatabaseUrl } from "../scripts/env.ts";
import { seedCompany } from "../scripts/seed.ts";

export default async function setup() {
  const client = new pg.Client({ connectionString: ownerDatabaseUrl() });
  await client.connect();
  try {
    await client.query("BEGIN");
    await seedCompany(client, "test-a", "grocery");
    await seedCompany(client, "test-b", "hardware");
    await seedCompany(client, "test-w", "grocery");
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
}

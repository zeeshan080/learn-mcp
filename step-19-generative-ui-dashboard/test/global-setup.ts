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
import { clearCompany, copyCompany, copyCompanyAcross } from "../scripts/copy-company.ts";
import { loadKnowledge } from "../scripts/knowledge.ts";
import { testEmbed } from "../src/embedding-core.ts";
import { ownerDatabaseUrl } from "../scripts/env.ts";

/** Each test company's policy profile: test-a (standard, 10%) and test-b (premium, 15%) share a database. */
const PROFILES: Record<string, string> = { "test-a": "standard", "test-b": "premium", "test-w": "standard", "test-ent": "premium" };

async function reset(url: string, companies: string[]) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("BEGIN");
    for (const org of companies) {
      await clearCompany(client, org);
      await copyCompany(client, "demo", org);
      // Policies and product descriptions, embedded with the deterministic test embedder.
      await loadKnowledge(client, org, PROFILES[org]!, async (texts) => testEmbed(texts));
    }
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
}

/**
 * The dedicated company's database holds no demo company (a dedicated database keeps only
 * its own company), so test-ent is copied from the SHARED database's demo data.
 */
async function resetDedicated(sharedUrl: string, dedicatedUrl: string, org: string) {
  const shared = new pg.Client({ connectionString: sharedUrl });
  const dedicated = new pg.Client({ connectionString: dedicatedUrl });
  await Promise.all([shared.connect(), dedicated.connect()]);
  try {
    await dedicated.query("BEGIN");
    await clearCompany(dedicated, org);
    await copyCompanyAcross(shared, dedicated, "demo", org);
    await loadKnowledge(dedicated, org, PROFILES[org]!, async (texts) => testEmbed(texts));
    await dedicated.query("COMMIT");
  } finally {
    await Promise.all([shared.end(), dedicated.end()]);
  }
}

export default async function setup() {
  await reset(ownerDatabaseUrl(), ["test-a", "test-b", "test-w"]);
  await resetDedicated(ownerDatabaseUrl(), ownerDatabaseUrl("OWNER_DATABASE_URL_ENTERPRISE"), "test-ent");
}

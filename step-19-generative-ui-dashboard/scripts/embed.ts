/**
 * Loads a company's sales policies (one passage per rule) and product descriptions, with
 * embeddings, into its database.
 *
 *   npm run embed -- --org <organization id> --profile standard            (shared database)
 *   npm run embed -- --org <organization id> --profile premium --dedicated (enterprise database)
 *   add --embedder test-hash to use the deterministic test embedder instead of bge-m3
 *
 * The profiles are data/policies/standard.json (discounts up to 10%) and premium.json (up to 15%).
 */
import pg from "pg";
import { testEmbed } from "../src/embedding-core.ts";
import { embedWithBgeM3 } from "./ai-rest.ts";
import { ownerDatabaseUrl } from "./env.ts";
import { loadKnowledge } from "./knowledge.ts";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const orgId = arg("org");
const profile = arg("profile");
if (!orgId || !profile) {
  console.error("Usage: npm run embed -- --org <id> --profile standard|premium [--dedicated] [--embedder test-hash]");
  process.exit(1);
}
const embedder = arg("embedder") === "test-hash" ? async (t: string[]) => testEmbed(t) : embedWithBgeM3;
const url = ownerDatabaseUrl(process.argv.includes("--dedicated") ? "OWNER_DATABASE_URL_ENTERPRISE" : "OWNER_DATABASE_URL");

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query("BEGIN");
  const loaded = await loadKnowledge(client, orgId, profile, embedder);
  await client.query("COMMIT");
  console.log(`Loaded ${loaded.passages} policy passages and ${loaded.products} product descriptions for ${orgId} (${profile}).`);
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  throw error;
} finally {
  await client.end();
}

/**
 * Gives the stockroom_app role (migration 0005) a fresh random password and LOGIN on the
 * branch that OWNER_DATABASE_URL points at, then prints the role's connection string.
 *
 * The output contains a password, so never paste it anywhere: pipe it straight on.
 *   Production (Hyperdrive in front of the step-06 branch):
 *     OWNER_DATABASE_URL="$(npx neonctl connection-string step-06)" \
 *       node scripts/connector-url.ts | xargs -I{} npx wrangler hyperdrive create learn-mcp-step-06 --connection-string={} --caching-disabled
 *   Local development (the step-06-dev branch from .env):
 *     echo "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=$(node scripts/connector-url.ts)" >> .env
 *
 * Running it again rotates the password, so whatever used the old one must be updated.
 */
import pg from "pg";
import { ownerDatabaseUrl } from "./env.ts";

const ownerUrl = new URL(ownerDatabaseUrl());
// 24 random bytes as hex: long, and safe inside a URL and a SQL string.
const password = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, "0")).join("");

const client = new pg.Client({ connectionString: ownerUrl.toString() });
await client.connect();
try {
  // ALTER ROLE can't take $1 parameters; the password is hex only, so it can't break out of the quotes.
  await client.query(`ALTER ROLE stockroom_app WITH LOGIN PASSWORD '${password}'`);
} finally {
  await client.end();
}

const connector = new URL(ownerUrl);
connector.username = "stockroom_app";
connector.password = password;
// Hyperdrive does its own pooling, so it connects to Neon's direct endpoint, not "-pooler".
connector.hostname = connector.hostname.replace("-pooler.", ".");
connector.searchParams.set("sslmode", "require");
connector.searchParams.delete("channel_binding");
process.stdout.write(connector.toString());

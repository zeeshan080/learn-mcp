/**
 * Applies the numbered SQL files in db/migrations/ to Neon, in order, each in its own
 * transaction, and records each one in public.schema_migrations so it never runs twice.
 *
 *   npm run db:migrate            uses OWNER_DATABASE_URL from the environment, or from .env
 *   npm run db:migrate -- --status   lists which files have run, without running anything
 *
 * To migrate another branch, pass its connection string for this run only:
 *   OWNER_DATABASE_URL="$(npx neonctl connection-string step-06 --pooled)" npm run db:migrate
 */
import { readdirSync, readFileSync } from "node:fs";
import pg from "pg";
import { ownerDatabaseUrl } from "./env.ts";

const folder = new URL("../db/migrations/", import.meta.url);


const client = new pg.Client({ connectionString: ownerDatabaseUrl() });
await client.connect();
try {
  await client.query(
    "CREATE TABLE IF NOT EXISTS public.schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  const done = new Set((await client.query<{ name: string }>("SELECT name FROM public.schema_migrations")).rows.map((r) => r.name));
  // Files run in name order, so their numbers (0001_, 0002_ ...) set the order.
  const files = readdirSync(folder).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();

  if (process.argv.includes("--status")) {
    for (const f of files) console.log(`${done.has(f) ? "✔ applied" : "· pending"}  ${f}`);
  } else {
    let ran = 0;
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = readFileSync(new URL(file, folder), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO public.schema_migrations (name) VALUES ($1)", [file]);
        await client.query("COMMIT");
        console.log(`✔ ${file}`);
        ran++;
      } catch (error) {
        // All or nothing: a failed file leaves the database exactly as it was.
        await client.query("ROLLBACK");
        console.error(`✘ ${file}: ${(error as Error).message}`);
        process.exitCode = 1;
        break;
      }
    }
    console.log(ran ? `Applied ${ran} migration(s).` : "Nothing to apply: the database is up to date.");
  }
} finally {
  await client.end();
}

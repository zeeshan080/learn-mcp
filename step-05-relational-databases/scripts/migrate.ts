/**
 * Applies the numbered SQL files in db/migrations/ to Neon, in order, each in its own
 * transaction, and records each one in public.schema_migrations so it never runs twice.
 *
 *   npm run db:migrate            uses DATABASE_URL from the environment, or from .dev.vars
 *   npm run db:migrate -- --status   lists which files have run, without running anything
 *
 * To migrate another branch, pass its connection string for this run only:
 *   DATABASE_URL="$(npx neonctl connection-string step-05 --pooled)" npm run db:migrate
 */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import pg from "pg";

const folder = new URL("../db/migrations/", import.meta.url);

function databaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const devVars = new URL("../.dev.vars", import.meta.url);
  if (existsSync(devVars)) {
    const line = readFileSync(devVars, "utf8").split("\n").find((l) => l.startsWith("DATABASE_URL="));
    if (line) return line.slice("DATABASE_URL=".length).trim();
  }
  throw new Error("Set DATABASE_URL, or put it in .dev.vars.");
}

// Neon strings say sslmode=require; verify-full also checks the server's certificate (and silences pg's warning).
const client = new pg.Client({ connectionString: databaseUrl().replace("sslmode=require", "sslmode=verify-full") });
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

/**
 * Runs the numbered migrations on EVERY tenant database: the shared one and each
 * enterprise company's own. With the same migrations everywhere, tool code never needs
 * to know which tier a company is on.
 *
 * It finds the databases from every OWNER_DATABASE_URL* setting, in the environment first,
 * then in .env:
 *   OWNER_DATABASE_URL              the shared database
 *   OWNER_DATABASE_URL_ENTERPRISE   the enterprise company's own database
 *
 *   npm run db:migrate:all                 (dev branches, from .env)
 *   OWNER_DATABASE_URL=... OWNER_DATABASE_URL_ENTERPRISE=... npm run db:migrate:all   (production)
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const NAME = /^OWNER_DATABASE_URL(_[A-Z0-9_]+)?$/;
const databases = new Map<string, string>();

const envFile = join(import.meta.dirname, "..", ".env");
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, "utf8").split("\n")) {
    const [key, ...rest] = line.split("=");
    if (key && NAME.test(key) && rest.length) databases.set(key, rest.join("=").trim());
  }
}
for (const [key, value] of Object.entries(process.env)) {
  if (NAME.test(key) && value) databases.set(key, value); // the environment wins over .env
}

let failed = 0;
for (const [name, url] of databases) {
  console.log(`\n== ${name}`);
  const run = spawnSync("node", [join(import.meta.dirname, "migrate.ts")], {
    env: { ...process.env, OWNER_DATABASE_URL: url },
    stdio: "inherit",
  });
  if (run.status !== 0) failed++;
}
console.log(failed ? `\n${failed} database(s) failed.` : `\nAll ${databases.size} database(s) are up to date.`);
process.exitCode = failed ? 1 : 0;

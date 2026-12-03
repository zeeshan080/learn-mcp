/**
 * Reads the owner connection string for the database scripts: from the environment, or
 * from the git-ignored .env file. Only the scripts use it; the Worker connects through
 * Hyperdrive as the least-privilege stockroom_app role.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function ownerDatabaseUrl(name = "OWNER_DATABASE_URL"): string {
  const fromEnv = process.env[name];
  // Step 18: a staging or production command (LEARN_MCP_TARGET set by its npm script) must get its
  // settings from .env.<environment> or CI secrets, never fall back to the dev branch in .env.
  const target = process.env.LEARN_MCP_TARGET;
  if (target && target !== "local" && !fromEnv) throw new Error(`Set ${name} for ${target}: in .env.${target} locally, or as a CI secret.`);
  const file = join(import.meta.dirname, "..", ".env");
  const fromFile = !target && existsSync(file)
    ? readFileSync(file, "utf8").split("\n").find((l: string) => l.startsWith(`${name}=`))?.slice(name.length + 1).trim()
    : undefined;
  const url = fromEnv || fromFile;
  if (!url) throw new Error(`Set ${name}, or put it in .env.`);
  // Neon strings say sslmode=require; verify-full also checks the server's certificate.
  return url.replace("sslmode=require", "sslmode=verify-full");
}

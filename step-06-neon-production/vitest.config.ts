import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/** The local Hyperdrive connection (stockroom_app on the dev branch), from the git-ignored .env. */
function localHyperdrive(): string {
  const line = readFileSync(join(import.meta.dirname, ".env"), "utf8")
    .split("\n")
    .find((l: string) => l.startsWith("CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE="));
  const url = line?.split("=").slice(1).join("=").trim();
  if (!url) throw new Error("Put CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .env (see .env.example).");
  return url;
}

// Runs the tests inside the real Workers runtime (workerd), using this step's wrangler config.
// Tests reach the Neon dev branch exactly as the Worker does: as stockroom_app.
// The auth database starts empty in tests, so its migrations are read here and applied
// by test/setup.ts before any test runs.
// Wrangler reads this from the environment while it loads wrangler.jsonc, so set it first.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = localHyperdrive();

export default defineConfig(async () => ({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
          BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else",
          BETTER_AUTH_URL: "http://localhost:8787",
        },
      },
    }),
  ],
  // Tests talk to Neon in Singapore over the internet, so give them time.
  test: { globalSetup: ["./test/global-setup.ts"], setupFiles: ["./test/setup.ts"], testTimeout: 60_000 },
}));

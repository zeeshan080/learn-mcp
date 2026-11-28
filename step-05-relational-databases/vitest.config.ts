import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), using this step's wrangler config.
// The auth database starts empty in tests, so its migrations are read here and applied
// by test/setup.ts before any test runs.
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
  // Each tool call opens a fresh connection to Neon in Singapore (Hyperdrive arrives in
  // step 6), so tests that make many calls need more than the default 5 seconds.
  test: { setupFiles: ["./test/setup.ts"], testTimeout: 60_000 },
}));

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
  test: { setupFiles: ["./test/setup.ts"] },
}));

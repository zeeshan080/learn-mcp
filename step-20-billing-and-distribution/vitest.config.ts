import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/** A local Hyperdrive connection (stockroom_app on a dev branch), from the git-ignored .env. */
function localHyperdrive(binding: string): string {
  const name = `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}=`;
  const line = readFileSync(join(import.meta.dirname, ".env"), "utf8")
    .split("\n")
    .find((l: string) => l.startsWith(name));
  const url = line?.slice(name.length).trim();
  if (!url) throw new Error(`Put ${name.slice(0, -1)} in .env (see .env.example).`);
  return url;
}

// Runs the tests inside the real Workers runtime (workerd), using this step's wrangler config.
// Tests reach the Neon dev branch exactly as the Worker does: as stockroom_app.
// The auth database starts empty in tests, so its migrations are read here and applied
// by test/setup.ts before any test runs.
// Wrangler reads these from the environment while it loads wrangler.jsonc, so set them first:
// the shared database and the enterprise company's own (both their dev branches).
for (const binding of ["HYPERDRIVE", "HYPERDRIVE_ENTERPRISE"]) {
  process.env[`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`] = localHyperdrive(binding);
}

// 60 seconds locally. CI sets TEST_TIMEOUT_MS higher: GitHub's machines are in the US and the
// Neon test branches in Singapore, so each database round trip takes about 4 times longer there.
const timeoutMs = Number(process.env.TEST_TIMEOUT_MS) || 60_000;

export default defineConfig(async () => ({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Step 17: no live Cloudflare connection in tests. The only remote binding is Workers AI,
      // which tests never call (they use the offline "test-hash" embedder), and CI machines
      // aren't signed in to Cloudflare.
      remoteBindings: false,
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
          BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else",
          // Step 16: the confirmation seal key (at least 32 bytes) and enforced scopes in tests.
          CONFIRM_HMAC_KEY: "test-only-confirm-key-0123456789abcdef-0123456789",
          SCOPE_MODE: "enforce",
          // Step 17: turns the eval-only sign-in on in tests (test value only).
          EVAL_TOKEN_SECRET: "test-only-eval-token-secret-0123456789abcdef",
          // Step 20: tests never reach Stripe (stripeTransport is replaced); the webhook secret
          // is what the tests sign their fake Stripe events with.
          STRIPE_SECRET_KEY: "sk_test_vitest_fake",
          STRIPE_WEBHOOK_SECRET: "whsec_vitest_fake_secret_0123456789",
          BETTER_AUTH_URL: "http://localhost:8787",
          // The deterministic test embedder: no network, the same numbers every run.
          EMBEDDER: "test-hash",
        },
      },
    }),
  ],
  // Tests talk to Neon in Singapore over the internet, so give them time.
  test: { globalSetup: ["./test/global-setup.ts"], setupFiles: ["./test/setup.ts"], testTimeout: timeoutMs, hookTimeout: timeoutMs },
}));

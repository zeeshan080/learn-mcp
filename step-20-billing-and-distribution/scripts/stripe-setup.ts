/**
 * Step 20: sets up Stripe (TEST MODE ONLY) for one environment. `npm run stripe:setup -- staging|production`
 *
 *   1. The Pro and Team products and monthly prices, found again by their lookup keys
 *      (stockroom_pro_monthly, stockroom_team_monthly), so running this twice creates nothing new.
 *   2. A webhook endpoint at <environment>/billing/webhook for the three events the server
 *      handles. Stripe shows an endpoint's signing secret only when it is created, so an
 *      existing endpoint for the same address is replaced.
 *   3. The Worker's secrets STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET (wrangler secret bulk,
 *      from a temporary file that is deleted at once). Nothing secret is printed.
 *
 * Reads STRIPE_SECRET_KEY from the environment or the git-ignored .env. Refuses a live key.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const environment = process.argv[2];
if (environment !== "staging" && environment !== "production") {
  console.error("Usage: npm run stripe:setup -- staging|production");
  process.exit(2);
}
const WORKER = environment === "production" ? "learn-mcp-step-20" : "learn-mcp-step-20-staging";
const WEBHOOK_URL = `https://${WORKER}.zeeshan080.workers.dev/billing/webhook`;
const EVENTS = ["checkout.session.completed", "customer.subscription.updated", "customer.subscription.deleted"];
const PLANS = [
  { id: "pro", name: "Stockroom Pro", cents: 2900, description: "5,000 units a month, year-end reports and bulk imports" },
  { id: "team", name: "Stockroom Team", cents: 9900, description: "25,000 units a month, year-end reports and bulk imports" },
];

function setting(name: string): string | undefined {
  if (process.env[name]) return process.env[name];
  const file = join(import.meta.dirname, "..", ".env");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").find((l) => l.startsWith(`${name}=`))?.slice(name.length + 1).trim() : undefined;
}

const key = setting("STRIPE_SECRET_KEY") ?? "";
if (!/^(sk|rk)_test_/.test(key)) {
  console.error("STRIPE_SECRET_KEY must be a Stripe TEST key (sk_test_...), in .env. Live keys are refused.");
  process.exit(1);
}

async function stripe<T>(method: "GET" | "POST" | "DELETE", path: string, params: [string, string][] = []): Promise<T> {
  const body = params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
  const response = await fetch(`https://api.stripe.com/v1/${path}${method === "GET" && body ? `?${body}` : ""}`, {
    method,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/x-www-form-urlencoded" },
    body: method === "POST" ? body : undefined,
  });
  const json = (await response.json()) as T & { error?: { message?: string } };
  if (!response.ok) throw new Error(`Stripe ${method} ${path}: ${json.error?.message ?? response.status}`);
  return json;
}

async function main() {
  // 1. Products and prices (test mode).
  for (const plan of PLANS) {
    const lookup = `stockroom_${plan.id}_monthly`;
    const found = await stripe<{ data: { id: string }[] }>("GET", "prices", [["lookup_keys[]", lookup], ["active", "true"]]);
    if (found.data[0]) {
      console.log(`price ${lookup}: already there (${found.data[0].id})`);
      continue;
    }
    const product = await stripe<{ id: string }>("POST", "products", [["name", plan.name], ["description", plan.description], ["metadata[plan_id]", plan.id]]);
    const price = await stripe<{ id: string }>("POST", "prices", [
      ["product", product.id], ["unit_amount", String(plan.cents)], ["currency", "usd"], ["recurring[interval]", "month"], ["lookup_key", lookup],
    ]);
    console.log(`price ${lookup}: created (${price.id}, $${plan.cents / 100}/month)`);
  }

  // 2. The webhook endpoint for this environment (replaced if it exists: its secret can't be read back).
  const endpoints = await stripe<{ data: { id: string; url: string }[] }>("GET", "webhook_endpoints", [["limit", "100"]]);
  for (const old of endpoints.data.filter((e) => e.url === WEBHOOK_URL)) {
    await stripe("DELETE", `webhook_endpoints/${old.id}`);
    console.log(`webhook: replaced the old endpoint ${old.id}`);
  }
  const endpoint = await stripe<{ id: string; secret: string }>("POST", "webhook_endpoints", [
    ["url", WEBHOOK_URL], ["description", `Stockroom ${environment} (step 20)`], ...EVENTS.map((e) => ["enabled_events[]", e] as [string, string]),
  ]);
  console.log(`webhook: ${endpoint.id} → ${WEBHOOK_URL} (${EVENTS.join(", ")})`);

  // 3. The Worker's secrets, through a temporary file that never outlives this command.
  const dir = mkdtempSync(join(tmpdir(), "stripe-"));
  const file = join(dir, "secrets.json");
  try {
    writeFileSync(file, JSON.stringify({ STRIPE_SECRET_KEY: key, STRIPE_WEBHOOK_SECRET: endpoint.secret }), { mode: 0o600 });
    execFileSync("npx", ["wrangler", "secret", "bulk", file, "--env", environment!], { stdio: ["ignore", "ignore", "inherit"] });
    console.log(`secrets: STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET set on ${WORKER}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

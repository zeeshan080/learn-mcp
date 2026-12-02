/**
 * Step 17: the automated eval. `npm run evals`
 *
 * Sends each prompt in evals/prompts.json to the Claude API (claude-sonnet-5-5) with this
 * step's live server attached through the MCP connector, and checks which tool Claude chose
 * first. Writes evals/results-<date>.md (a table) and .json, and prints the real cost.
 *
 * Needs, in the git-ignored .env (never in the Worker):
 *   ANTHROPIC_API_KEY   your key (or an `ant auth login` profile)
 *   EVAL_TOKEN_SECRET   the same value as the Worker's EVAL_TOKEN_SECRET secret
 * Optional: EVAL_SERVER (defaults to the step 20 staging Worker), EVAL_ONLY=id1,id2 to run a subset,
 * EVAL_MIN_PASS_RATE (default 0.9), EVAL_SET=tools|dashboard|all (default all).
 *
 * Step 19: a second set, evals/dashboard-prompts.json (intent-driven UI). For those prompts the
 * check is the tool, so the widget it opens, and for show_sales_dashboard the period and the
 * panels it must include (a subset: extra panels are fine).
 *
 * Step 18: `npm run evals` reads EVAL_TOKEN_SECRET from .env.staging (CI passes both as secrets),
 * and the release gate: the script exits with an error when the pass rate falls below
 * EVAL_MIN_PASS_RATE, so CI stops before the production approval.
 *
 * The connector really runs the chosen tools, so the evals sign in as a dedicated eval user in
 * a dedicated eval company (src/eval-token.ts): nothing touches a real company, and destructive
 * tools stop at their confirmation step.
 */
import Anthropic from "@anthropic-ai/sdk";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const MODEL = "claude-sonnet-5-5";
const PRICE = { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 }; // $ per million tokens (Sonnet 5.5)
const SERVER = process.env.EVAL_SERVER ?? "https://learn-mcp-step-20-staging.zeeshan080.workers.dev";
// 30 prompts: 0.9 allows 3 misses. Step 17's baseline was 30 of 30, so a drop below 27 is a
// real regression in tool names, descriptions or schemas, not noise.
const MIN_PASS_RATE = Number(process.env.EVAL_MIN_PASS_RATE ?? "0.9");

function fromDotEnv(name: string): string | undefined {
  const file = join(root, ".env");
  if (process.env[name]) return process.env[name];
  if (!existsSync(file)) return undefined;
  return readFileSync(file, "utf8").split("\n").find((l) => l.startsWith(`${name}=`))?.slice(name.length + 1).trim();
}

type EvalPrompt = { id: string; who?: string; prompt: string; expect: string[]; args?: Record<string, unknown>; widget?: string; period?: string; panels?: Record<string, unknown>[] };

/** Which widget each tool opens (null: plain text). The dashboard set is judged on this too. */
const WIDGET_OF: Record<string, string> = {
  list_orders: "orders-table",
  get_sales_summary: "sales-chart",
  open_order_form: "order-form",
  generate_sales_report: "task-status",
  get_report_status: "task-status",
  show_sales_dashboard: "dashboard",
};

/** Does `actual` contain everything in `expected`? Arrays: each expected item is in actual. */
function covers(expected: unknown, actual: unknown): boolean {
  if (Array.isArray(expected)) return Array.isArray(actual) && expected.every((e) => actual.some((a) => covers(e, a)));
  if (expected && typeof expected === "object") {
    if (!actual || typeof actual !== "object") return false;
    return Object.entries(expected).every(([k, v]) => covers(v, (actual as Record<string, unknown>)[k]));
  }
  if (typeof expected === "string" && typeof actual === "string") return expected.toLowerCase() === actual.toLowerCase();
  return expected === actual;
}
type Outcome = {
  id: string;
  prompt: string;
  expected: string;
  chosen: string | null;
  widget: string | null;
  args: Record<string, unknown> | null;
  pass: boolean;
  why: string;
  ms: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
};

/** A short-lived token for the eval user, from the server's eval-only route. */
async function evalToken(): Promise<string> {
  const secret = fromDotEnv("EVAL_TOKEN_SECRET");
  if (!secret) throw new Error("Put EVAL_TOKEN_SECRET in .env (the same value as the Worker's secret).");
  const response = await fetch(`${SERVER}/internal/eval-token`, { method: "POST", headers: { authorization: `Bearer ${secret}` } });
  if (!response.ok) throw new Error(`The eval token route answered ${response.status}. Is EVAL_TOKEN_SECRET set on the Worker?`);
  return ((await response.json()) as { token: string }).token;
}

/** Do the expected arguments match what Claude sent? (Strings compared case-insensitively.) */
function argsMatch(expected: Record<string, unknown> | undefined, actual: Record<string, unknown>): string | null {
  for (const [key, want] of Object.entries(expected ?? {})) {
    const got = actual[key];
    const same = typeof want === "string" && typeof got === "string" ? want.toLowerCase() === got.toLowerCase() : JSON.stringify(want) === JSON.stringify(got);
    if (!same) return `${key}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`;
  }
  return null;
}

async function main() {
  const apiKey = fromDotEnv("ANTHROPIC_API_KEY");
  const client = apiKey ? new Anthropic({ apiKey }) : new Anthropic(); // falls back to an `ant auth login` profile
  const set = process.env.EVAL_SET ?? "all";
  const files = set === "tools" ? ["prompts.json"] : set === "dashboard" ? ["dashboard-prompts.json"] : ["prompts.json", "dashboard-prompts.json"];
  const all = files.flatMap((f) => (JSON.parse(readFileSync(join(root, "evals", f), "utf8")) as { prompts: EvalPrompt[] }).prompts);
  const only = process.env.EVAL_ONLY?.split(",").map((s) => s.trim());
  const prompts = only ? all.filter((p) => only.includes(p.id)) : all;

  let token = await evalToken();
  let tokenAt = Date.now();
  const outcomes: Outcome[] = [];

  for (const p of prompts) {
    if (Date.now() - tokenAt > 8 * 60 * 1000) (token = await evalToken()), (tokenAt = Date.now()); // tokens last 10 minutes
    const started = Date.now();
    const response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 4096,
      betas: ["mcp-client-2025-11-20", "server-side-fallback-2026-07-01"],
      // If Sonnet 5.5 declines a request, the API retries it on a fallback model (recorded below).
      fallbacks: "default",
      output_config: { effort: "medium" },
      system:
        "You are the AI assistant in Stockroom, a sales app for small distributors. Use the Stockroom tools to answer. " +
        "When a request needs company data or an action, call the most suitable tool rather than answering from memory.",
      mcp_servers: [{ type: "url", url: `${SERVER}/mcp`, name: "stockroom", authorization_token: token }],
      // The tool list is the same for every prompt: cache it, so later prompts cost much less.
      tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom", cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: p.prompt }],
    });

    const firstUse = response.content.find((b) => b.type === "mcp_tool_use");
    const chosen = firstUse && firstUse.type === "mcp_tool_use" ? firstUse.name : null;
    const args = firstUse && firstUse.type === "mcp_tool_use" ? (firstUse.input as Record<string, unknown>) : null;
    let pass = chosen !== null && p.expect.includes(chosen);
    let why = chosen === null ? (response.stop_reason === "refusal" ? "refused" : "no tool called") : pass ? "ok" : `chose ${chosen}`;
    if (pass && chosen === p.expect[0] && args) {
      const mismatch = argsMatch(p.args, args);
      if (mismatch) (pass = false), (why = mismatch);
      // Step 19: the dashboard must be for the right period and include the expected panels.
      else if (p.period && args.period !== p.period) (pass = false), (why = `period: expected ${p.period}, got ${JSON.stringify(args.period)}`);
      else if (p.panels && !covers(p.panels, args.panels)) (pass = false), (why = `panels: expected ${JSON.stringify(p.panels)}, got ${JSON.stringify(args.panels)}`);
    }
    const u = response.usage;
    outcomes.push({
      id: p.id,
      prompt: p.prompt.split("\n")[0]!,
      expected: p.expect.join(" or "),
      chosen,
      widget: chosen ? (WIDGET_OF[chosen] ?? null) : null,
      args,
      pass,
      why: response.model !== MODEL ? `${why} (served by ${response.model})` : why,
      ms: Date.now() - started,
      tokens: { input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 },
    });
    console.log(`${pass ? "PASS" : "FAIL"}  ${p.id.padEnd(16)} ${chosen ?? "-"}${pass ? "" : `  (${why})`}`);
  }

  const totals = outcomes.reduce((t, o) => ({ input: t.input + o.tokens.input, output: t.output + o.tokens.output, cacheRead: t.cacheRead + o.tokens.cacheRead, cacheWrite: t.cacheWrite + o.tokens.cacheWrite }), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  const cost = (totals.input * PRICE.input + totals.output * PRICE.output + totals.cacheRead * PRICE.cacheRead + totals.cacheWrite * PRICE.cacheWrite) / 1e6;
  const passed = outcomes.filter((o) => o.pass).length;
  const date = new Date().toISOString().slice(0, 10);

  const table = [
    `# Eval results, ${date}`,
    "",
    `Model **${MODEL}** (effort medium) with the server attached through the MCP connector (\`${SERVER}/mcp\`), signed in as the eval user.`,
    `**${passed} of ${outcomes.length} passed.** Tokens: ${totals.input} input, ${totals.cacheRead} cache read, ${totals.cacheWrite} cache write, ${totals.output} output. **Cost: $${cost.toFixed(3)}**.`,
    "",
    "| # | Prompt | Expected | Chosen | Widget | Result |",
    "| --- | --- | --- | --- | --- | --- |",
    ...outcomes.map((o, i) => `| ${i + 1} | ${o.prompt.replace(/\|/g, "\\|")} | ${o.expected} | ${o.chosen ?? "-"} | ${o.widget ?? "-"} | ${o.pass ? "✅" : `❌ ${o.why.replace(/\|/g, "\\|")}`} |`),
    "",
  ].join("\n");
  const name = `results-${date}${set === "all" ? "" : `-${set}`}`;
  writeFileSync(join(root, "evals", `${name}.md`), table);
  writeFileSync(join(root, "evals", `${name}.json`), JSON.stringify({ date, set, model: MODEL, server: SERVER, passed, total: outcomes.length, cost_usd: Number(cost.toFixed(4)), outcomes }, null, 2));
  console.log(`\n${passed}/${outcomes.length} passed. Cost $${cost.toFixed(3)}. Written to evals/${name}.md`);
  const rate = outcomes.length ? passed / outcomes.length : 0;
  if (rate < MIN_PASS_RATE) {
    console.error(`Release gate: ${(rate * 100).toFixed(0)}% passed, below the ${(MIN_PASS_RATE * 100).toFixed(0)}% minimum. Don't release.`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  if (error instanceof Anthropic.AuthenticationError) console.error("The Anthropic API key was refused. Check ANTHROPIC_API_KEY in .env.");
  else if (error instanceof Anthropic.RateLimitError) console.error("Rate limited by the Claude API. Wait a minute and run again.");
  else if (error instanceof Anthropic.APIError) console.error(`Claude API error ${error.status}: ${error.message}`);
  else console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

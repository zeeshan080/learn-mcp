/**
 * Step 18: a gradual release with an automatic rollback. `npm run release -- <staging|production>`
 *
 *   1. Upload the new code as a Worker *version* (nothing serves it yet).
 *   2. Canary: send CANARY_PERCENT (default 10) of real traffic to it, the rest to the version
 *      that is live now.
 *   3. Watch it for CANARY_MINUTES (default 2), checking the NEW version directly (Cloudflare's
 *      version-override header) every 10 seconds: /health names it, sign-in discovery answers,
 *      and /mcp refuses a request without a token (401), as it must. Answers from the old
 *      version (the split is still spreading) are skipped; at least 3 checks must reach the new one.
 *   4. All good: 100% to the new version. Any failure: 100% back to the old one, and exit 1.
 *
 * The first release of an environment (nothing live yet) is a plain `wrangler deploy`, which
 * also creates the Durable Object class, queue consumers and Workflow. Later changes to those
 * (new bindings, queues, Durable Object migrations) go out with `npm run deploy:<env>`, because
 * a version upload only carries code and settings. See RELEASE.md.
 *
 * Runs locally (after `npx wrangler login`) or in CI (CLOUDFLARE_API_TOKEN and _ACCOUNT_ID).
 */
import { execFileSync } from "node:child_process";

const environment = process.argv[2];
if (environment !== "staging" && environment !== "production") {
  console.error("Usage: npm run release -- staging|production");
  process.exit(2);
}
const WORKER = environment === "production" ? "learn-mcp-step-21" : "learn-mcp-step-21-staging";
const BASE = process.env.RELEASE_URL ?? `https://${WORKER}.zeeshan080.workers.dev`;
const CANARY_PERCENT = Number(process.env.CANARY_PERCENT ?? "10");
const CANARY_MINUTES = Number(process.env.CANARY_MINUTES ?? "2");
const tag = process.env.GITHUB_SHA?.slice(0, 7) ?? git("rev-parse", "--short", "HEAD");
const message = process.env.RELEASE_MESSAGE ?? `release ${tag}`;

function git(...args: string[]): string {
  try {
    return execFileSync("git", args, { encoding: "utf8" }).trim();
  } catch {
    return "local";
  }
}

function wrangler(...args: string[]): string {
  const out = execFileSync("npx", ["wrangler", ...args, "--env", environment!], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return out.replace(/\x1b\[[0-9;]*m/g, "");
}

/**
 * The versions serving now, e.g. [{ id, percentage: 100 }], or [] if nothing is deployed yet.
 * Only a "not found / no deployments" answer means nothing is deployed: any other error (a
 * network blip) stops the release instead of silently skipping the gradual rollout.
 */
function liveVersions(): { id: string; percentage: number }[] {
  try {
    const status = JSON.parse(wrangler("deployments", "status", "--json")) as { versions?: { version_id: string; percentage: number }[] };
    return (status.versions ?? []).map((v) => ({ id: v.version_id, percentage: v.percentage }));
  } catch (error) {
    const detail = String((error as { stderr?: unknown }).stderr ?? error);
    if (/not found|no deployments|does not exist|10007/i.test(detail)) return [];
    throw new Error(`Couldn't read what's live in ${environment}: ${detail.split("\n").find((l) => l.trim()) ?? "unknown error"}`);
  }
}

/** Answered by another version: the new split hasn't reached that part of Cloudflare's network yet. */
const NOT_ROUTED_YET = "not routed yet";
/** How long a new split may take to reach Cloudflare's network before that counts as a failure. */
const ROUTING_GRACE_MS = 2 * 60_000;

/** One round of checks, sent to one version only (or to whatever serves, if id is undefined). */
async function healthy(id?: string): Promise<string | null> {
  const headers: Record<string, string> = id ? { "Cloudflare-Workers-Version-Overrides": `${WORKER}="${id}"` } : {};
  try {
    const health = await fetch(`${BASE}/health`, { headers });
    const body = (await health.json()) as { ok?: boolean; environment?: string; version?: { id?: string } };
    if (!health.ok || body.environment !== environment) return `/health answered ${health.status} for ${body.environment}`;
    if (id && body.version?.id !== id) return `${NOT_ROUTED_YET}: /health was served by ${body.version?.id}, not ${id}`;
    const discovery = await fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`, { headers });
    if (discovery.status !== 200) return `sign-in discovery answered ${discovery.status}`;
    const mcp = await fetch(`${BASE}/mcp`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: "{}" });
    if (mcp.status !== 401) return `/mcp without a token answered ${mcp.status}, not 401`;
    return null;
  } catch (error) {
    return `request failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A full deploy, all traffic at once: the first release, or one with a Durable Object migration. */
async function fullDeploy(why: string) {
  console.log(`${why}: full deploy (creates or updates queue consumers, the Workflow and Durable Objects).`);
  console.log(wrangler("deploy", "--message", message).split("\n").filter((l) => /Version ID|Deployed|https:/.test(l)).join("\n"));
  const problem = await healthy();
  if (problem) throw new Error(`The deploy isn't healthy: ${problem}. Roll back: npx wrangler rollback --env ${environment}`);
  console.log("Healthy.");
}

async function main() {
  const before = liveVersions();
  if (before.length === 0) return fullDeploy(`Nothing is live in ${environment} yet`);
  if (before.length > 1) throw new Error(`A split release is already running (${before.map((v) => `${v.id}@${v.percentage}%`).join(", ")}). Finish or roll it back first.`);
  const old = before[0]!.id;

  let upload: string;
  try {
    upload = wrangler("versions", "upload", "--tag", tag, "--message", message);
  } catch (error) {
    // A version upload can't apply a Durable Object migration (or create the class the first
    // time, e.g. when setting secrets made an empty first version). Only a full deploy can.
    if (/pending Durable Object migration/i.test(String((error as { stderr?: unknown }).stderr ?? error))) {
      return fullDeploy("This release has a Durable Object migration");
    }
    throw error;
  }
  const id = upload.match(/Worker Version ID:\s*([0-9a-f-]{36})/)?.[1];
  if (!id) throw new Error(`Couldn't read the new version's ID from:\n${upload}`);
  console.log(`Uploaded version ${id} (tag ${tag}). Live now: ${old}.`);

  wrangler("versions", "deploy", `${id}@${CANARY_PERCENT}%`, `${old}@${100 - CANARY_PERCENT}%`, "--yes", "--message", `canary ${tag}`);
  console.log(`Canary: ${CANARY_PERCENT}% of traffic to ${id}, watching for ${CANARY_MINUTES} minute(s)...`);

  // First wait until the new version is reachable: a new split takes a little while to reach
  // all of Cloudflare's network, and until then the override header lands on the old version.
  // (The first production release rolled itself back for exactly this reason.) Only a real
  // failure, or still not reachable after ROUTING_GRACE_MS, counts as a problem.
  const reachableBy = Date.now() + ROUTING_GRACE_MS;
  let problem = await healthy(id);
  while (problem?.startsWith(NOT_ROUTED_YET) && Date.now() < reachableBy) {
    await sleep(5_000);
    problem = await healthy(id);
  }
  if (!problem) console.log("The new version answers; watching it...");

  // Watch. While a split spreads, Cloudflare doesn't honour the override on every request, so
  // an answer from the OLD version says nothing about the new one: it's skipped, not counted.
  // A real failure stops the release at once; so does the new version answering too few checks.
  const MIN_GOOD_CHECKS = 3;
  let good = problem ? 0 : 1;
  const until = Date.now() + CANARY_MINUTES * 60_000;
  while (!problem && Date.now() < until) {
    await sleep(10_000);
    const result = await healthy(id);
    if (result === null) good++;
    else if (!result.startsWith(NOT_ROUTED_YET)) problem = result;
  }
  if (!problem && good < MIN_GOOD_CHECKS) problem = `the new version answered only ${good} of the checks (at least ${MIN_GOOD_CHECKS} needed)`;
  if (!problem) console.log(`The new version passed ${good} checks.`);

  if (problem) {
    wrangler("versions", "deploy", `${old}@100%`, "--yes", "--message", `automatic rollback of ${tag}: ${problem}`);
    console.error(`Rolled back to ${old}: ${problem}`);
    process.exitCode = 1;
    return;
  }
  wrangler("versions", "deploy", `${id}@100%`, "--yes", "--message", `release ${tag}`);
  const after = await healthy(id);
  console.log(after ? `100% on ${id}, but a check failed afterwards: ${after}` : `Released: 100% of ${environment} traffic on ${id}.`);
  if (after) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

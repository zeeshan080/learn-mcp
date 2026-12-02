# Step 17: Testing, evals and observability — my notes

**Live MCP URL:** https://learn-mcp-step-17.zeeshan080.workers.dev/mcp

**Done when:** _(write in your own words, e.g. "Every push runs my tests in CI, an eval tells me if Claude still picks the right tool after I change a description, and I know where to look when something breaks.")_

## The test plan: what each kind of check catches

| Kind | Where | Catches | Doesn't catch |
| --- | --- | --- | --- |
| **Unit tests** | `test/unit.test.ts` | Logic in one function: CSV parsing and batching, report totals, webhook signing, the callback-URL guard, cursors, key naming, quoting. Fast, no database | Anything across services |
| **Integration tests over MCP** | the other `test/*.test.ts` files, as two or more test users per company | Real requests through sign-in, tenancy, row-level security, the tenant router, Durable Objects, queues, the Workflow, tasks and events, in the Workers runtime against Neon test branches | Whether the **AI** chooses the right tool |
| **Cross-tenant suite** | `tests/tenancy/cross-tenant.test.ts` | Company A reaching company B by any route | |
| **Evals** | `evals/` + `npm run evals` | **Claude choosing the wrong tool or arguments**, e.g. after a reworded description: the "silent" break Stockroom worried about | Bugs inside a tool |
| **Manual pass** | the same prompts in claude.ai and ChatGPT | Differences between real apps (tool loading, widgets, forms) | |

## What I built

- **Evals:** `evals/prompts.json` holds **30 realistic prompts** (a manager and staff), each with the acceptable tool(s), key arguments and widget. `npm run evals` sends each to **claude-sonnet-5-5** with this step's server attached through the Claude API's **MCP connector** (`mcp_servers` + `mcp_toolset`, beta `mcp-client-2025-11-20`), takes the first `mcp_tool_use`, checks it, and writes `evals/results-<date>.md` and `.json` with the **real cost** (from the API's token usage). The tool list is prompt-cached, so later prompts cost less.
- **Eval-only sign-in:** the connector needs a token, so `/internal/eval-token` (`src/eval-token.ts`) mints a **10-minute** token for **one fixed eval user** in a dedicated **eval company** (its own copy of the demo data). It's **off unless the `EVAL_TOKEN_SECRET` secret is set**, and is risk 12 in SECURITY.md. The connector really runs the chosen tools, so evals only ever touch the eval company, and destructive tools stop at their confirmation.
- **Unit tests** for the pure helpers. They found a real bug: **CSV row numbers shifted** after a blank line, so an import error named the wrong line. Now rows keep their real line in the file.
- **Observability:** Workers Logs and **traces** on (`wrangler.jsonc`); one JSON line per tool call (from step 16); **spans** for `db.transaction`, `queue.send` and `workflow.create` (`src/observability.ts`); and **[OBSERVABILITY.md](OBSERVABILITY.md)**, where to look for each kind of problem.
- **CI:** `.github/workflows/step-17-tests.yml` runs the type-check and all the tests on every push that touches this step, using GitHub secrets for the test branches.

## CI: what went wrong first, and why

1. **Type-check failed** in 32 seconds: `wrangler types` takes the Worker's settings from `.dev.vars`, and the one CI writes lacked `EVAL_TOKEN_SECRET`. Fixed by writing a throwaway value for it in CI.
2. **6 of 190 tests timed out** (60 s), all of them the ones with many database calls in a row (50-order imports, the draft order, 20 writes for the rate limit). GitHub's machines run in the **US**; the Neon test branches are in **Singapore**, so every round trip is about 4 times slower than from my laptop. Fixed by giving tests 4 minutes **on CI only** (`TEST_TIMEOUT_MS`); locally it stays 60 seconds.
3. Then **1 of 190** failed: the rate-limit test made 20 real write calls and expected the 21st to be refused, but on CI those 20 calls took over a minute, so the first ones had already left the one-minute window and the server (correctly) allowed the next. The test now fills the window directly in the user's Durable Object, so it no longer depends on how fast calls run.
4. **Then green: 190 of 190 on GitHub Actions** (about 10 minutes), screenshot `ci.png`.
5. Earlier, the tests needed a Cloudflare login to start (the Workers AI binding opened a remote connection), which CI doesn't have. Fixed with `remoteBindings: false`; the tests use the offline test embedder anyway.

## Eval results

First automated run, 2 December 2026 (`evals/results-2026-12-02.md` and `.json`): **30 of 30 passed** with `claude-sonnet-5-5` at effort medium, through the MCP connector against the live step 17 server. Claude chose an expected tool, with the expected key arguments, for every prompt, across all 31 tools. **The run cost $0.22**: the tool list is prompt-cached after the first prompt, so 29 of the 30 requests read it from the cache.

A perfect score is a baseline, not the finish line: the eval's job is to catch a later change (a renamed tool, a reworded description, a new tool that overlaps an old one) before customers do. Run `npm run evals` after any change to a tool's name, description or schema, and compare.

## Manual pass

Ten representative prompts typed by hand in each app (`evals/manual-pass.md`): **10 of 10 in Claude and 10 of 10 in ChatGPT**, each choosing the expected tool (with the orders table widget for "most recent orders"). Claude was signed in as BigMart (dedicated tier), ChatGPT as my company (shared tier).

## Observability, seen live

- `cloudflare_trace.png`: the report Workflow's **traces** (each run an "RPC invocation" with 26 spans and 0 errors, about 5 minutes each because it then waits for approval).
- `cloudflare_trace_1.png`: the **events** (logs) of one run, filtered by its instance ID.
- Traces needed `persist: true` to be stored. It's now in `wrangler.jsonc`, so a deploy can't turn storage off again.
- Known noise: `database connection: This socket has been closed.` (warn) appears after each database step finishes. It's the closed connection being reported after the work is done, not a failure (noted in OBSERVABILITY.md).

## How to run

```bash
cd step-17-testing-and-observability
npm install
npm test          # unit + integration + cross-tenant
npm run evals     # needs ANTHROPIC_API_KEY and EVAL_TOKEN_SECRET in .env; costs about $1 a run with Sonnet 5.5
npm run dev
```

## What this step taught me

- Tests prove the code works; evals prove the AI uses it the way I meant.
- _(add your own)_

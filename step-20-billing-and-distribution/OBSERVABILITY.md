# Stockroom Sales: where to look when something breaks (steps 17 and 18)

From step 18 there are two live environments (see RELEASE.md): look at **learn-mcp-step-20** for production and **learn-mcp-step-20-staging** for staging; the names below are production's. Everything the server records, where to find it, and a quick guide for the usual problems. Logs carry **IDs, names, timings and outcomes only**: never tool arguments, order rows, personal details or secrets (tested in `test/security.test.ts`, R6).

## What the server records

| Signal | Where it comes from | Fields |
| --- | --- | --- |
| **Tool calls** | One JSON line per call, from the wrapper around every tool (`hardenTools`, `src/security.ts`) | `event: "tool_call"`, `tool`, `kind` (read/write), `outcome` (ok, error, refused, confirmation_required), `ms`, `user`, `org`, `request` |
| **Spans** | `span()` in `src/observability.ts` | `event: "span"`, `name` (`db.transaction`, `queue.send`, `workflow.create`), `ms`, `ok`, plus `db`/`queue`/`workflow`, `org`, `request` |
| **Automatic traces** | Cloudflare (`observability.traces` in `wrangler.jsonc`) | Each request's timeline: the Worker, outgoing fetches, D1, KV, Durable Objects, queues |
| **Errors** | `guard()` and the background handlers | The error's **type** and Postgres code only (`tool failed: DatabaseError (postgres 23505)`), never its message, which can quote row values |
| **Security events** | Various | `scope_missing`, `eval_token_issued`, refused confirmations (as tool-call outcomes) |
| **Audit trail** | `audit_log` table in Neon (step 16) | Every write: who, which tool, outcome, time, duration |
| **Background work** | Queue consumers, the Workflow | `import batch failed, will retry: … attempt N`, `event message abandoned after retries`, Workflow step history |

`request` is the same ID across a tool call, its spans and any background work it started (it travels in the tenant envelope), so one ID follows a request end to end.

## Where to look

| Question | Place |
| --- | --- |
| What happened in the last hour? Errors? | Cloudflare dashboard → **Workers & Pages → learn-mcp-step-20 → Observability → Events**. Filter `event = "tool_call"` and `outcome = "error"` |
| Why was this request slow? | Same page → **Traces**: open the request and see time in the Worker, the database (`db.transaction` spans) and Durable Objects |
| What is happening right now? | `npx wrangler tail learn-mcp-step-20 --format json` (live), or the dashboard's **Live** view |
| Volume, error rate, CPU time | **Metrics** tab of the Worker |
| Which version is serving? | `curl https://learn-mcp-step-20.zeeshan080.workers.dev/health`, or the Worker's **Deployments** tab (during a gradual release, two versions share the traffic) |
| Is an import stuck? | **Storage & databases → Queues → learn-mcp-20-production-order-imports** (backlog, retries) and the `-dlq` queue (dead letters); then `get_import_status` |
| Is a report stuck? | **Compute → Workflows → learn-mcp-20-production-sales-report**: each run's steps, retries and errors; then `get_report_status` |
| Who changed what? | `SELECT * FROM audit_log WHERE org_id = '…' ORDER BY seq DESC LIMIT 50` (owner role, Neon SQL editor) |
| Database health | Neon console → the project → **Monitoring** (connections, query time) |

Useful filters in the Observability query builder:
- Slow tools: `event = "tool_call"` with `ms > 2000`, grouped by `tool`.
- Refusals: `outcome = "refused"`, grouped by `tool`. Many 429s mean someone is hitting the rate limit.
- Slow database: `event = "span"` and `name = "db.transaction"`, the 95th percentile of `ms`.
- One request end to end: `request = "<id>"`.

## Common problems and what to check

| Symptom | Likely cause | Check |
| --- | --- | --- |
| Apps say "sign in again" / every call is 401 | An expired or wrong token; `BETTER_AUTH_URL` doesn't match the address | Discovery: `curl https://…/.well-known/oauth-protected-resource/mcp`; the sign-in tables in D1 |
| Discovery answers 500 ("Missing tables") | The sign-in database wasn't migrated before deploy | `npm run auth:migrate:remote`, then **redeploy** (Better Auth caches the failure) |
| Error 1101 on some requests | A promise shared across requests | Fixed in steps 4 to 10 (wait for `auth.$context`). Search the logs for "promise was created by a request that has since ended" |
| A tool answers "403 … wasn't granted sales:write" | The token lacks the scope | Search `event = "scope_missing"`; reconnect the app |
| "The sales database is not answering" | Neon cold start or Hyperdrive | `db.transaction` spans with `ok = false`; the Neon console; retry after a few seconds |
| Imports never finish | Consumer errors or dead letters | The queue's backlog and dead-letter queue; `import batch failed, will retry` lines |
| A report is stuck "waiting" | It's waiting for approval or a size confirmation | The Workflow run's current step; `get_report_status` |
| Webhooks not arriving | Handshake failed, endpoint down, or the subscriber lost access | `deliveryStatus.lastError` on refresh; `terminated` envelopes |
| A widget is blank | It loads something from outside, or the app cached an old version | `test/widgets.test.ts` (self-contained check); reopen the chat |

## Known noise

- `database connection: This socket has been closed.` (warn): the `pg` driver reports the connection closing after the work is done (`src/db.ts` catches it so it can't crash a request). Not a failure on its own; look at `db.transaction` spans with `ok = false` for real database problems.
- "Waiting" Workflow runs: a report waiting for an admin's approval (up to 7 days) or for a size confirmation (up to a day). Nothing runs or is billed while it waits.

## Evals and tests

- **Tests:** `npm test` (unit + integration over MCP + the cross-tenant suite), run in CI on every push (`.github/workflows/step-20-release.yml`, which also gates every release).
- **Evals:** `npm run evals` (tool choice by Claude through the MCP connector); results in `evals/results-*.md`. Run them after changing any tool's name, description or schema: a drop in the pass rate is how a "harmless" rewording shows up before customers notice.

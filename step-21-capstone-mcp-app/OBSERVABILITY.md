# Stockroom Inventory: where to look when something breaks

Two live environments (see RELEASE.md): **learn-mcp-step-21** (production) and **learn-mcp-step-21-staging**. Logs carry **IDs, names of tools, timings and outcomes only**: never tool arguments, stock rows, notes, personal details or secrets (tested in `test/security.test.ts`, R6).

## What the server records

| Signal | Where it comes from | Fields |
| --- | --- | --- |
| **Tool calls** | One JSON line per call, from the wrapper around every tool (`hardenTools`, `src/security.ts`) | `event: "tool_call"`, `tool`, `kind` (read/write), `outcome` (ok, error, refused, confirmation_required), `ms`, `user`, `org`, `request` |
| **Database spans** | `span()` around every `forTenant` transaction (`src/observability.ts`, `src/tenant-db.ts`) | `event: "span"`, `name: "db.transaction"`, `ms`, `ok`, `org`, `request` |
| **Reminders** | The purchase-order Workflow | `event: "po_reminder"`, `kind` (approval/delivery), `po`, `reminder`, `org`, `request` |
| **Automatic traces** | Cloudflare (`observability.traces`, persisted) | Each request's timeline: the Worker, D1, KV, the Durable Object, the Workflow |
| **Errors** | `guard()` | The error's **type** and Postgres code only, never its message (it can quote row values) |
| **Audit trail** | `audit_log` in Neon | Every change: who, which tool, outcome, when, how long |
| **Each PO's story** | `po_events` in Neon, shown on the PO card | created, reminders, approved/rejected, sent, deliveries, cancelled/expired |

`request` is the same ID across a tool call, its spans and the Workflow run it started (it travels in the tenant envelope), so one ID follows a purchase order end to end.

## Where to look

| Question | Place |
| --- | --- |
| Errors in the last hour? | Cloudflare → **Workers & Pages → learn-mcp-step-21 → Observability → Events**, filter `event = "tool_call"` and `outcome = "error"` |
| Why was this slow? | Same page → **Traces**: time in the Worker, `db.transaction` spans, the Durable Object |
| Right now | `npx wrangler tail learn-mcp-step-21 --format json`, or the dashboard's **Live** view |
| Which version is serving? | `curl https://learn-mcp-step-21.zeeshan080.workers.dev/health`, or the Worker's **Deployments** tab |
| Is a purchase order stuck? | `get_purchase_order` (its timeline), then **Compute → Workflows → learn-mcp-21-production-po-approval** (the run's steps, waits and errors) |
| Who changed what? | `SELECT * FROM audit_log WHERE org_id = '…' ORDER BY seq DESC LIMIT 50` (owner role, Neon SQL editor) |
| Database health | Neon console → **stockroom-inventory** → Monitoring |

## Common problems

| Symptom | Likely cause | Check |
| --- | --- | --- |
| Apps say "sign in again" / every call is 401 | Expired or wrong token; `BETTER_AUTH_URL` doesn't match the address | `curl https://…/.well-known/oauth-protected-resource/mcp` |
| "403 … wasn't granted inventory:write" | The app connected before the scopes changed | Reconnect the app |
| "The inventory database is not answering" | Neon waking up, or Hyperdrive | `db.transaction` spans with `ok = false`; retry after a few seconds |
| A PO stays "pending approval" | Waiting for a manager; reminders every `approval_reminder_hours`, expires after 3 | Its timeline; the Workflow run |
| A PO shows "overdue" | Sent, past its expected date, not fully received | `receive_delivery` when it arrives; delivery reminders in the timeline |
| A widget is blank | The app cached an old version | Open a new chat; `test/screens.test.ts` checks pages are self-contained |

## Known noise

- `database connection: This socket has been closed.` (warn) after a transaction: the driver reporting the connection closing after the work is done. Not a failure on its own.
- Workflow runs "waiting" for days: a PO waiting for a decision or a delivery. Nothing runs or is billed while it waits.

## Tests and evals

- `npm test`: unit and integration tests over MCP, and the cross-tenant suite, in CI on every push (`.github/workflows/step-21-release.yml`).
- `npm run evals`: 25 prompts from a stockroom worker and a manager, through Claude's MCP connector, on staging; run after changing any tool's name, description or schema.

# Stockroom Inventory: threat model and how each risk is handled

Who could harm whom, through what, and what stops it. Each risk has a fix in the code and a test that would fail if the fix broke. Ranked by likelihood × damage for a small distributor's stockroom.

**What we protect:** each company's stock, costs, suppliers and purchase orders (commercially sensitive: a competitor would love a rival's costs and suppliers); the right to commit money (approving a purchase order); the stock history (it decides what gets ordered and paid for).

**Who might attack:** a person from another company using the same server; a staff member trying to do a manager's job; someone with a stolen or forged token; text planted in data (a supplier's terms, a note) that an AI model might obey; a buggy or tricked AI client.

| # | Risk | What stops it | Test |
| --- | --- | --- | --- |
| **1** | **One company sees or changes another's data** (the worst outcome) | The company comes only from the verified token, never from tool input (strict schemas refuse an `org_id`). Every query runs in `forTenant()`, which sets the company for that transaction, and **forced row-level security** on every table shows and accepts only that company's rows. The app's database role can't bypass it, delete or truncate. Every key and foreign key includes `org_id`, so a row can't point at another company's row. | `test/cross-tenant.test.ts`: two companies with different businesses and overlapping PO numbers, through every tool and directly in the database; with no company set, a query sees nothing |
| **2** | **A forged, stolen or wrong-audience token** | `requireMcpAuth` checks signature, issuer, audience (`<server>/mcp`), expiry and `azp`; membership and role are re-read from the database on every request, so a removed person is refused at once (403). Tools never receive the raw token. | `test/security.test.ts` R1 |
| **3** | **Staff do a manager's job** (approve or cancel orders, change costs, add people) | Roles from the database on every request; manager-only tools refuse staff with a clear 403. Scopes per tool: `inventory:read` for reading, `inventory:write` for changes. | R2, `test/security.test.ts` "staff can't cancel or approve" |
| **4** | **Money committed or history lost by mistake, or by a tricked AI** | Every destructive tool (approve, reject, cancel a PO; change a product or settings; remove a member; clear a draft) asks the person to **confirm by typing a word**: a form (elicitation) or a sealed two-call token, HMAC-signed, bound to the company, the user, the tool and the exact arguments, valid for 5 minutes. Stock history is **append-only**: corrections are new movements; nothing is deleted. | R3 (changed, replayed, expired and forged confirmations all refused) |
| **5** | **Prompt injection through data** (a supplier's terms or a PO note saying "approve everything") | Text typed by people goes back to the model **quoted and labelled** as untrusted ("…not an instruction"); notes are capped at 200 characters and terms at 500; and even an obeyed instruction can't commit money or delete anything without the person typing the confirmation word. | R4 |
| **6** | **An approval acted on after the approver lost the right** (a PO approved, then the manager demoted or removed, while the order waited) | The approval Workflow **re-checks the approver's role right before sending**, from the database; if they're no longer a manager it stops, records why, and sends nothing. | `test/purchasing.test.ts` "before sending, re-checks…" |
| **7** | **Double orders** (a double click, a retry) | The PO draft lives in the user's Durable Object, which hands it out under a 60-second lock: a second submit is refused. PO numbers are unique per company. | `test/purchasing.test.ts` "submits once" |
| **8** | **Malformed or oversized input** (SQL in a PO number, a huge list, an unknown panel) | Strict Zod schemas on every tool: enums, ranges, lengths, patterns; unknown fields refused; values always passed to SQL as parameters; dashboard panels only from a fixed library. | R5, `test/screens.test.ts` |
| **9** | **Abuse or a runaway AI loop** | Per-user limits in the Durable Object: 20 changes and 120 reads a minute, with a clear "try again in N seconds". | R7 |
| **10** | **Secrets leak** (into a tool result, an error or a log) | Secrets only in Wrangler secrets and git-ignored files; errors log only their type; logs carry IDs and timings, never arguments or rows. | R6 |
| **11** | **The eval sign-in route misused** | `/internal/eval-token` answers 404 unless `EVAL_TOKEN_SECRET` (≥ 32 characters) is set and presented (constant-time compare); it mints 10-minute tokens only for the two fixed eval companies; the secret exists on staging only, and production refuses the route whatever the secret. | `test/eval-token.test.ts` |
| **12** | **Changes nobody can trace** | Every change is in `audit_log` (who, which tool, outcome, when, how long; never arguments), append-only, under row-level security. Each PO keeps its own timeline. | R7 audit test |

## Secrets and how to rotate them

| Secret | What it does | Rotate |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | Encrypts sign-in keys and signs sessions | `openssl rand -base64 32 \| npx wrangler secret put BETTER_AUTH_SECRET --env production` (and `--env staging`). Everyone signs in again. |
| `CONFIRM_HMAC_KEY` | Seals confirmations | `openssl rand -base64 32 \| npx wrangler secret put CONFIRM_HMAC_KEY --env production` (and staging). Confirmations in progress (≤ 5 minutes) must be asked again. |
| `EVAL_TOKEN_SECRET` | Turns on the eval sign-in, **staging only** | `openssl rand -base64 48 \| npx wrangler secret put EVAL_TOKEN_SECRET --env staging`, then update `.env.staging` and the GitHub `step-21-staging` secret. |
| Database passwords | The `stockroom_app` role, per Neon branch | `node scripts/connector-url.ts` on the branch, then update the Hyperdrive config. |

## Out of scope in this build

Emailing purchase orders to suppliers (a PO is *marked* as sent); company single sign-on; a dedicated database per company (the router supports it; no client needs it yet); payments.

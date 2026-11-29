# Step 06: Production data tools on Neon — my notes

**Live MCP URL:** https://learn-mcp-step-06.zeeshan080.workers.dev/mcp

**Done when:** _(write in your own words, e.g. "My company can page through its orders, see summaries and create an order from Claude and ChatGPT, through Hyperdrive, with the database itself refusing other companies' rows.")_

## What I built

The step 5 sales server, made production-ready:

| Tool | What it does | Annotations |
| --- | --- | --- |
| `list_orders` | Orders newest first, with filters (date range, customer, product) and **cursor pagination** | read-only |
| `get_sales_summary` | Orders, units and revenue grouped by month, product or customer, for a date range | read-only |
| `create_order` | A customer plus 1–20 items (product + quantity), validated, saved **in one transaction**, at today's list price | write, not destructive, not idempotent |
| `describe_schema`, `answer_business_question`, `compare_designs`, `list_company_members` | From step 5, now through `forTenant()` | read-only |

## Hyperdrive, two branches and two roles

- **Hyperdrive** (`learn-mcp-step-06`) sits between the Worker and the Neon `step-06` branch. Without it, every tool call opened a new TLS connection to Singapore (about half a second before the first query). Hyperdrive keeps warm connections next to Neon and lends one to each request. The code still calls `connect()` and `end()`, but it's borrowing from a pool.
- **Query caching is OFF** (`--caching-disabled`). Our queries look the same for every company: the company travels separately, through `set_config('app.tenant_id', …)` inside the transaction, which a cache key can't see. A cache could therefore answer company B with company A's cached result (book lesson 19.9).
- **Branches:** `step-06` is production (the deployed Worker, through Hyperdrive). `step-06-dev` is for local work and tests (`.env`). Step 5 keeps its own `step-05` branch, untouched.
- **Two roles** (migration `0005`):

| Role | Used by | Can |
| --- | --- | --- |
| `neondb_owner` | migrations and seeding, from my terminal | everything (on Neon it has BYPASSRLS) |
| `stockroom_app` | the Worker, through Hyperdrive | read reference tables, read and insert orders. **Not** CREATE, ALTER, DROP or TRUNCATE. **NOBYPASSRLS** |

  The role is created **without a password** in the migration. `scripts/connector-url.ts` gives it a random password on one branch and pipes its connection string straight into Hyperdrive (production) or `.env` (local), so no password is ever in git or on screen.

## Row-level security (migration `0006`)

- Every business table (`categories`, `products`, `customers`, `orders`, `order_items`, `staging.flat_sales`) has row-level security **ENABLED and FORCED**, with one policy for `stockroom_app`:
  `USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (the same)`.
- **`forTenant(identity, fn)`** (`src/tenant-db.ts`) is the only way tools reach the database. It opens a transaction, runs `SELECT set_config('app.tenant_id', $1, true)` with the company **from the verified token** as a parameter, runs the tool's queries and commits. The `true` makes the setting last for that transaction only, so a pooled connection never carries one company into the next request.
- **It fails safe.** With no company set, `current_setting` is NULL and no row matches, so a query that forgot `forTenant` sees **nothing**.
- **Two locks.** Queries still say `org_id = $1` as well. If one lock breaks, the other holds, and the tests report the broken one.

What I measured on the dev branch as `stockroom_app`:

| Test | Before RLS | After |
| --- | --- | --- |
| Count orders with no company set | 358 (two companies!) | **0** |
| Count orders as one company | 179 own + 179 others visible | **179 own, 0 others** |
| Insert an order labelled with another company | allowed | **"new row violates row-level security policy"** |

### Gaps from lesson 19.10, closed

- **"Not found" is identical** whether a row is missing or belongs to another company. With RLS, the other company's row simply doesn't exist for this transaction. `create_order` lists only the caller's own customers and products in its error messages.
- **No TRUNCATE** for either role, because RLS doesn't apply to TRUNCATE (`0005`).
- **No SECURITY DEFINER functions, ordinary views or materialized views** in our schemas, since any of them would run as their owner and skip the policies. `EXECUTE` on functions is revoked from PUBLIC, now and by default. The data matrix checks all of this.
- **No rows in logs or errors.** The tool guard logs only the error's type and Postgres code, never its message (Postgres messages can quote row values), and the model gets a generic "try again".
- **Hyperdrive caching off** (above).

## The data matrix (lesson 19.12) and the three planted bugs

`test/data-matrix.test.ts` acts as one company (`test-a`) against **every table and every tool**. Before each run, `test/global-setup.ts` (as the owner) resets three test companies on the dev branch: `test-a` and `test-b` are identical copies of the demo data, so any leak would **double** test-a's numbers (358 orders instead of 179), and `test-w` takes `create_order`'s writes.

I planted each bug, ran the matrix, saw it fail, and removed the bug:

| Planted bug | Caught by | What it taught me |
| --- | --- | --- |
| 1. A query with no `WHERE org_id` (`compare_designs` total) | "every fixed query also filters by company itself" | The other 19 tests still passed: **RLS still returned only test-a's revenue**. One lock broke, the other held, and the test reported the broken one |
| 2. The `orders` policy without `WITH CHECK` | "…a policy that has USING and WITH CHECK, on every table" | The write test still passed, because for a `FOR ALL` policy Postgres reuses `USING` when `WITH CHECK` is missing. It is fragile, though (a `FOR INSERT` policy or `WITH CHECK (true)` would leak), so the matrix checks the policy itself |
| 3. `answer_business_question` run outside `forTenant` | "every question and comparison gives test-a exactly one company's data" | It returned **0 orders**, not a leak: RLS fails safe, and the test caught the wrong answer at once |

## Tools in detail

- **`list_orders`** uses **keyset pagination**: the cursor is the last order's (date, id), and the next page asks for `(order_date, order_id) < (that date, that id)`. Unlike OFFSET, it stays fast and never skips or repeats an order when new orders arrive between pages. It fetches one extra row to know whether there's another page. A made-up cursor gets a recoverable error.
- **`get_sales_summary`** picks its grouping column from a fixed map chosen by an enum, never from free text. Values are always parameters.
- **`create_order`** checks the customer and products (unknown names get a message listing the company's own names), takes a **per-company advisory lock** so two orders created at once can't get the same number, gives the next `SO-` number, inserts the order and its lines, and **copies today's list price into `unit_price`** (Cooking Oil 5L: 2890, while old orders keep 2650). It all happens inside `forTenant`'s transaction, so any failure saves nothing. Each product may appear once, and quantities are whole numbers from 1 to 10,000.

## Tests

47 tests in 5 files, through Hyperdrive as `stockroom_app`, against the `step-06-dev` branch: sign-in and discovery, roles, the sales questions, the order tools (paging through all 179 orders in 4 pages, filters, create, errors) and the data matrix (20 checks).

Neon puts an idle branch to sleep after a few minutes. The first test run after a pause can fail while it wakes up; running again passes.

## How to run, test and deploy

```bash
cd step-06-neon-production
npm install
cp .dev.vars.example .dev.vars   # BETTER_AUTH_SECRET, BETTER_AUTH_URL
cp .env.example .env             # OWNER_DATABASE_URL for your dev branch
npm run db:migrate               # as the owner, on the branch in .env
echo "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=$(node scripts/connector-url.ts)" >> .env
npm run auth:migrate:local
npm run dev                      # http://localhost:8787/mcp
npm test                         # 47 tests
npm run typecheck
```

Production (done once):

```bash
OWNER_DATABASE_URL="$(npx neonctl connection-string step-06 --pooled)" npm run db:migrate
OWNER_DATABASE_URL="$(npx neonctl connection-string step-06)" node scripts/connector-url.ts \
  | xargs -I{} npx wrangler hyperdrive create learn-mcp-step-06 --connection-string={} --caching-disabled
# put the Hyperdrive id in wrangler.jsonc, then:
openssl rand -base64 32 | npx wrangler secret put BETTER_AUTH_SECRET
npm run auth:migrate:remote
npm run deploy
OWNER_DATABASE_URL="$(npx neonctl connection-string step-06 --pooled)" npm run db:seed -- --org <my company id>
```

**To confirm requests go through Hyperdrive:** Cloudflare dashboard → Workers & Pages → Hyperdrive → `learn-mcp-step-06` → Metrics shows the queries and connections. Also, `wrangler.jsonc` has no database connection string at all: the Worker can only reach Neon through the `HYPERDRIVE` binding.

## What this step taught me

- Row-level security fails safe: a forgotten company setting showed nothing rather than everything.
- Neon's owner role has BYPASSRLS, so FORCE alone wouldn't protect the Worker if it used the owner. That's why the Worker needs its own role.
- _(add your own)_

## Fix added on 30 November 2026 (found in step 10)

Better Auth is built on a server copy's first request and starts its setup in the background. If that first request was one that doesn't wait for it (a visit to `/`, `/login` or an unknown path), Cloudflare dropped the half-finished setup when the request ended, and every later request in that copy crashed with error 1101. `src/index.ts` now waits for the setup (`auth.$context`) on every request, and throws away a failed setup so the next request starts again. See step 10's NOTES.md for how it was found.

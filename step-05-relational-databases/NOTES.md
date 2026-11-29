# Step 05: Relational databases and normal forms with Neon — my notes

**Live MCP URL:** https://learn-mcp-step-05.zeeshan080.workers.dev/mcp

**Done when:** _(write in your own words, e.g. "Claude and ChatGPT can explain my sales schema and answer business questions from Neon, for my company's data only.")_

## What I built

The step 4 server (sign-in, companies, roles) now answers sales questions from **Neon Postgres**. The KV notes tools, note resources and prompt are gone.

| Tool | What it does |
| --- | --- |
| `describe_schema` | The five clean tables, their columns, primary and foreign keys and CHECK rules, read live from Postgres |
| `answer_business_question` | One of ten named questions (an enum), optionally for one month (`YYYY-MM`) and with a row limit. Each is a fixed, parameterized query scoped to the caller's company |
| `compare_designs` | Runs one comparison against the messy spreadsheet (`staging.flat_sales`) and the clean tables, side by side |
| `list_company_members` | From step 4: admins only |

All four are read-only (`readOnlyHint: true`). **The model never sends SQL.** It picks a question by name, and values (company, month, limit) are passed as query parameters, never pasted into SQL text.

The ten questions: `monthly_revenue`, `top_products`, `top_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `repeat_customers`, `largest_orders`, `slow_moving_products`, `price_changes`.

## Where the data lives

| Data | Where | Why |
| --- | --- | --- |
| Users, sessions, companies, roles | Cloudflare D1 `learn-mcp-auth-05` | Auth data only (step 4) |
| Sales | Neon project `learn-mcp`, branch `step-05` (live) and `dev` (local work) | The business system of record |

- **Driver:** `pg` (node-postgres). It is the standard Postgres driver, it works on Workers, and step 6 puts Hyperdrive in front of it without code changes (the bootcamp's stack guide recommends exactly this, and never Neon's serverless driver through Hyperdrive).
- **One connection per tool call** (`src/db.ts`), because a Worker keeps nothing between requests. Each call takes about half a second to Neon in Singapore. Hyperdrive in step 6 keeps warm connections and fixes that.
- **Migrations:** my own small runner (`scripts/migrate.ts`, `npm run db:migrate`). It applies `db/migrations/0001_…` to `0004_…` in order, each in a transaction, and records each in `public.schema_migrations` so nothing runs twice. All four ran cleanly on the fresh `step-05` branch.
- **Seeding:** `npm run db:seed -- --org <id>` copies the demo company's data into a real company. It refuses to run if that company already has orders.
- **Why step 5 has its own D1** instead of sharing step 4's: Better Auth encrypts its token-signing keys with the Worker's `BETTER_AUTH_SECRET`. Step 5 has a different secret, so it couldn't decrypt step 4's keys and sign-in would fail.

## From a messy spreadsheet to 3NF

### The spreadsheet: `staging.flat_sales` (migration 0001)

342 rows, one per order line, for a demo company (`org_id = 'demo'`) of Pakistani shops and distributors buying rice, oil, tea and so on, December 2025 to November 2026. Every column is text, as a spreadsheet import gives us. It is generated with a fixed seed by `scripts/generate-flat-sales.ts`.

It shows all three anomalies, with queries I ran on the dev branch:

| Anomaly | What I saw |
| --- | --- |
| **Update** | Lahore Traders moved shops. 8 rows say Lahore (Dec–May) and 14 say Gujranwala (Jun–Nov). One fact, where the customer is, is stored 22 times, and only some copies changed |
| **Insert** | A new product (Honey 500g) that nobody has ordered can only be added as a half-empty row with no order, date, customer or quantity. A simple "count the orders" report then said 180 instead of 179 |
| **Delete** | Saffron 1g appears on one order only (SO-1179). Deleting that order made the business forget Saffron, its category and its price. Karachi Foods survived, because it has 28 other orders |

### 1NF (migration 0002): one value per cell, real types, a real key

- **Broke it:** 9 rows crammed several products into one cell (`'Red Chilli Powder 200g; Sella Rice 5kg'`, with matching lists in `category`, `unit_price` and `quantity`). Every column was text. The only key was the spreadsheet row number.
- **Fix:** `staging.sales_1nf`, with one row per product per order. `unnest()` over the four split lists keeps each product with its own price and quantity. Columns are typed (`date`, `numeric(12,2)`, `integer`) with CHECKs. The key is `(org_id, order_ref, line_no)`.
- **Result:** 333 single rows + 5 cells × 2 + 4 cells × 3 = **355 lines**.

### 2NF (migration 0003): everything depends on the whole key

- **Broke it:** with the key `(org_id, order_ref, line_no)`, the columns `order_date`, `customer_name`, `customer_email` and `customer_city` depend on `(org_id, order_ref)` only, the order, so every line repeated them.
- **Fix:** `staging.orders_2nf` (one row per order: **179**) and `staging.order_lines_2nf` (**355**), with a foreign key `(org_id, order_ref)` back to the order.
- Lahore Traders still had two cities across its orders, because the city is about the customer, not the order. That is the next form's job.

### 3NF (migration 0004): no column depends on another non-key column

- **Broke it:** order → customer → email, city; and line → product → category.
- **Fix:** the clean tables in `public`: `categories` (7), `products` (15), `customers` (10), `orders` (179) and `order_items` (355).
- **Check:** total revenue is **7,381,920 PKR** in both the 1NF lines and `order_items`, so no sale was lost or doubled.

### Design decisions

- **The company is in every key** (book lesson 19.7). Primary keys are `(org_id, …_id)`, and every foreign key includes `org_id`, e.g. `order_items (org_id, product_id) → products (org_id, product_id)`. A row can't point at another company's row, even by mistake. Every join in the code also matches `org_id`.
- **`unit_price` is copied onto `order_items` on purpose.** It is the price actually paid that day. Cooking Oil 5L went from 2650 to 2890 on 1 July: `products.list_price` says 2890 today, while older order lines keep 2650. If order lines pointed at the list price, raising a price would rewrite old invoices. It is not a 3NF violation, because the price paid depends on the order line, not only on the product.
- **A customer's city is where they are now**, taken from their most recent order: Lahore Traders → **Gujranwala**. If Stockroom ever needs "where did we deliver *that* order", it belongs on `orders` as a snapshot, the same idea as `unit_price`. Nothing asks for it yet.
- **A product's list price** is its most recent price paid.
- **Constraints:** `NOT NULL` everywhere it matters. `CHECK` on quantity > 0, prices ≥ 0, non-blank names, and an email shape. `UNIQUE (org_id, name)` for categories, products and customers. `UNIQUE (org_id, email)` for customers. `UNIQUE (org_id, order_ref)` for orders.
- **IDs** are `bigint GENERATED BY DEFAULT AS IDENTITY`, so the seed script can copy the demo rows into a company keeping their IDs: the composite keys keep them unique.

### ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers  ||--o{ orders : "places"
    orders     ||--|{ order_items : "has lines"
    products   ||--o{ order_items : "sold as"

    categories {
        text org_id PK
        bigint category_id PK
        text name "UNIQUE per org"
    }
    products {
        text org_id PK
        bigint product_id PK
        bigint category_id FK "(org_id, category_id)"
        text name "UNIQUE per org"
        numeric list_price "today's price"
    }
    customers {
        text org_id PK
        bigint customer_id PK
        text name "UNIQUE per org"
        text email "UNIQUE per org"
        text city "where they are now"
    }
    orders {
        text org_id PK
        bigint order_id PK
        text order_ref "UNIQUE per org, e.g. SO-1001"
        bigint customer_id FK "(org_id, customer_id)"
        date order_date
    }
    order_items {
        text org_id PK
        bigint order_id PK "FK (org_id, order_id)"
        int line_no PK
        bigint product_id FK "(org_id, product_id)"
        int quantity "CHECK > 0"
        numeric unit_price "price paid, copied on purpose"
    }
```

## Tenant isolation

- The company comes only from the verified token (`org_id` claim) and the membership check in `src/tenant.ts`, as in step 4. No tool takes a company or user ID.
- Every query has `WHERE … org_id = $1`, with `$1` set from that identity, and every join matches `org_id`.
- The tests prove it: another company gets no rows from any of the ten questions or four comparisons; every query and join is checked for `org_id`; no tool's input has a company or user field; and a removed member is refused (403).
- Step 6 adds a second lock: row-level security, so Postgres itself filters by company even if a query forgets.

## Self-check before committing

| Area | Grade | Evidence |
| --- | --- | --- |
| Correctness | 9.5 | 19 tests pass. The four migrations ran cleanly on the fresh `step-05` branch. Total revenue matches between the 1NF lines and the clean tables (7,381,920 PKR). Every question and comparison was checked against known values |
| Security and tenant isolation | 9 | Fixed, parameterized queries only. `org_id` in every key and join (tested). Another company sees nothing (tested). No company or user ID in any tool input (tested). Errors hide SQL. No secrets in git |
| Clarity | 9.5 | Every migration states its rule and what breaks it, and each question's SQL is written out in full |

**Known gaps, closed in step 6:**

- **No row-level security yet.** Isolation relies on every query remembering `org_id = $1`. The tests check that, but Postgres itself doesn't enforce it until step 6.
- **The Worker connects as the database owner** (`neondb_owner`). Step 6 adds a least-privilege connector role that can't change the schema and has no `BYPASSRLS`.
- **The tests need the internet:** they read the Neon dev branch.

## How to run, test and deploy

```bash
cd step-05-relational-databases
npm install
cp .dev.vars.example .dev.vars      # add BETTER_AUTH_SECRET and your Neon dev branch's DATABASE_URL
npm run auth:migrate:local          # Better Auth's tables in the local D1
npm run db:migrate                  # sales migrations on the Neon branch in .dev.vars
npm run dev                         # http://localhost:8787/mcp
npm test                            # 19 tests (they read the Neon dev branch)
npm run typecheck
```

Deploying (done once for this step):

```bash
DATABASE_URL="$(npx neonctl connection-string step-05 --pooled)" npm run db:migrate
npx neonctl connection-string step-05 --pooled | npx wrangler secret put DATABASE_URL
openssl rand -base64 32 | npx wrangler secret put BETTER_AUTH_SECRET
npm run auth:migrate:remote
npm run deploy
DATABASE_URL="$(npx neonctl connection-string step-05 --pooled)" npm run db:seed -- --org <my company id>
```

## What this step taught me

- Better Auth encrypts its signing keys with each Worker's secret, so two Workers can't share one auth database unless they share the secret. Each step gets its own D1.
- Without connection pooling, every tool call pays for a fresh connection to Singapore (about half a second). Tests that make many calls needed a longer time limit. Hyperdrive in step 6 fixes this.
- _(add your own)_

## Fix added on 30 November 2026 (found in step 10)

Better Auth is built on a server copy's first request and starts its setup in the background. If that first request was one that doesn't wait for it (a visit to `/`, `/login` or an unknown path), Cloudflare dropped the half-finished setup when the request ended, and every later request in that copy crashed with error 1101. `src/index.ts` now waits for the setup (`auth.$context`) on every request, and throws away a failed setup so the next request starts again. See step 10's NOTES.md for how it was found.

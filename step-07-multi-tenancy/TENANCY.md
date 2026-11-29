# Tenancy decision record

**Status:** decided, 29 November 2026. **Server:** the Stockroom sales MCP server, step 7.

## The situation

Stockroom is signing **many small distributors** on a shared plan, and **one large retailer** that insists on its **own database** (and, later, its own sign-in). One deployment must serve them all. A single leak between companies would end Stockroom's business.

## The three ways to keep companies apart

| | 1. Shared schema + row-level security | 2. A schema per company | 3. A database (or Neon project) per company |
| --- | --- | --- | --- |
| **How** | One set of tables. Every row has `org_id`; RLS shows each transaction only its company's rows | Same tables copied into one Postgres schema per company | Each company has its own database (here, its own Neon project) |
| **Isolation** | Logical: Postgres policies on every row (`USING` + `WITH CHECK`), plus `org_id` in every key and query. A bug in a policy or a missed `forTenant()` is the risk; tests guard it | Logical: depends on every connection pointing at the right schema (`search_path`). One wrong path reads another company | **Physical**: another company's data isn't on the connection at all. The risk moves to routing (picking the right database) |
| **Cost** | Lowest: "a few rows" per company, one database to pay for | Low, but every company is a set of tables | Highest per company: a database, often its own compute. Neon scales idle projects to zero, so inactive ones cost almost nothing |
| **Migrations** | One migration, run once | The same migration once **per schema** | The same migration once **per database**; we need a runner that walks every tenant database |
| **Noisy neighbours** | One company's heavy queries slow the others | Same as 1 (shared compute), and thousands of schemas strain Postgres's catalog | None: own compute, so one company's spike doesn't touch the others. The limits are connections and a bill per database |
| **Backup and restore** | Whole-database backups. Restoring **one** company means picking its rows out of a restore | Copy or drop one schema | Per-company point-in-time restore, without touching anyone else |
| **Compliance and residency** | All companies' data in one place, one region | One region | Each Neon project can be in its **own region**, and a company's data can be handed over or deleted as a whole |

Sources: book lesson 19.7 ("Shared tables, or a database per company?") and Neon's multitenancy guide.

**Where they disagree.** The book says *start every company in shared tables* and move a company only *for a reason you can write down* (a residency contract, a size that would slow the others, or its own backup schedule). Neon's guide calls shared tables *a good starting point* but, for SaaS, recommends **one project per customer**, because Neon's scale-to-zero makes idle projects nearly free. Neon also says schema-per-tenant *doesn't reduce operational complexity or costs* compared with many databases.

## The decision

1. **Default (the "shared" tier): shared schema with row-level security.** Most of Stockroom's customers are small distributors. One schema keeps cost and migrations simple, and steps 5 and 6 already made it safe: `org_id` in every key, forced RLS, a least-privilege role, `forTenant()`, and a data matrix that caught three planted bugs.
2. **The "enterprise" tier: a dedicated Neon database per company**, for a company that gives a written reason, such as the large retailer's contract demanding its own database. It gets its own Neon project and its own Hyperdrive config. It runs **the same numbered migrations and the same RLS policies**, so the code is identical and RLS stays as a second lock even where only one company lives.
3. **Schema-per-company: not used.** It gives most of the operational cost of model 3 without its physical isolation, per-tenant restore or region choice.

**Why this mix:** it follows the book's default and its rule for moving a company, and uses Neon's recommended model exactly where a customer pays for it. Moving a company later is a data copy plus one change in the `tenants` table, with no code change.

## Where the server touches company data, and how each gets the tenant

The tenant context `{ orgId, userId, role, tier }` is resolved **once per request** in `src/tenant.ts`, from the verified token (`sub`, `org_id`) plus a fresh membership lookup. Nothing below takes a company or user ID from tool input.

| Place | What it touches | How it gets the tenant |
| --- | --- | --- |
| Sales tools: `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary`, `create_order` | Neon business tables | The tenant router picks the company's database; `forTenant()` sets `app.tenant_id` for one transaction; queries also say `org_id = $1` |
| `describe_schema` | Postgres catalogs only (no company rows) | Runs through the router anyway, so it describes the database that company actually uses |
| Company tools (new): `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member` | D1 auth tables (members, invitations); settings in Neon; settings cache in KV | Membership queries filter by the context's `orgId`/`userId`. Settings go through `forTenant()`. KV keys are built by `tenantKey(ctx, "settings")` → `org:<orgId>:settings` |
| `list_company_members` | D1 `member` + `user` | `WHERE organizationId = ctx.orgId` |
| Resources and prompts | None since step 5 | Any future one receives the same context |
| KV | Settings cache | Only through `tenantKey()`; no raw keys anywhere |
| Logs | Errors | Only error types and Postgres codes, never messages or rows; when a company is named, it's the `orgId`, never data |
| Later steps | Durable Objects, queue messages, Workflow params, tasks, events | `tenantObjectName(ctx)` and a `TenantEnvelope { orgId, userId, requestId }`, added now with unit tests |

## Cross-tenant test results

`tests/tenancy/cross-tenant.test.ts`, run with `npm test` on 29 November 2026: **13 of 13 passed**. The whole suite: **71 of 71**.

Companies: **A** = `test-a`, shared tier (shared database, RLS); **B** = `test-ent`, dedicated tier (its own Neon project, `HYPERDRIVE_ENTERPRISE`); `test-b`, another shared company with an identical copy of A's data, so a leak into A would double A's numbers. B is given an order and settings that exist nowhere else.

**The router sends each company to its own database**

| Check | Result |
| --- | --- |
| B sees its 179 copied orders + its 1 new order, from the enterprise database | ✅ 180 |
| B has no rows at all in the shared database | ✅ 0 |
| A sees exactly its own orders | ✅ 179 |

**A attacks B. Every attempt must fail**

| Attack | Result |
| --- | --- |
| Guessed order number: page through all of A's orders, and search by B's new order number | ✅ B's order never appears (A sees exactly 179) |
| A tool argument naming another company (`org_id`, `company`, `user_id` added to four tools) | ✅ Rejected: every tool's input is strict |
| Switching to a company A isn't in (a token naming B) | ✅ 403 before any tool runs |
| Guessed resource URI | ✅ The server has no resources; a guessed URI is not found |
| KV keys: read settings; build B's settings key | ✅ A reads its own (PKR, not B's AED); `tenantKey` refuses parts with `:`, so B's key can't be forged |
| A query with its `WHERE` clause removed | ✅ Shared database: A sees 1 company, 179 orders. Enterprise database (if a bug routed A there): 0 rows |
| Writing a row labelled with B's id into B's database | ✅ "new row violates row-level security policy" |
| A's admin removes B's member | ✅ "isn't a member of this company" (the same answer as for an unknown email) |

**Losing access takes effect on the next call**

| Check | Result |
| --- | --- |
| A removed member of the dedicated company | ✅ 403 on the very next call |
| A demoted admin calls an admin tool | ✅ "403 Forbidden … your role in this company is 'member'" |

Also covered elsewhere in the suite: the data matrix from step 6 (every table and tool, the policies themselves, the role's limits), unit tests for `tenantKey`, `tenantObjectName` and `TenantEnvelope`, and the company tools' rules (members can't change settings, can't remove yourself, existing accounts only).

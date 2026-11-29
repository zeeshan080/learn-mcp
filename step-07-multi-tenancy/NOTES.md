# Step 07: Multi-tenant MCP servers and databases — my notes

**Live MCP URL:** https://learn-mcp-step-07.zeeshan080.workers.dev/mcp

**Done when:** _(write in your own words, e.g. "One deployment serves a shared-tier company and a dedicated-tier company from different databases, and a cross-tenant suite proves neither can reach the other.")_

The decision record, with the comparison of isolation models, the choice and the cross-tenant results, is in **[TENANCY.md](TENANCY.md)**.

## What I built

| Part | Where | What it does |
| --- | --- | --- |
| Tenant context | `src/tenant.ts` | `{ orgId, userId, role, tier, database, requestId }` resolved **once per request** from the verified token, with membership, role and tier read from D1 every time |
| Helpers | `src/tenant.ts` | `tenantKey(ctx, ...parts)` → `org:<orgId>:…` (refuses `:` in parts), `tenantObjectName(ctx)` → `org:<orgId>:user:<userId>`, `TenantEnvelope { orgId, userId, requestId }` for later steps |
| Tenants catalog | D1 migration `migrations/0002_tenants.sql` | `org_id → tier → database binding`. No row means shared |
| Tenant router | `src/tenant-db.ts`, `src/db.ts` | `forTenant(ctx, fn)` opens the company's database (`HYPERDRIVE` or `HYPERDRIVE_ENTERPRISE`), sets `app.tenant_id` for one transaction, runs the tool's queries. **No tool knows which tier it's on** |
| Enterprise database | Neon project `learn-mcp-enterprise` (branches `main`, `dev`) | The dedicated company's own database: same migrations, same role, same RLS, its own Hyperdrive (caching off), and only that one company's rows |
| Migrations everywhere | `scripts/migrate-all.ts` (`npm run db:migrate:all`) | Runs the numbered migrations on every `OWNER_DATABASE_URL*` database |
| Strict tool inputs | `src/server.ts` (`strictInput`) | An unexpected field like `org_id` is **rejected**, not ignored |
| Company tools | `src/company.ts` | `list_my_companies`, `get_company_settings`, `update_company_settings` (admin), `invite_member` (admin), `remove_member` (admin) |
| Settings | Neon migration `0007_company_settings.sql` | One row per company, forced RLS, cached in KV under `org:<orgId>:settings` for 5 minutes, cache cleared on update |
| Cross-tenant suite | `tests/tenancy/cross-tenant.test.ts` | 13 attacks from a shared company on a dedicated one. All fail (results in TENANCY.md) |

## Live set-up

| Company | Tier | Database |
| --- | --- | --- |
| My company | shared | Neon `learn-mcp` / branch `step-07`, row-level security |
| BigMart (a second account) | dedicated | Neon project `learn-mcp-enterprise` / branch `main`, holding only BigMart |

To move a company to its own database: `npm run db:seed:dedicated -- --org <id>` (or copy its real rows), then add its row to the `tenants` table. No code changes.

**Confirming which database each company reached:** the screenshots show it (BigMart's order SO-1180 and its AED currency exist only in its own database; my company still shows SO-1178 and PKR). In the Neon console, each project's Monitoring page shows its own queries, and each Hyperdrive config has its own metrics in the Cloudflare dashboard.

## Decisions worth explaining

- **The company only ever comes from the token.** A token speaks for one company for its whole life. `list_my_companies` tells people to **reconnect** to work in another company; no tool switches it.
- **Role and membership are re-read on every request**, so a removed member or demoted admin is affected on their **next call**, not when their token expires (book lesson 18.14's gap, closed).
- **`invite_member` only adds existing accounts.** Auto-accepting invitations at sign-up would be dangerous here: emails aren't verified, so anyone could sign up with an invited address and walk into the company. It uses Better Auth's organization plugin (`addMember`).
- **`remove_member` writes Better Auth's `member` table directly**, because Better Auth's own `removeMember` needs a browser session, which an AI app's token isn't. Nobody can remove themselves, so a company is never left without an admin (a "last admin" check would have been code that can never run, so I left it out).
- **The same "not a member" answer** for an unknown email and for someone in another company, so the tool can't be used to discover who has an account.
- **The dedicated database also has RLS and the same role.** With one company in it, RLS seems unnecessary, but it is the second lock: the suite shows that even if a bug routed company A to B's database, A would see 0 rows and couldn't write.
- **A "Use a different account" link on the Allow page.** Reconnecting an AI app reused whoever was already signed in, so a second person on the same computer couldn't connect. The link signs out and returns to sign-in with the connection still in progress. (It worked in Claude; in ChatGPT's sign-in window it didn't, so I connected BigMart through Claude instead.)

## Tests

**71 tests** in 8 files, through Hyperdrive as `stockroom_app`, against the dev branches of both databases: sign-in and discovery, roles, sales questions, order tools, the data matrix from step 6, tenant helpers, company tools and the cross-tenant suite. `test/global-setup.ts` resets the test companies before each run: `test-a`, `test-b` and `test-w` in the shared database, and `test-ent` in the enterprise database.

## How to run

```bash
cd step-07-multi-tenancy
npm install
cp .dev.vars.example .dev.vars        # BETTER_AUTH_SECRET, BETTER_AUTH_URL
cp .env.example .env                  # both owner URLs (dev branches), then:
echo "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=$(node scripts/connector-url.ts)" >> .env
echo "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE=$(OWNER_DATABASE_URL=<enterprise owner url> node scripts/connector-url.ts)" >> .env
npm run db:migrate:all                # every tenant database
npm run auth:migrate:local
npm test                              # 71 tests
npm run dev
```

Production used the same commands with the production owner URLs (`step-07` and the enterprise `main` branch), one Hyperdrive per database (`--caching-disabled`), `npm run auth:migrate:remote`, a `BETTER_AUTH_SECRET` secret and `npm run deploy`.

## What this step taught me

- A dedicated database moves the risk from the rows to the routing, which is why the dedicated database keeps RLS too.
- Small usability gaps (no way to switch accounts) block real work just as much as bugs do.
- _(add your own)_

## Fix added on 30 November 2026 (found in step 10)

Better Auth is built on a server copy's first request and starts its setup in the background. If that first request was one that doesn't wait for it (a visit to `/`, `/login` or an unknown path), Cloudflare dropped the half-finished setup when the request ended, and every later request in that copy crashed with error 1101. `src/index.ts` now waits for the setup (`auth.$context`) on every request, and throws away a failed setup so the next request starts again. See step 10's NOTES.md for how it was found.

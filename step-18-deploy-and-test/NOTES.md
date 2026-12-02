# Step 18 notes: deploying and testing

**Live MCP server (production):** https://learn-mcp-step-18.zeeshan080.workers.dev/mcp
Staging (used by CI): https://learn-mcp-step-18-staging.zeeshan080.workers.dev/mcp

**Defence video:** _(link here)_

## What I built

Stockroom Sales now runs in two live environments, staging and production, released by a pipeline that tests first and deploys only after a person approves. Details in [RELEASE.md](RELEASE.md).

- **Environments** (`wrangler.jsonc`): `env.staging` and `env.production`, each with its **own** sign-in database (D1), Neon databases (new projects `learn-mcp-3` and `learn-mcp-enterprise-3`, branches `step-18-staging` and `step-18-production`), Hyperdrive connections, settings cache, 4 queues, report Workflow and secrets. Nothing is shared, so no company's data, sign-ins or settings can cross between environments. The top level is local development only, with IDs that aren't real: a deploy that forgets `--env` fails instead of touching live data.
- **Secrets per environment**: different `BETTER_AUTH_SECRET` and `CONFIRM_HMAC_KEY` in each. `EVAL_TOKEN_SECRET` exists on **staging only**, and production refuses the eval sign-in route whatever the secret (`ENVIRONMENT`), tested in `test/eval-token.test.ts`.
- **CI/CD** (`.github/workflows/step-18-release.yml`): every push runs the tests; a push to main then releases to **staging**, runs the **cross-tenant check** on the live staging server and the **evals** (fails below 90%), and **waits for my approval** (GitHub environment `production`) before releasing to production. Each job reads only its own environment's secrets.
- **Gradual release** (`scripts/release.ts`): uploads a new version, sends it 10% of traffic, checks that version directly (`/health`, sign-in discovery, `/mcp` 401) for a few minutes, then 100%, or rolls back automatically. A release with a Durable Object change falls back to a full deploy (a version upload can't apply it).
- **Cross-tenant check on staging** (`scripts/smoke-tenants.ts`): eval company A creates an order with a unique note; company B can't see it or cancel it ("Your company has no order"); A can cancel it, so B was refused for the right reason.
- **`/health`**: the environment and the Worker version that answered, used by the release checks and to confirm a rollback.
- **Test plan** ([TEST-PLAN.md](TEST-PLAN.md)): every tool, widget and skill, in Claude and ChatGPT. **Release checklist** with rollback and what to watch: [RELEASE.md](RELEASE.md). [CHANGELOG.md](CHANGELOG.md) from version 1.18.0.

### No custom domain

Production uses its workers.dev address. With a domain on Cloudflare, it would be one line in `env.production` (`"routes": [{ "pattern": "mcp.example.com", "custom_domain": true }]`), plus `BETTER_AUTH_URL` changed to that address (sign-in and the token audience are tied to it), and the apps reconnected.

## First release (2 December 2026)

- Both environments migrated, given their own secrets and deployed. `/health`, sign-in discovery (200), login (200) and `/mcp` without a token (401) answered correctly on both.
- The eval route: **200 on staging, 404 on production**, even with the staging secret.
- On staging: **cross-tenant check 6 of 6**, **evals 30 of 30** ($0.20).

What went wrong first:
1. The first release tried a gradual rollout and Cloudflare refused it: setting the secrets had already created an empty first version, so the script thought something was live, but a version upload can't create the Durable Object class. The script now falls back to a full deploy whenever a Durable Object change is pending.
2. My cross-tenant script sent `lines` instead of `items` to `create_order`; the server's input check refused it with a clear message.
3. The first eval run was refused at sign-in once on the fresh server and passed on every run after; the cross-tenant script now asks for its two tokens one after the other.
4. My shell already had an unrelated `STOCKROOM_ENV=dev`, which my new guard read; the guard's setting is now called `LEARN_MCP_TARGET`.

## Pipeline run

**First run** (commit 53b2817): **test** green; **staging** green (gradual release, cross-tenant check 6 of 6, evals 30 of 30, $0.23); **production** waited for my approval, then **rolled itself back**: the release script's first check of the new version ran before Cloudflare had spread the new 10% split, so the old version answered and the script treated that as a failure. Production stayed on the working version the whole time, so the automatic rollback was tested for real, by accident. Fix: the script now waits up to 2 minutes for the new version to be reachable (retrying every 5 seconds) before judging it; real failures still roll back at once. Tested on staging, then pushed again.

**Second run** (574b168): the new version answered at first, then a later check during the watch landed on the old version again and the script rolled back. While a split spreads, Cloudflare doesn't honour the version-override header on every request, so an answer from the old version says nothing about the new one. Fix: such answers are now skipped, and the release fails only on a real error or if fewer than 3 checks reach the new version. On staging: **11 checks passed** on the new version over 2 minutes, then 100%.

**Third run** (8eb1da8): **all green**. Test, staging (cross-tenant 6 of 6, evals 30 of 30), my approval (`ci_approve.png`), then production: the new version passed **18 checks** during a 3-minute 10% canary and went to 100% (`ci_cd_flow.png`). `/health` on production shows version `049dc2aa…`, tag `8eb1da8`.

## Practice rollback

On 2 December 2026, with the CLI, confirmed by `/health` each time:

| Time | Action | Production served |
| --- | --- | --- |
| 21:32:35 | before | `049dc2aa…` (release 8eb1da8) |
| 21:32:42 | `npx wrangler rollback --env production --message "practice rollback (step 18)"` | `6e8034db…` (release 42b39f0) by 21:32:49 |
| | sign-in discovery 200, `/mcp` without a token 401 | still working |
| 21:32:57 | `npx wrangler rollback 049dc2aa… --env production --message "practice over: back to release 8eb1da8"` | `049dc2aa…` by 21:33:03 |

Each switch took about 7 to 14 seconds to reach every request. Both moves are recorded with their messages in the Worker's **Deployments** list. The pipeline also rolled back for real, twice, on its own (first and second runs above).

## Cross-client test plan

On production, in a new chat per app: **Claude** (claude.ai, BigMart, dedicated tier) and **ChatGPT** (my company, shared tier). The quick block of [TEST-PLAN.md](TEST-PLAN.md) (11 rows: sign-in and companies, orders table, chart, policy search, order form, create and cancel with confirmation, the report task, events, the skill, and isolation between the two companies) passed **in both apps**. Screenshots: `claude.png`, `claude_1.png`, `chatgpt.png`, `chatgpt_1.png`. Claude Desktop isn't available on Linux; it uses the same connector as claude.ai.

## Reflection

_(three lines in my own words: Learned, Hard, Next on my own)_

# Releasing Stockroom Sales (step 18)

Two live environments, each with its own everything:

| | Staging | Production |
| --- | --- | --- |
| Worker | `learn-mcp-step-19-staging` | `learn-mcp-step-19` |
| Address | `https://learn-mcp-step-19-staging.zeeshan080.workers.dev/mcp` | `https://learn-mcp-step-19.zeeshan080.workers.dev/mcp` |
| Sign-in database (D1) | `learn-mcp-auth-19-staging` | `learn-mcp-auth-19-production` |
| Sales databases (Neon) | `learn-mcp-3` and `learn-mcp-enterprise-3`, branch `step-19-staging` | same projects, branch `step-19-production` |
| Cache (KV), queues, report Workflow | `learn-mcp-19-staging-*` | `learn-mcp-19-production-*` |
| Secrets | their own `BETTER_AUTH_SECRET`, `CONFIRM_HMAC_KEY`, **plus** `EVAL_TOKEN_SECRET` | their own `BETTER_AUTH_SECRET`, `CONFIRM_HMAC_KEY` only; the eval route is **off** |
| Who uses it | CI (evals, cross-tenant check), me before a release | Claude and ChatGPT users |

Local development (`npm run dev`, `npm test`) uses the `step-19-dev` branches and Wrangler's local simulations; its config IDs are deliberately not real, so a deploy without `--env` fails instead of touching a live environment.

## The normal path (CI)

1. Work on a change locally; `npm test` passes.
2. Add a line to **CHANGELOG.md** under "Unreleased" and bump `version` in `package.json` (see Versioning).
3. Commit and push to `main` in GitHub Desktop. **Actions → step-19 release** then:
   - **test**: type-check and every test, on the dev branches;
   - **staging**: migrate D1 and both Neon databases, gradual release (10% for 1 minute, then 100%), the **cross-tenant check** on the live staging server, and the **evals** (blocks below 90%);
   - **production**: waits. Read the staging results, then **Review deployments → Approve**. It migrates production and releases gradually (10% for 3 minutes, then 100%).
4. After it finishes: run the [test plan](TEST-PLAN.md) quick block (A3, B1, D2, E7) in both apps, and watch for 15 minutes (below).

## Versioning

- `package.json` `version` follows **semver**: patch for a fix, minor for a new tool or option, major for a change that breaks clients (a renamed or removed tool, a narrower input).
- Every Cloudflare version is tagged with the commit (`--tag <sha>`), and `/health` shows the version that answered, so a bug report can be matched to its code.
- A renamed tool or changed description is a **minor** release at least: re-run the evals and the test plan, because the models choose tools by those words.

## Gradual rollout

`npm run release -- staging|production` (`scripts/release.ts`):

1. `wrangler versions upload`: the new code becomes a version that serves nothing yet.
2. `wrangler versions deploy NEW@10% OLD@90%`: one request in ten goes to it.
3. It waits (up to 2 minutes) until the new version is reachable, then for `CANARY_MINUTES`, every 10 seconds, checks the **new version directly** (the `Cloudflare-Workers-Version-Overrides` header): `/health` names it, sign-in discovery answers 200, `/mcp` without a token answers 401. While the split spreads, some checks still land on the old version; those are skipped, and at least 3 must reach the new one.
4. All good: `NEW@100%`. Any failure: `OLD@100%` (automatic rollback) and the job fails.

What a version upload does **not** carry: new or changed bindings, queue consumers, the Workflow, Durable Object migrations, and secrets. Those go out with `npm run deploy:staging`, then (after checking staging) `npm run deploy:production`, which switches all traffic at once. Change a secret with `npx wrangler versions secret put NAME --env <env>` (it makes a new version you can roll out).

## Rollback

| When | Do |
| --- | --- |
| The release script failed its checks | Nothing: it already went back to the old version |
| A problem shows up after a release | `npx wrangler rollback --env production --message "why"` (back to the previous version), or choose a version in **Workers & Pages → learn-mcp-step-19 → Deployments** |
| Back to a specific version | `npx wrangler versions list --env production`, then `npx wrangler rollback <version-id> --env production --message "why"` |
| Then | Check `/health` shows the old version ID, run test plan A3 and B1, write what happened in CHANGELOG.md |

**Database changes don't roll back** with the code. So migrations must be backwards-compatible: add columns and tables, don't rename or drop them in the same release as the code that stops using them. Drop them in a later release, once no live version needs them.

## After each release: what to watch (15 minutes)

In **Workers & Pages → learn-mcp-step-19 → Observability** (see OBSERVABILITY.md):

- **Errors:** `event = "tool_call"` and `outcome = "error"`, grouped by `tool`. Any new tool in that list is a regression.
- **Speed:** the 95th percentile of `ms` for `tool_call` and for `db.transaction` spans, against the hour before.
- **Refusals:** `outcome = "refused"` (scopes, roles, rate limits). A jump after a release usually means a changed check.
- **Sign-in:** discovery and `/api/auth/*` status codes in **Metrics**; any 5xx means people can't connect.
- **Background work:** the import queues' backlog and dead letters, and the report Workflow's errored runs.
- **Traces:** open two or three `/mcp` requests and compare their timelines with the last release's.

If any of these is clearly worse: roll back first, investigate second.

## Release checklist

- [ ] `npm test` passes locally; CI **test** is green
- [ ] CHANGELOG.md and the `package.json` version are updated
- [ ] Migrations are backwards-compatible (nothing renamed or dropped that the live version uses)
- [ ] Staging release, **cross-tenant check** and **evals (≥ 90%)** passed in CI
- [ ] Bindings, queues, Workflow or Durable Object classes changed? Then `npm run deploy:staging` and `deploy:production` instead of a version release
- [ ] Production approved in GitHub; the gradual release finished at 100%
- [ ] `/health` on production shows the new version ID
- [ ] Test plan quick block in Claude and ChatGPT
- [ ] 15 minutes of watching the logs and traces: no new errors, no slowdown

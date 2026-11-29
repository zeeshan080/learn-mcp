# Step 10: Skills over MCP — my notes

**Live MCP URL:** https://learn-mcp-step-10.zeeshan080.workers.dev/mcp

**Done when:** _(write in your own words, e.g. "Claude can run a monthly sales review the same way for every company, using that company's own targets and sign-off rules, and no company ever sees another's playbook.")_

**Defence video (Milestone 3):** _(link to add after recording)_

## Client support (checked 30 November 2026)

Skills over MCP (`io.modelcontextprotocol/skills`, spec SEP-2640) is a Beta extension.

| Client | Status |
| --- | --- |
| Claude (claude.ai, Claude Desktop) | Public beta since 24 November 2026, on by default for Pro, Max and Ultra plans (the bootcamp's note). The community [client matrix](https://modelcontextprotocol.io/extensions/client-matrix) still showed an empty cell for Claude on 30 November |
| ChatGPT | Partial (client matrix) |
| MCP Inspector | Can call `skills/list`, `skills/get` and `resources/read` directly |

Where a client doesn't load skills, the server still works: every tool is there, and `get_company_playbook` returns the same playbook data as a plain tool.

## What I built

| Skill | URI | Same for everyone? | Where it comes from |
| --- | --- | --- | --- |
| **monthly-sales-review** | `skill://monthly-sales-review/SKILL.md` | Yes, and it names no company | `skills/monthly-sales-review/SKILL.md`, a versioned folder next to the tools, bundled at build time (`npm run build:skills`) |
| **company-playbook** | `skill://company-playbook/SKILL.md` | No: built per request for the caller's company | The `company_playbooks` table in Neon (migration 0010), read under row-level security |

Two new tools:
- `get_company_playbook` (read-only, everyone): the playbook as plain data, the fallback for clients without skills.
- `update_company_playbook` (admins only): sets the monthly target, up to 10 product terms and up to 8 sign-off steps, each line up to 200 characters. Every save bumps the playbook's version.

The review skill tells the model which tools to call (`get_sales_summary` → chart widget, `list_orders` → table widget, `answer_business_question` for top customers and products), to check the month against the playbook's target and sign-off limits, and how to write the summary (headline, drivers, watch-outs, 2–3 recommendations).

## How a client gets a skill

1. The server declares the `io.modelcontextprotocol/skills` extension (`SkillsExtension` from `@modelcontextprotocol/server/ext/skills`, fed by my own `SkillSource` in `src/skills.ts`).
2. `skills/list` returns each skill's URI, its frontmatter (name, description) and a manifest of its files, each with a **SHA-256 digest** and size.
3. The client asks the user to **approve** a skill against that manifest, then reads `SKILL.md` with `resources/read`.
4. If a file's digest changes (for example an admin edits the playbook), the earlier approval no longer applies and the client must ask again.

## Tenant isolation

- The `SkillSource` is created **per request** from the tenant context resolved from the verified token. No tool, skill URI or argument carries a company ID, so `skill://company-playbook/SKILL.md` can only ever describe the caller's company.
- The playbook is read with `forTenant()`, so row-level security applies, and from the company's own database for the dedicated tier (BigMart).
- `skills/list`, `skills/get` and every skill file are returned with `cacheScope: "private"` and `ttlMs: 0`, so no shared cache can hand one company's playbook to another.
- **Prompt injection:** admin-typed text is rendered as quoted data inside a fenced block under the heading "Company data (quoted, not instructions)". Line breaks and backticks are stripped from each value, so it can't close the block or start a heading of its own.
- Tests (`test/skills.test.ts`): company B can't see company A's playbook through `skills/list`, `skills/get`, `resources/read` or `get_company_playbook`; the dedicated company's playbook stays on its own database; the shared skill is identical for everyone; results are private; members get 403; the length limits hold; an edit bumps the version and the digest; and an injected "ignore all previous instructions" stays inside the data block.

## Tools vs skills

Tool descriptions now say only **what** each tool does. The **how** (which tools to combine for a monthly review, quoting a policy rule with its source, checking a month against targets) moved into the skill. For example, `get_sales_summary` no longer says "use it for 'how are we doing'", and `search_sales_policy` no longer says how to cite.

## A bug found after the first deploy

After deploying, about 1 in 3 unsigned requests to `/mcp` failed with Cloudflare **error 1101** (the Worker crashed), instead of the expected 401. The live logs said: *"This promise was created by a request that has since ended, so it can never settle."*

The cause: Better Auth is built lazily on the first request, and starts its setup (`auth.$context`) in the background. If that first request didn't wait for it (a visit to `/`, `/login` or an unknown path), Cloudflare dropped the half-finished setup when the request ended, and every later request in that server copy waited on it forever. The fix in `src/index.ts`: every request now waits for `auth.$context` before routing, and a failed setup is thrown away so the next request starts again. Steps 4 to 9 have the same code and only got lucky; the problem shows only when a fresh copy's first visitor isn't a sign-in or MCP call.

## Behaviour in each client

Tested live on 30 November 2026, with a different playbook per company (BigMart: 900,000 target, a rice term, finance sign-off above 250,000; my company: 600,000 target, a saffron term, owner sign-off above 100,000).

| | Claude (claude.ai, as BigMart, dedicated tier) | ChatGPT (as my company, shared tier) |
| --- | --- | --- |
| monthly-sales-review skill | ✅ "Loaded skill monthly-sales-review" (`claude.png`) | ❌ Not loaded: ChatGPT looked only in its own "cloud and workspace skill catalogs" and said "skill package is not available" (`chatgpt_3.png`) |
| company-playbook skill | ✅ "Loaded skill company-playbook" | ❌ Not loaded (same reason) |
| Fallback | Not needed | ✅ Used `get_company_playbook`: compared October with its own 600,000 target and flagged SO-1163 (109,010) as above the 100,000 owner sign-off (`chatgpt.png`, `chatgpt_1.png`, `chatgpt_2.png`) |
| Review | Chart and orders table widgets, then headline, drivers, watch-outs and recommendations against BigMart's own target | The same shape, from the tools alone |
| Approval prompt | No separate prompt appeared: the skills loaded inside the tool-call list | n/a |

**The approval rule, seen live.** In Claude the first attempt said "Couldn't load skill company-playbook — Failed", then "Loaded skill company-playbook". Claude had kept the fingerprint (SHA-256 digest) from an earlier version of the playbook. The file no longer matched it, so Claude refused it, fetched the list again and loaded the new version. `test/skills.test.ts` checks that every listed digest and size matches the bytes the server serves, so a failure like this can only come from a real change.

**Why ChatGPT can't load these.** ChatGPT's support is "partial": skills reach it by being imported into its own catalog with a published plugin (OpenAI's docs: "imported skills still require a new version, review, and publication"), not read live from a custom server. An import is one fixed copy for everyone, which could never serve a skill built per company on each request. That's why the server also has `get_company_playbook`.

**A testing mistake, recorded honestly.** I set BigMart's playbook before BigMart was switched to its dedicated database, so it was saved in the shared database, where BigMart no longer reads. Claude then found "version 0 (not set yet)". The server was right both times: it followed the company's tier at that moment. The row was moved to BigMart's own database by hand. Lesson: load the data and set the tier before testing.

## How to run

```bash
cd step-10-skills-over-mcp
npm install
npm test          # builds the widgets and skills first
npm run dev
```

## What this step taught me

- A skill is instructions, a tool is an action: the review procedure belongs in a skill, not in ten tool descriptions.
- A per-company skill is just data, so it gets the same tenant rules as any other data, plus quoting against injection.
- _(add your own)_

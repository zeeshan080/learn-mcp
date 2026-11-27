# Step 00: Readiness check — my results

Done on 27 November 2026.

## My tool versions

| Tool | Version |
| --- | --- |
| Node.js | v25.2.1 (24 or later ✅) |
| npm | 11.6.2 |
| Git | 2.53.0 |
| Wrangler (`npx wrangler`) | 4.168.0 |

Computer: Ubuntu Linux. There is no Claude Desktop app for Linux, so I work in Claude Code in the terminal, started in the root of my `learn-mcp` folder (the fallback the main README allows).

## The seven checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Yes. Forked and cloned; this file is committed, tagged `step-00-done` and pushed by me | Nothing needed |
| 2. The terminal | Yes. All four versions print; a new terminal window doesn't have a variable set with `export` in another window | Nothing needed |
| 3. Reading TypeScript | Yes, on the second try. First time I missed that `.int()` rejects 2.5 before `fetch` is called; I got a new set of three questions right | 14.4 "What is a schema?" and 14.5 "What rules can a schema hold?" |
| 4. HTTP, JSON and APIs | Yes. Status 200, `application/json; charset=utf-8`, `default_branch` is `main`, a missing repo gives 404; a Bearer token gives access to whoever holds it | Nothing needed |
| 5. SQL basics | Yes. One row, Karachi Foods 500; `WHERE` removes Lahore's only order before grouping; `orders.customer_id` is a foreign key to the primary key `customers.id` | Nothing needed |
| 6. Keeping secrets safe | Yes, with one correction: a Worker reads local secrets from `.dev.vars` (`.env` is for Next.js). Production uses `npx wrangler secret put NEON_URL`. A leaked key gets rotated first | 14.7 "Where does the key go?" (to fix the `.dev.vars` mix-up) |
| 7. Working with Claude | Yes. Claude checked my setup without editing files, `build-mcp-server` answered "a remote server over Streamable HTTP", and it confirmed it can't commit or push. No commits that I didn't make | Nothing needed |

## How I keep Claude from committing

A rule in a prompt isn't a permission, so `.claude/settings.local.json` (on my computer only, never pushed) makes it a boundary:

- **Blocked:** `git commit`, `git push`, `git tag`, `git reset`, `git rebase`, `gh pr create`, `gh repo delete`
- **Asks me first:** `wrangler deploy`, `wrangler secret put` (direct or through `npx`), `npm run deploy`, `gh api`

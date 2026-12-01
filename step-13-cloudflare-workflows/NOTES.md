# Step 13: Durable jobs with Cloudflare Workflows — my notes

**Live MCP URL:** https://learn-mcp-step-13.zeeshan080.workers.dev/mcp

**Done when:** _(write in your own words, e.g. "Anyone in a company can start a year-end report from Claude or ChatGPT, watch it build step by step, and an admin approves it before it's published; it survives failures, and it refuses to publish if the people involved have lost their rights.")_

## What I built

A **Workflow** (`SalesReportWorkflow` in `src/reports.ts`, binding `SALES_REPORT`) that builds one company's sales report for one year, plus three tools that drive it:

| Tool | Who | What it does |
| --- | --- | --- |
| `start_sales_report(year)` | any member | Records the run in a new `reports` table and starts the Workflow with the **tenant envelope** as its params. Returns the run ID at once |
| `get_report_status(run_id)` | any member of the company | The report's status, the step it's on, any error, and the report itself once built |
| `approve_report(run_id)` | **admins only** | Sends the `approval` event to the run, which is waiting for it |

## Workflows in plain words

- **Durable execution:** a run is split into **named steps**. Cloudflare saves each finished step's result. If a step fails it's **retried on its own**, and if the Worker restarts, the run continues after the last finished step instead of starting again.
- **Retries:** each database step retries 3 times (5, 10, 20 seconds) with a 1-minute timeout.
- **`step.waitForEvent`:** the run **hibernates** until an event arrives (or a timeout). Nothing runs and nothing is billed while it waits, even for days.
- **`step.sleep`:** the same idea for a fixed time (not needed here).

## The steps, and why each one is safe to retry

| Step | What it does | Why a retry is safe |
| --- | --- | --- |
| `check-starter` | Re-checks that the person who asked is still a member | Read-only |
| `read-orders-page-1..N` | Reads the year's orders 100 at a time (whole orders), through the tenant router, and keeps only small totals | Read-only, same input → same output |
| `compute-totals` | Totals by month, product and customer; the best month; the top 5 | A pure calculation, with no database |
| `save-report` | Saves the report and sets status **awaiting_approval** | Updates this run's own row to fixed values: twice is the same as once |
| `wait-for-approval` | Waits up to **7 days** for `approve_report` | Nothing runs while waiting. On timeout, the report is marked **expired** |
| `publish` | **Re-checks authority now**, then marks the report **published** (or **refused**) | Updates this run's own row; `published_at` keeps the first time |

## Authority, re-checked at the last moment

Approval can come days after the report was started, and the people involved can change in between. So right before publishing, the `publish` step re-reads from the database:
- is the **approver still an admin** of the company? (They may have been demoted since approving.)
- is the **starter still a member**? (They may have been removed.)

If either has lost the right, the report ends as **refused** with a clear reason, and nothing is published. Both cases are tested.

## Tenant isolation

- Every run carries the **tenant envelope** (`orgId`, `userId`, `requestId`) as its params, and every step reads and writes through `forTenant()` for that company, so row-level security and the tenant router (BigMart's own database) apply.
- `get_report_status` and `approve_report` first look up the run in the `reports` table **under row-level security**. Another company's run ID finds no row, so the tools answer "No report run of your company has that ID" and never ask Cloudflare about it (tested from a shared and a dedicated company).
- No tool takes a company or user ID; the approver is the caller from the verified token.

## Tests (`test/reports.test.ts`)

Using Cloudflare's Workflow test tools (`introspectWorkflow`):
- a full run: built page by page (163 orders in 2026 = 2 pages), waits, a member's approval refused (403), an admin's approval → **published**;
- a step that fails twice is **retried** and the run still finishes;
- a forced approval **timeout** → **expired**;
- BigMart's report reads its own database;
- the **starter removed** → refused; the **approver demoted** between approving and publishing → refused;
- another company can't check or approve a run; extra company or user fields are rejected.

## A bug the tests caught

The first version's steps returned the database driver's result object. A step's return value is **saved** by Cloudflare, so it must be plain data, and the step failed with "Could not serialize object of type Result". Now the steps return nothing or plain data only.

## Infrastructure note: new Neon projects from step 13

Neon's free plan allows **10 branches per project**, and `learn-mcp` was full (`main` plus the live `step-05` to `step-12` branches, plus a test branch). So from this step on, the server uses two new projects, `learn-mcp-2` (shared) and `learn-mcp-enterprise-2` (BigMart). Each was built by running **all the migrations from the start** (0001 to 0011, then 0012). I checked that the result matches step 12's database exactly: the same 106 columns, 13 row-level security policies, indexes, connector role and demo data (179 orders, 7,381,920 PKR). Steps 5 to 12 still run on their own branches in the old projects, untouched. This step's branches are `step-13` (live) and `step-13-dev` (tests).

## Behaviour in each client

Tested live on 1 December 2026 with "Start a sales report for 2026.", "How is my 2026 report going?", "Approve the report." and "Is the report published now?".

| | Claude (claude.ai, as BigMart, dedicated tier) | ChatGPT (as my company, shared tier) |
| --- | --- | --- |
| Start | ✅ `start_sales_report` returned the run ID at once; Claude checked once straight away and saw it queued (`claude.png`) | ✅ The same (`chatgpt.png`) |
| Check | ✅ `get_report_status`: built and **awaiting approval**, revenue **6,879,700** from **163 orders**, best month July 2026 | ✅ The same figures, plus 6,805 units and July's 864,460 |
| Approve | ✅ `approve_report`, then **published** at 13:40 (`claude_1.png`) | ✅ **Published** at 13:41 (`chatgpt_1.png`) |

**Checked in the live databases afterwards:** each company has one report, status `published`, with its approver recorded, each in its own database (BigMart's on its dedicated project).

`cloudflare_workflow.png` shows the Workflow in the Cloudflare dashboard while both runs were waiting: the dashboard draws the steps from the code (check-starter, the loop of page reads, compute-totals, save-report, then wait-for-approval, with expire as the timeout branch).

**Deploy lesson:** during the first deploy, setting up the sign-in database failed with a Cloudflare "Authentication error", and Better Auth then kept reporting missing tables even after they were created, until the Worker was redeployed. Since then, I check that step's result before deploying.

## How to run

```bash
cd step-13-cloudflare-workflows
npm install
npm test
npm run dev
```

## What this step taught me

- A long job should be a list of named, retryable steps, each saving only small, plain results.
- Waiting for a human is just another step, and authority must be checked again when the wait ends.
- _(add your own)_

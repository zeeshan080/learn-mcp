# Step 19 notes: an intent-driven sales dashboard

**Live MCP server (production):** https://learn-mcp-step-19.zeeshan080.workers.dev/mcp
Staging (used by CI): https://learn-mcp-step-19-staging.zeeshan080.workers.dev/mcp

## What I built

A manager asks in plain words ("how did we do last quarter?") and gets the right screen. The model chooses **which panels** to show; the server fills them with **this company's live data**; the dashboard widget draws them.

- **`show_sales_dashboard`** (`src/dashboard.ts`): up to 6 panels from a fixed library, each with fixed options (Zod enums, strict input):
  - `kpis`: revenue, orders, units, average order value, active customers, and **progress against the company's monthly target** (from its playbook, pro-rated to the period's days), each with its change from the comparison period;
  - `chart`: revenue, orders or units by month or week (a timeline) or by product or customer (a ranking);
  - `table`: top customers, top products, **slowing products** (biggest drops against the previous period) or recent orders;
  - `activity`: what's happening now, fed from everything the server already has: the user's **draft order** (their Durable Object, step 11), their **imports** (Queues, step 12), the company's **report runs** (the Workflow, step 13) and **recent events** (step 15).
- **Periods are computed by the server** from today's date (`this_month`, `last_quarter`, `last_30_days`…), and a "so far" period is compared with the same number of days of the previous one, so half a month is never compared with a whole month. The model can't get a date wrong.
- **A widget library** (`widgets/shared/components.tsx`): Card, KpiRow and KpiCard, BarChart (bars for rankings, columns for timelines), DataTable, StatusPill and Field, with one way of formatting money, numbers and percentages. The **orders table, sales chart, order form and report card** are rebuilt on it, and the new **dashboard** widget is made of it. All five follow each app's theme (light and dark).
- **The monthly-sales-review skill** now composes one review dashboard (KPIs with target progress, a weekly chart, top customers, slowing products) instead of three separate calls.
- **Tool descriptions as routing**: `show_sales_dashboard` describes when to use it ("overviews and how-are-we-doing questions") and when not to (one list, one chart or one fact); `get_sales_summary` points overview questions to the dashboard.

### Ten intents and what they produce

| Intent | Tool | Panels |
| --- | --- | --- |
| How did we do last quarter? | `show_sales_dashboard` (last_quarter) | KPIs with % change, monthly chart, top customers or products |
| Are we on track for our target this month? | `show_sales_dashboard` (this_month) | target progress, revenue, orders |
| How is Karachi Foods doing this year? | `show_sales_dashboard` (customer filter) | that customer's KPIs, chart, recent orders |
| Which products are slowing down? | `show_sales_dashboard` | slowing products table, chart by product |
| What's going on right now? | `show_sales_dashboard` | activity: draft, imports, reports, events |
| Do a monthly sales review | the skill → `show_sales_dashboard` | KPIs + target, weekly chart, top customers, slowing products |
| How did Basmati Rice sell, week by week? | `show_sales_dashboard` (product filter) | chart by week |
| Show me our 10 most recent orders | `list_orders` | the orders table (a fixed widget is enough) |
| I want to enter an order | `open_order_form` | the order form |
| Build me a year-end report | `generate_sales_report` | the report card (a long job, not a dashboard) |

### Why it's safe

- The model never writes HTML, SQL or dates: it picks from enums, and anything else (a `kind: "html"` panel, a `sql` field, an `org_id`, a 7th panel) is refused by the strict schema (tested).
- Every data panel runs in **one row-level-secured transaction** for the caller's company (`forTenant`), and the activity panel reads the caller's own Durable Object and the company's own rows. No panel takes a company or user ID.
- A customer or product filter must name one of the company's own; a typo gets a fixable error listing the company's own names, never zeros (and never another company's names).
- The widget's page holds no data (tested); React escapes every value, so a customer name or note can't inject markup.

## Tests

**204 tests** pass locally (11 new in `test/dashboard.test.ts`): periods and their comparisons (including January), the panels filled in order, the dashboard agreeing exactly with `get_sales_summary`, the customer filter and its error, target progress from the playbook, the strict panel library, and **tenant isolation** (a new company sees zeros and empty panels; an order in one company appears only in that company's dashboard; the dedicated company's dashboard comes from its own database).

## Evaluation

**Automated** (`npm run evals`, Claude Sonnet 5.5 through the MCP connector, on staging, 2 December 2026): **50 of 50 passed** ($0.46), the 30 tool prompts from step 17 and the **20 dashboard prompts** in `evals/dashboard-prompts.json`. For each dashboard prompt the check is the tool (and so the widget), the period and the panels it must include, for example *How did we do last quarter?* → `show_sales_dashboard`, `last_quarter`, with KPI cards including revenue; *Are we on track…?* → `this_month` with `target_progress`; *Show me our 10 most recent orders* → still `list_orders` and the orders table. Results: `evals/results-2026-12-02.md`. The cross-tenant check on staging passed 6 of 6.

**Manual, on production** (Claude as BigMart, dedicated; ChatGPT as my company, shared): the dashboard block of [TEST-PLAN.md](TEST-PLAN.md) worked in **both apps**. Screenshots: `claude.png` and `chatgpt.png` (*How did we do last quarter?*), `claude_1.png` and `chatgpt_1.png` (*Are we on track to hit our sales target this month?*).

What I noticed:
- **The same question gave different screens, with the same numbers.** For last quarter, Claude chose five KPIs, the monthly chart, top customers and slowing products; ChatGPT chose four KPIs, the chart and top products. Both showed revenue 2,246,090, up 32% on Q2, because the server computes every number. The layout is generated; the facts are not.
- **The target check showed the safety rules working.** In Claude, I confirmed the new 600,000 target and the dashboard showed "0% of a 39,452 target for 2 days". In ChatGPT the confirmation was cancelled, so nothing was saved and the dashboard said "No monthly target set" instead of inventing one.
- Claude also called `get_sales_summary` on its own to add October and November for context: the model can combine a dashboard with another tool.
- The charts follow each app's theme: blue in ChatGPT, grey in Claude (its accent colour).

## Where generative UI helps, and where a fixed UI is better

**It helps when the question is open.** "How did we do?", "are we on track?", "what's slowing down?" each need a different combination of numbers, and a fixed dashboard either shows too much or not the thing asked. Here the manager asks and gets only what matters, in one step, with comparisons they didn't have to set up. It also combines sources a fixed screen would keep apart: sales, the target from the playbook, the draft order, imports and report runs.

**A fixed UI is better when:**
- **The task is a form or a list.** Entering an order or paging through orders has one right screen; the model choosing it adds nothing, so those stay fixed widgets (`open_order_form`, `list_orders`).
- **People need the same view every time**, to compare week to week or to train staff: a generated layout that changes between asks (as it did between Claude and ChatGPT) is confusing. The skill helps by fixing the panels for the monthly review.
- **The numbers must be exact and auditable.** The model must never compute them; here it only chooses what to show, and the server computes everything.
- **Cost and speed matter.** A model call to choose the screen costs time and tokens that a fixed screen doesn't.

So the design here mixes both: generated dashboards for open questions, fixed widgets for tasks, and a skill to pin a layout down when consistency matters.

## Reflection

_(three lines in my own words: Learned, Hard, Next on my own)_

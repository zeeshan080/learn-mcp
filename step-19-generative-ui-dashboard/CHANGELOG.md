# Changelog

Every production release of Stockroom Sales. Newest first. Versions follow semver (see RELEASE.md).

## Unreleased

## 1.19.0 (2026-12-02)

Step 19: an intent-driven sales dashboard (generative UI).

- New tool `show_sales_dashboard`: the model composes a dashboard from up to 6 panels (KPI cards, a chart, a table, live activity), each from a fixed list of options, and the server fills them with the company's live data for a period it computes from today. Opens the new **dashboard** widget.
- Progress against the company's monthly target (playbook), the user's draft order (Durable Object), imports (Queues), report runs (Workflow) and recent events, all on one screen when asked.
- A shared widget library (`widgets/shared/components.tsx`: Card, KpiRow, BarChart, DataTable, StatusPill, Field). The orders table, sales chart, order form and report card are rebuilt on it, so all five widgets look and format numbers the same way.
- The monthly-sales-review skill now shows one review dashboard instead of three separate calls.
- `get_sales_summary`'s description points overview questions to the dashboard.
- 20 dashboard eval prompts (`evals/dashboard-prompts.json`), checked for tool, widget, period and panels; CI runs both sets (50 prompts).

## 1.18.0 (2026-12-02)

First production release (step 18).

- Separate **staging** and **production** environments, each with its own sign-in database, Neon databases, cache, queues, report Workflow and secrets.
- `/health` names the environment and the Worker version that answered.
- The eval-only sign-in is switched off in production (always 404), and has a second eval company on staging for the cross-tenant check.
- Releases go out gradually (10% canary, then 100%), with an automatic rollback if the new version fails its checks.
- The first CI release to production rolled itself back: its first check ran before the 10% split had reached Cloudflare's network. The release script now waits up to 2 minutes for the new version to be reachable before judging it.
- Everything from steps 1 to 17: 31 tools, 4 widgets, 2 skills, Tasks and Events.

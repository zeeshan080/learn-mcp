# Step 14: Long-running work with Tasks — my notes

**Live MCP URL:** https://learn-mcp-step-14.zeeshan080.workers.dev/mcp

**Done when:** _(write in your own words, e.g. "Claude can run the year-end report as a standard MCP task: it gets a ticket at once, watches progress, answers a question if the report is large, and can cancel it, while apps without Tasks still use my own status tools, and nobody can touch another person's task.")_

## Client support (checked 1 December 2026)

Tasks (`io.modelcontextprotocol/tasks`) is a Beta extension heading into the core spec.

| Client | Status |
| --- | --- |
| Claude (claude.ai, Claude Desktop) | Generally available since 24 November 2026 for Pro, Max and Ultra plans (Anthropic's announcement in the bootcamp's note) |
| ChatGPT | No Tasks support shown in the [client matrix](https://modelcontextprotocol.io/extensions/client-matrix) |
| MCP Inspector | Can send `tasks/get`, `tasks/update` and `tasks/cancel` by hand |

Apps without Tasks support keep working: they get a normal result with a run ID, and use `get_report_status` and `approve_report` from step 13 (plus the TaskStatus widget).

## What I built

Our MCP toolkit (`@modelcontextprotocol/server` 2.4.0) has no Tasks support yet, so I implemented the extension's few JSON-RPC methods myself in `src/tasks.ts`, from the 2026-07-28 specification. They run in `serveMcp()` **after** the token is verified and the tenant resolved, and **before** the request reaches the MCP handler. `server/discover` advertises the extension (next to Skills).

| Message | What happens |
| --- | --- |
| `tools/call generate_sales_report` from an app that **declares** Tasks (in that request's `_meta`) | Records the run, starts the step 13 Workflow, and answers with a **task handle**: `{ resultType: "task", taskId, status: "working", pollIntervalMs: 2000, ttlMs }`. The task ID **is** the Workflow run ID |
| The same call from an app that **doesn't** | A normal result with the run ID (the spec forbids sending a task handle to an app that didn't ask) |
| `tasks/get` | The task, mapped from the report's status: building → **working** (with a progress message such as "reading orders (page 2)"); asking a question → **input_required**; report saved → **completed**, with the report as the result; refused or expired → **completed** with `isError` (the spec keeps **failed** for protocol errors only); cancelled → **cancelled** |
| `tasks/update` | The answer to the task's question (below). Answers to anything not currently asked are ignored |
| `tasks/cancel` | **Terminates the Workflow run** and marks the task cancelled |

## The question in the middle (input_required)

A report over **more than one year** (`to_year`) can be large, so the Workflow first counts the orders, switches the task to **input_required**, and waits (`step.waitForEvent`, up to a day). `tasks/get` then carries an elicitation form under `inputRequests` ("This report covers 342 orders over 2 years (2025–2026). Do you want to continue?", with a yes/no `confirm` field). The app answers with `tasks/update`, which sends the answer to the run. When it arrives, the run checks that:
- the answer came from **the same person** who started it (in the same company);
- that person is **still a member** of the company (if they were removed while it waited, the task is **cancelled** with a clear reason);
- the answer is yes (no → **cancelled**, "you chose not to continue").

## Security

- **Auth on every task call:** a task is found only through the `reports` table under row-level security, and only if the caller started it. Anything else, including another company's real task ID, gets **"Task not found" (-32602)**, so nothing is revealed (tested from a shared and a dedicated company, and from a colleague in the same company).
- **Unguessable IDs:** task IDs are `report-` plus a random UUID (122 random bits).
- **Capability check:** an app that didn't declare Tasks gets **-32021** for the task methods.
- **Rate limit:** starting a task counts as a write (the 20-a-minute limit from step 11).
- There's no `tasks/list` in this version of the spec, so one caller can't even list another's tasks.

## The TaskStatus widget

`generate_sales_report` and `get_report_status` show a **TaskStatus** widget: while the report builds, it shows the current step and checks again every 2 seconds (calling `get_report_status` through the app, with the user's own sign-in); when ready, it shows the totals, a bar per month and the top products and customers.

## Tests (`test/tasks.test.ts`)

- A task handle comes back at once, `tasks/get` finds it straight away, and it **completes with the report** (163 orders, 6,879,700).
- `server/discover` lists Tasks and Skills; an app without Tasks gets a normal result and -32021.
- **`tasks/cancel` terminates the Workflow run** (checked with Cloudflare's Workflow test tools) and the task ends cancelled.
- The two-year question: yes → completes over 2025–2026 (179 orders); no → cancelled; the **starter removed while it waited** → cancelled with the reason; a removed starter can't even answer (403).
- **Another company's task ID is refused** by `tasks/get`, `tasks/update` and `tasks/cancel`, and the run is untouched; a colleague can't touch it either; a made-up ID is not found.

## Found in live testing (and fixed)

1. **"At least 2000 and at most 1970".** Claude reported that `generate_sales_report` rejected every year. The year limit ("this year") was computed while the module loaded, and Workers freeze the clock at 1 January 1970 outside a request, so the limit became 1970. The tests didn't catch it, because the test runtime doesn't freeze the clock. Now the limits are built per request, and a test checks that `tools/list` publishes this year.
2. **Claude didn't ask for a task.** A log line I added shows each call of the task tool and whether the app declared Tasks: `task tool called by claude-code; declares Tasks: false`. So claude.ai did **not** declare the extension on that request, and the server correctly answered with a normal result (the spec forbids a task handle otherwise). But in that fallback, the two-year report's question had **no way to be answered**, and Claude kept polling `get_report_status` (27 times) while the report waited. Fix: `get_report_status` now includes the **question**, a new **`answer_report_question(run_id, continue)`** tool answers it for apps without Tasks (same rules: only the starter, in the same company, while it's asking; the run still re-checks membership), and the TaskStatus widget shows the question with **Continue / Cancel report** buttons. Tested.

So the real task path (`tasks/get`, `tasks/update`, `tasks/cancel`) is proven by the tests, which send the spec's exact messages, and the live apps use the fallback until they declare the extension.

## Behaviour in each client

Tested live on 1 December 2026. Both apps were signed in as **BigMart** (dedicated tier) for this step: ChatGPT had been connected with the BigMart account. Every run below is in BigMart's own database.

| | Claude (claude.ai) | ChatGPT |
| --- | --- | --- |
| Declares Tasks? | **No**: the log line showed `declares Tasks: false` for `claude-code`, so it got the normal result, not a task handle | No (no Tasks support yet) |
| One-year report | "Generate a sales report for 2026." → Claude picked step 13's `start_sales_report`, then `get_report_status`; the TaskStatus widget showed **163 orders, 6,879,700** | The same, with the widget |
| Two-year report, before the fix | Stuck: the question couldn't be answered, Claude polled 27 times | Calculated the totals itself with `get_sales_summary` and said the run was "still paused" |
| Two-year report, after the fix | Claude **asked me** the report's question ("…179 orders over 2 years. Continue?"); I answered "Yes, continue", and it finished: **179 orders, 7,381,920**, waiting for approval (`claude_1.png`, `claude.png`) | After reconnecting (to load the new tool list), it answered "continue" by itself, since my prompt already asked it to build the report, and finished with the same figures (`chatgpt.png`, `chatgpt_1.png`) |

Both apps needed a **new chat** (Claude) or a **reconnect** (ChatGPT) to see a tool added after the chat began: they keep the tool list they loaded at the start.

**Checked in the live database afterwards:** the two-year runs answered through the fallback show `awaiting_approval` with 179 orders. One earlier run, from before the fix, is still waiting for its answer and cancels itself after a day (the 1-day timeout).

## How to run

```bash
cd step-14-tasks
npm install
npm test
npm run dev
```

## What this step taught me

- A task is just a ticket for work that already runs durably; mapping it onto the step 13 Workflow was mostly a translation of statuses.
- Every task call is a new request, so authorization must be checked every time, not only when the task starts.
- _(add your own)_

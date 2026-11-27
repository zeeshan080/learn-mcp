# Step 03: Resources and prompts — my notes

**Live MCP URL:** https://learn-mcp-step-03.zeeshan080.workers.dev/mcp

## What I built

The step 2 notes server now offers the same notes in all three MCP ways:

- **Tools** (from step 2): `list_notes`, `get_note`, `create_note`, `delete_note`.
- **Resources:** every note is published at `note://{id}`. `resources/list` offers the newest 100 notes, named like "Karachi Foods – call – 2026-11-27". `resources/read` returns the note as plain text (account, kind, date, ID, then the note).
- **A prompt:** `summarize_notes`, with an optional `account` argument. It builds a request asking the model for a summary of the last 7 days of notes, grouped by account, ending with the follow-ups people promised.

When a tool creates or deletes a note, the server sends `notifications/resources/list_changed` through the handler's `notify` controls.

## The three primitives, and who controls each

| Primitive | Who decides when it is used | In this server |
| --- | --- | --- |
| Tool | **The model** decides to call it | The four notes tools |
| Resource | **The app or the person** chooses to attach it, like attaching a file | `note://{id}` |
| Prompt | **The person** picks it from a menu | `summarize_notes` |

## How it is put together

| File | What it does |
| --- | --- |
| `src/index.ts` | One handler, a fresh server per request. Passes `onNotesChanged` so tools can publish the change notification |
| `src/server.ts` | The four notes tools (unchanged), then registers the resources and the prompt |
| `src/resources.ts` | The `note://{id}` resource template: list and read |
| `src/prompts.ts` | The `summarize_notes` prompt |
| `src/notes.ts` | Notes in KV (unchanged from step 2) |
| `test/helpers.ts` | Sends MCP requests to the Worker in tests |
| `test/notes.test.ts`, `test/resources-and-prompts.test.ts` | 10 tests: the tools, listing and reading resources, a clear "not found" error, the template, and the prompt with and without an account |

## Why the change notification only reaches some apps

`handler.notify.resourcesChanged()` publishes to listeners kept in **this copy of the Worker's memory**. An app only hears it if it has a `subscriptions/listen` stream open to the **same copy** at that moment. Cloudflare runs many copies and starts and stops them freely, so most of the time the app that should hear it is connected to a different copy, or to none.

That is fine for this step. The notification is only a hint to refresh, and apps read `resources/list` again whenever they show the attach menu, so nothing goes wrong if it is missed. To reach every app reliably, the event needs a shared channel outside one copy's memory, which the Events step (15) covers.

## Why MCP prompts are rarely used today, and how skills (step 10) differ

**Prompts** are templates that a person has to find and pick by hand. Clients show them differently, or not at all, so a server can't count on them being seen. Even where they appear, a prompt does nothing until someone remembers it exists and picks it. So most servers have stopped offering them.

**Skills served over MCP** (step 10) are better for reusable know-how:

| | Prompt | Skill over MCP |
| --- | --- | --- |
| Who picks it | The person, from a menu | The model, when the task matches the skill's description (or the person asks for it) |
| When it loads | Only when picked | Its short description is always known. The full instructions load only when needed |
| What it holds | One message template | Instructions, plus examples and reference files |
| Across clients | Shown in some clients, ignored by others | A standard extension (public beta in Claude). The model applies it without the person having to know it exists |

So the "how to summarize a week of notes" know-how belongs in a skill in step 10. The prompt stays here because it is the simplest way to learn the third primitive.

## Tool, resource or prompt? A review of every feature

| Feature | Kind | Why |
| --- | --- | --- |
| `list_notes` | Tool | The model decides when to search, and with which filters (account, kind, limit) |
| `get_note` | Tool | The model decides to fetch one note mid-conversation. It overlaps with the resource on purpose: different people control each |
| `create_note` | Tool | It changes data, and only tools may have side effects |
| `delete_note` | Tool | It changes data, and is marked destructive |
| `note://{id}` | Resource | A fixed address the app or the person can attach to a chat, without asking the model to decide |
| `summarize_notes` | Prompt | A one-click request the person starts. It only builds a message and does nothing itself |

**What I would change:**

- Stockroom's reps want to attach **an account's** notes, not one note at a time. An `account://{name}/notes` resource that returns all of one account's notes would fit that better. I kept to the step's `note://{id}` design for now.
- The "summarize the week" know-how should move to a skill in step 10.
- Nothing should move from tools to resources. `list_notes` takes filters the model chooses, and that is a tool's job.

## What each client showed

| Client | Resources | Prompt | Screenshot |
| --- | --- | --- | --- |
| claude.ai | ✅ My notes appeared in the "+" menu under the connector. I attached "Karachi Foods – call – 2026-11-27" and asked what it said I need to do | ✅ `summarize_notes` appeared in the same menu and produced a summary with follow-ups | `claude.png` |
| ChatGPT | ❌ Not shown. The "+" menu listed neither notes nor the prompt | ❌ Not shown | `chatgpt.png`: asking "Summarize this week's notes for Karachi Foods" still worked, because ChatGPT used the **tools** instead |
| MCP Inspector | ✅ Lists the notes and reads one | ✅ Gets `summarize_notes` for an account | `inspector.png`, `inspector-2.png` |

This is why the notes tools stay: they are the one way that works in every client. Resources and prompts are extras for clients that show them.

The Inspector connected with the older protocol version (`2025-11-25`), and the server still answered. `createMcpHandler` has a stateless fallback for 2025-era clients (`legacy: "stateless"`, the default), so older clients keep working while newer ones use the 2026-07-28 rules.

## How to run, test and deploy

```bash
cd step-03-resources-and-prompts
npm install
npm run dev        # local server at http://localhost:8787/mcp
npm test           # 10 tests in the Workers runtime
npm run typecheck  # wrangler types && tsc
npm run deploy     # publishes learn-mcp-step-03 to Cloudflare
```

It uses the same `NOTES` KV namespace as step 2, so both steps see the same notes.

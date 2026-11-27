# Step 02: Designing good tools — my notes

**Live MCP URL:** https://learn-mcp-step-02.zeeshan080.workers.dev/mcp

## What I built

The step 1 server became a notes toolset for Stockroom's sales reps, so they can keep notes like "Called Ali at Karachi Foods, wants a price list by Friday". Notes are stored in Cloudflare Workers KV.

| Tool | What it does | Annotations |
| --- | --- | --- |
| `list_notes` | Lists notes newest first, as previews with IDs. Filters by account (not case-sensitive) and kind; 20 at a time, at most 50 | read-only |
| `get_note` | Reads one note in full by its ID | read-only |
| `create_note` | Saves a note (`account`, `kind`, `text`) and returns its new ID | write, not idempotent |
| `delete_note` | Deletes one note by its ID | **destructive**, idempotent |

A note's `kind` is a fixed choice: `call`, `meeting`, `email`, `visit` or `other`. The account is 1–100 characters and the text 1–2,000.

## How it is put together

| File | What it does |
| --- | --- |
| `src/index.ts` | Unchanged from step 1: one handler, a fresh MCP server for every request |
| `src/server.ts` | The four tools: names, descriptions, input and output schemas, annotations, and replies |
| `src/notes.ts` | Saving, reading, listing and deleting notes in KV |
| `src/bad-design.ts` | A deliberately bad `notes` tool, **not registered**, to compare with `create_note` |
| `design-comparison.md` | Why the good design gets called correctly more often |
| `test/notes.test.ts` | Tests in the Workers runtime: the full note lifecycle, newest-first order, filters, bad input, and 20 notes saved at once |

## Choices I made

- **KV, not memory.** Cloudflare runs many copies of the Worker and stops them whenever it wants, so a note kept in memory would be missing from other copies or lost. KV is shared by all copies.
- **Each note is one KV entry** (`note:<id>`), with a small summary in the entry's metadata. `list_notes` can then filter by account and kind without reading every note.
- **IDs that sort newest first.** KV lists keys alphabetically, so the first 9 characters of an ID count down over time, plus 4 random characters so two notes saved in the same millisecond never clash.
- **Errors are returned, not thrown.** A missing note, a wrong ID or bad input comes back as a message the model can act on, for example "No note has the ID 'x'. Use list_notes to see the IDs of saved notes." A storage failure says to try again in a moment.
- **Each tool says when to use another one** (for example, `get_note` says to find the ID with `list_notes` first), so the model picks the right tool.
- **Lists are capped and say so.** `list_notes` searches the newest 1,000 notes and says when it shows only some of the matches. Real pagination comes with Postgres in step 6.

## What I saw when testing in Claude and ChatGPT

All five test prompts used the right tool in both clients: `create_note` twice, `list_notes` with the account filter, `get_note`, then `list_notes` and `delete_note`.

Two things surprised me, and both are fixed later in the bootcamp:

1. **Everyone shares the same notes.** I saved the "Ali" note in ChatGPT, and Claude listed it too. There is no sign-in yet, so anyone with the URL can read and delete every note. Step 4 adds sign-in and gives each user their own notes.
2. **Neither client asked me before deleting.** `delete_note` is marked `destructiveHint: true`, but that is only a hint, and both clients deleted straight away. Claude even guessed which note I meant when I typed a slightly wrong name. So the server can't rely on the client to ask. Step 16 adds a real confirmation on the server side (elicitation).

KV is "eventually consistent": a new note can take up to a minute to appear in `list_notes` in other regions, although `get_note` finds it straight away. That is fine for notes. Business data moves to Postgres in step 5.

## How to run, test and deploy

```bash
cd step-02-tool-design
npm install
npm run dev        # local server at http://localhost:8787/mcp (uses a local copy of KV)
npm test           # tests in the Workers runtime
npm run typecheck  # wrangler types && tsc
npm run deploy     # publishes learn-mcp-step-02 to Cloudflare
```

The KV namespace was created once with `npx wrangler kv namespace create NOTES`; its ID is in `wrangler.jsonc`. It's an identifier, not a secret.

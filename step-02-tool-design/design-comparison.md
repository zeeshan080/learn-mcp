# A bad tool and a good one

The same job, saving a note about a customer, designed two ways. The bad one is in `src/bad-design.ts` and is never registered on the server. The good one is `create_note` in `src/server.ts`.

The model never sees my code. It only sees each tool's **name**, **description**, **input schema** and **annotations**. Those are the whole "prompt" it uses to decide which tool to call and what to send. So the design of those four things decides whether a call goes right.

## Side by side

| | Bad: `notes` | Good: `create_note` |
| --- | --- | --- |
| **Name** | `notes`. Could mean list, read, save or delete | `create_note`. A verb and a noun: it saves one note |
| **Description** | None | Says what it saves (a call, meeting, email or visit with a customer account), that it returns the new ID, and that calling it twice saves two notes |
| **Inputs** | One free-text `data` field, no limits | `account` (1–100 characters), `kind` (one of `call`, `meeting`, `email`, `visit`, `other`), `text` (1–2,000 characters), each with a description and an example |
| **Read vs write** | One tool both saves and deletes, depending on whether the text starts with "delete " | Saving and deleting are separate tools; `delete_note` is marked destructive |
| **Annotations** | None, so the host must assume the worst | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false` |
| **Reply** | `ok` | `Saved note 2wq8m0zk1a7bc for Karachi Foods.` plus the whole note as structured data |
| **Bad input** | Anything is accepted, even an empty string | Clear message the model can fix, e.g. "A note can be at most 2,000 characters." |

## Why the good version gets called correctly more often

1. **The model can pick it.** Asked to "note that I called Ali at Karachi Foods", the model looks for a tool whose name and description match. `create_note` with "Save a new note about a contact with a customer account" is an obvious match. With `notes` and no description, the model is guessing, and it may call it when the user only wanted to *read* notes.
2. **The model knows what to send.** The schema tells it to split the request into `account: "Karachi Foods"`, `kind: "call"` and `text: "Called Ali…"`. With one `data` string, every call is shaped differently, and nothing can be filtered by account later.
3. **Mistakes are caught early and explained.** A wrong `kind` or an empty note is rejected with a message, and the model corrects itself and tries again. The bad tool saves junk without complaint.
4. **Nothing gets deleted by accident.** In the bad version, a note that happens to start with "delete " deletes something instead of being saved. Because the bad tool has no annotations, the host can't warn the user either. In the good design, deleting is its own tool, marked destructive, so Claude and ChatGPT ask before running it.
5. **The model can follow up.** The good reply includes the new note's ID, so "actually, delete that note" works. After `ok`, the model has nothing to refer to.
6. **Results can be checked.** `structuredContent` that matches an `outputSchema` lets the client and later widgets (step 9) use the result safely without parsing text.

## How I would check this in a real client

Register the bad tool alone and ask Claude "Save a note: called Ali at Karachi Foods, he wants a price list by Friday", then "What notes do I have for Karachi Foods?". The bad tool can save the first one only as one unstructured line, and it can't answer the second at all. The good toolset handles both: `create_note`, then `list_notes` with `account: "Karachi Foods"`.

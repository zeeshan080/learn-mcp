# Step 12: Background work with Queues — my notes

**Live MCP URL:** https://learn-mcp-step-12.zeeshan080.workers.dev/mcp

**Done when:** _(write in your own words, e.g. "An admin can import years of old orders from a CSV in Claude or ChatGPT; the chat answers at once, the import runs in the background, bad rows are reported with reasons, nothing is imported twice, and the import stops if the admin loses their rights.")_

## What I built

| Piece | What it does |
| --- | --- |
| `bulk_import_orders` (admins only) | Checks the CSV header and size (at most 500 rows, 100 KB), records the import in Neon, splits the rows into batches of about 50 (keeping each order's lines together) and sends them to the `order-imports` queue, each wrapped in the **tenant envelope**. Answers at once with an import ID |
| The queue **consumer** (`queue()` in `src/index.ts`, logic in `src/imports.ts`) | Takes up to 5 batches at a time in the background, **re-checks the person's rights**, checks every row and writes the good orders through `forTenant()` |
| `get_import_status` | Rows done, rows failed (the first 10 reasons, plus a count), rows waiting, and whether it's finished. Only your own imports |
| `order-imports-dlq` | The **dead-letter queue**: a batch that failed every retry lands here, and its handler marks those rows as failed so the import still finishes |
| Neon tables (migration 0011) | `imports`, `import_batches`, `import_rows`, plus `orders.import_id` and `orders.source_ref`, all under forced row-level security |

The CSV format: `order_number,order_date,customer,product,quantity,unit_price`. One row is one order line, and rows with the same `order_number` become one order, with the date and prices from the file (what the customer actually paid then). `samples/sample-import.csv` is a test file: 5 good orders (6 rows) and 6 bad rows (an unknown product, an unknown customer, month 13, a quantity of 0, and an order with one bad line, so both its lines fail).

## Queues in plain words

- **Producer and consumer:** the tool drops work on the queue and answers straight away. The same Worker's `queue()` handler picks the work up in the background, so the chat never waits for a long import.
- **Batching:** the consumer gets up to 5 messages at a time (each a batch of about 50 rows), or whatever arrived within 2 seconds.
- **At least once:** Cloudflare guarantees every message is delivered, but possibly **more than once** (after a crash or a timeout). So the consumer must be **idempotent**.
- **Retries:** if processing throws, the message is retried after 10, 20, then 40 seconds.
- **Dead-letter queue:** after 3 retries the message goes to `order-imports-dlq` instead of retrying forever.

## How the consumer stays safe

1. **Authority now, not then.** Before each batch it re-reads, from the database, whether the person who started the import is **still a member and still an admin**. If not, it stops: the import is marked **refused** with the reason, and nothing more is written. Tested by removing, and separately demoting, the admin **between two batches**: batch 1 is imported, batch 2 is refused.
2. **The envelope's company must own the import.** The batch is processed inside `forTenant()` for the envelope's company, so row-level security hides any other company's import, and a message that names another company finds nothing and writes nothing (tested with a forged envelope).
3. **No duplicates.** An imported order is unique on `(company, import_id, order_number)`, and each row's outcome on `(company, import_id, row_no)`. A batch delivered twice finds its orders already there and reuses them (tested, including a redelivery while the import is still running).
4. **All or nothing per batch.** A batch is one transaction: on a database error nothing is half-written, and the retry starts clean.
5. **No half orders.** If one line of an order is bad, the whole order fails, and its other lines say "another line of order X has a problem (row N)".
6. **What retries and what doesn't.** Bad data (an unknown product, a future date, a quantity of 0) is **not** temporary: it's recorded as a failed row and never retried. Only an unexpected error (the database not answering) throws, so the queue retries it. A message with the wrong shape is dropped, because retrying can't fix it.
7. **BigMart's imports** go to its own database through the tenant router (tested).

## Looking ahead: file uploads

Today the CSV travels as text inside the tool call, so it passes through the model's context, which is why the limit is 500 rows. With MCP's **File Uploads extension** (an experimental draft), `bulk_import_orders` would instead return an **upload target**: a pre-signed URL for **Cloudflare R2** under a company-scoped key such as `org:<orgId>:imports:<importId>.csv`. The app would send the file there directly, never through the model. The tool would then queue the import by reference (the R2 key, not the rows), and the consumer would read the file from R2 in chunks. That would allow imports of years of orders, with the same envelope, re-checks and idempotency as now.

## Behaviour in each client

Tested live on 1 December 2026 by pasting the rows of `samples/sample-import.csv` into the chat.

| | Claude (claude.ai, as BigMart, dedicated tier) | ChatGPT (as my company, shared tier) |
| --- | --- | --- |
| Start | ✅ Called `bulk_import_orders`, got the import ID straight away | ⚠️ First try: ChatGPT said the connector "did not expose an import action" and imported nothing. After naming the tool ("Use the bulk_import_orders tool…") it called it ✅ |
| Status | ✅ Called `get_import_status`, waited, called it again: **6 of 12 rows imported as 5 orders, 6 rejected** (`claude.png`) | ✅ The same: **5 orders created, 5 orders rejected** with what to correct (`chatgpt.png`) |
| Reasons shown | Gold Bar unknown, Mystery Mart unknown, month 13, quantity 0, and LEGACY-109 held back entirely because of Unicorn Tea | The same five, with "include the Cooking Oil 5L line again when retrying" for LEGACY-109 |

**Checked in the live databases afterwards:** each company has exactly **one** import (status `done`, 6 rows done, 6 failed), **5** imported orders with 5 distinct source numbers (no duplicates), and its one batch marked `done`. BigMart's import is on its own database. `cloudflare_queue.png` shows both queues active in the dashboard (account ID cropped).

**Lesson:** ChatGPT doesn't always pick a tool from a large connector by itself; naming the tool helps. Claude found it unprompted.

## How to run

```bash
cd step-12-queues
npm install
npm test
npm run dev
```

The queues are `learn-mcp-12-order-imports` and `learn-mcp-12-order-imports-dlq`. Their names carry the step number because each step is its own Worker.

## What this step taught me

- "At least once" changes how you write: every write must be safe to repeat.
- Background work must re-check who is allowed **when it runs**, not trust what was true when it started.
- _(add your own)_

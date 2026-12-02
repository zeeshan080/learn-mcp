/**
 * Bulk order imports through Cloudflare Queues (step 12).
 *
 *   bulk_import_orders (the PRODUCER)  checks the CSV, records the import in Neon, splits the
 *                                      rows into batches and sends them to the order-imports
 *                                      queue, then answers at once with an import ID.
 *   the queue handler (the CONSUMER)   gets the batches in the background, re-checks that the
 *                                      person who started the import may still import, and
 *                                      writes the orders through forTenant().
 *   get_import_status                  reports rows done and rows failed, with reasons.
 *
 * Delivery is AT LEAST ONCE: a batch can arrive twice (after a crash, a timeout or a retry).
 * So every write here is idempotent: an order is keyed by (company, import, order number) and
 * a row's outcome by (company, import, row number), and a second delivery changes nothing.
 */
import { planIncludes } from "./billing";
import { env } from "cloudflare:workers";
import type { Db } from "./db";
import { serviceContext } from "./background";
import { span } from "./observability";
import { resolveTenant, type TenantContext, type TenantEnvelope } from "./tenant";
import { forTenant } from "./tenant-db";

export const IMPORT_COLUMNS = ["order_number", "order_date", "customer", "product", "quantity", "unit_price"] as const;
// The CSV travels as text inside the tool call, so through the model's context: keep it small.
export const MAX_IMPORT_ROWS = 500;
export const MAX_IMPORT_BYTES = 100_000;
export const BATCH_ROWS = 50;
const MAX_LINES_PER_ORDER = 20;
const SAMPLE_FAILURES = 10;

/** One CSV row, as text. `row_no` is its line in the file (the header is line 1). */
export type ImportRow = { row_no: number } & Record<(typeof IMPORT_COLUMNS)[number], string>;

/** What one queue message carries: the tenant envelope plus one batch of rows. */
export interface ImportMessage {
  envelope: TenantEnvelope;
  importId: string;
  batchNo: number;
  rows: ImportRow[];
}

/** A problem with the CSV as a whole, shown to the model so it can fix and retry. */
export class ImportInputError extends Error {}

// ---- Reading the CSV (in the tool, before anything is queued) ----

/**
 * Splits CSV text into records of fields, each with the line it starts on (1-based), so error
 * messages point at the right line even when the file has blank lines. Handles quoted fields
 * ("Peshawar Cash, Carry") and "" inside quotes. Blank lines are skipped.
 */
function csvRecords(text: string): { fields: string[]; line: number }[] {
  const records: { fields: string[]; line: number }[] = [];
  let field = "";
  let record: string[] = [];
  let quoted = false;
  let line = 1;
  let recordLine = 1;
  const finish = () => {
    record.push(field);
    if (record.some((f) => f.trim() !== "")) records.push({ fields: record, line: recordLine });
    record = [];
    field = "";
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') (field += '"'), i++;
      else if (ch === '"') quoted = false;
      else {
        if (ch === "\n") line++;
        field += ch;
      }
    } else if (ch === '"') quoted = true;
    else if (ch === ",") record.push(field), (field = "");
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      finish();
      line++;
      recordLine = line;
    } else field += ch;
  }
  if (field !== "" || record.length) finish();
  return records;
}

/** Checks the header and the size limits. Row contents are checked later, by the consumer. */
export function parseImportCsv(text: string): ImportRow[] {
  if (new TextEncoder().encode(text).byteLength > MAX_IMPORT_BYTES) {
    throw new ImportInputError(`The CSV is larger than ${MAX_IMPORT_BYTES / 1000} KB. Split it into smaller imports.`);
  }
  const [header, ...records] = csvRecords(text);
  const columns = (header?.fields ?? []).map((c) => c.trim().toLowerCase());
  if (columns.join(",") !== IMPORT_COLUMNS.join(",")) {
    throw new ImportInputError(`The first line must be exactly: ${IMPORT_COLUMNS.join(",")}`);
  }
  if (!records.length) throw new ImportInputError("The CSV has a header but no rows.");
  if (records.length > MAX_IMPORT_ROWS) throw new ImportInputError(`The CSV has ${records.length} rows; the limit is ${MAX_IMPORT_ROWS}. Split it into smaller imports.`);
  return records.map(({ fields, line }) => {
    const row = { row_no: line } as ImportRow; // the line in the user's file (header = line 1)
    IMPORT_COLUMNS.forEach((column, c) => (row[column] = (fields[c] ?? "").trim()));
    return row;
  });
}

/** Batches of about BATCH_ROWS rows, keeping all lines of one order in the same batch. */
export function intoBatches(rows: ImportRow[]): ImportRow[][] {
  const orders = new Map<string, ImportRow[]>();
  for (const row of rows) {
    const key = row.order_number || `(row ${row.row_no})`; // a row without a number stands alone
    orders.set(key, [...(orders.get(key) ?? []), row]);
  }
  const batches: ImportRow[][] = [];
  let current: ImportRow[] = [];
  for (const lines of orders.values()) {
    if (current.length && current.length + lines.length > BATCH_ROWS) batches.push(current), (current = []);
    current.push(...lines);
  }
  if (current.length) batches.push(current);
  return batches;
}

/**
 * The producer's work: record the import and its batches in Neon (for the caller's company),
 * then queue the batches. `send` is env.ORDER_IMPORTS.sendBatch in the tool; tests pass
 * their own, to deliver the batches one at a time.
 */
export async function startImport(
  ctx: TenantContext,
  csv: string,
  send: (messages: { body: ImportMessage }[]) => Promise<unknown>,
): Promise<{ import_id: string; rows: number; batches: number }> {
  const rows = parseImportCsv(csv);
  const batches = intoBatches(rows);
  const importId = crypto.randomUUID();
  await forTenant(ctx, async (db) => {
    await db.query("INSERT INTO imports (org_id, import_id, started_by, total_rows, total_batches) VALUES ($1, $2, $3, $4, $5)", [
      ctx.orgId, importId, ctx.userId, rows.length, batches.length,
    ]);
    await db.query(
      "INSERT INTO import_batches (org_id, import_id, batch_no) SELECT $1, $2, n FROM generate_series(1, $3::int) AS n",
      [ctx.orgId, importId, batches.length],
    );
  });
  // Every message carries the tenant envelope: who started it, for which company, from which request.
  const envelope: TenantEnvelope = { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
  await span("queue.send", { queue: "order-imports", batches: batches.length, org: ctx.orgId, request: ctx.requestId }, () =>
    send(batches.map((batchRows, i) => ({ body: { envelope, importId, batchNo: i + 1, rows: batchRows } }))),
  );
  return { import_id: importId, rows: rows.length, batches: batches.length };
}

// ---- The consumer ----

function isImportMessage(body: unknown): body is ImportMessage {
  const m = body as ImportMessage;
  return (
    typeof m?.importId === "string" && /^[0-9a-f-]{36}$/.test(m.importId) &&
    Number.isInteger(m.batchNo) && m.batchNo > 0 && Array.isArray(m.rows) &&
    typeof m.envelope?.orgId === "string" && typeof m.envelope.userId === "string" && typeof m.envelope.requestId === "string"
  );
}

/** Marks the import finished if every batch is done or dead (and it wasn't refused). */
async function finishIfComplete(db: Db, orgId: string, importId: string): Promise<void> {
  await db.query(
    `UPDATE imports SET status = 'done', finished_at = now()
      WHERE org_id = $1 AND import_id = $2 AND status = 'running'
        AND NOT EXISTS (SELECT 1 FROM import_batches b WHERE b.org_id = $1 AND b.import_id = $2 AND b.status = 'pending')`,
    [orgId, importId],
  );
}

/** Stops the import: nothing more is written, and the reason is shown in get_import_status. */
async function refuse(envelope: TenantEnvelope, importId: string, reason: string): Promise<void> {
  await forTenant(await serviceContext(envelope), (db) =>
    db.query("UPDATE imports SET status = 'refused', status_reason = $3, finished_at = now() WHERE org_id = $1 AND import_id = $2 AND status = 'running'", [
      envelope.orgId, importId, reason,
    ]),
  );
}

export type BatchOutcome = "imported" | "refused" | "skipped";

/**
 * Processes one batch. Returns normally when the message is finished with (ack it); THROWS
 * only for a temporary problem (the database not answering), so the queue retries it.
 * Bad rows are not temporary: they're recorded as failed with a reason, never retried.
 */
export async function processImportBatch(body: unknown): Promise<BatchOutcome> {
  if (!isImportMessage(body)) {
    console.error("import: dropped a message with an unexpected shape"); // retrying can't fix it
    return "skipped";
  }
  const { envelope, importId, batchNo, rows } = body;

  // 1. Authority NOW, not when the import started: the person may have been removed or
  //    demoted since. resolveTenant re-reads their membership and role from the database.
  const ctx = await resolveTenant(env.AUTH_DB, { sub: envelope.userId, org_id: envelope.orgId }, envelope.requestId);
  if (!ctx) {
    await refuse(envelope, importId, "Stopped: the person who started this import is no longer a member of the company.");
    return "refused";
  }
  if (ctx.role !== "admin") {
    await refuse(envelope, importId, "Stopped: the person who started this import is no longer a company admin.");
    return "refused";
  }
  // Step 20: the company's plan NOW, not when the import started: if the subscription was
  // cancelled while batches were queued, the rest stop instead of running on a plan it no
  // longer has.
  if (!(await planIncludes(envelope.orgId, "imports"))) {
    await refuse(envelope, importId, "Stopped: the company's plan no longer includes imports (it changed after this import started).");
    return "refused";
  }

  // 2. Everything else in ONE transaction for the company in the envelope: either the whole
  //    batch is recorded, or (on a database error) nothing is, and the retry starts clean.
  return forTenant(ctx, async (db) => {
    // The import must belong to this company (row-level security hides any other) and to
    // this person, and still be running. Otherwise there's nothing to do.
    const found = await db.query<{ status: string; started_by: string }>("SELECT status, started_by FROM imports WHERE org_id = $1 AND import_id = $2", [ctx.orgId, importId]);
    const imp = found.rows[0];
    if (!imp || imp.started_by !== ctx.userId) {
      console.error("import: message for an import this company/user doesn't have, dropped");
      return "skipped";
    }
    if (imp.status !== "running") return "skipped";

    // Look up names once per batch, in this company only.
    const customers = new Map(
      (await db.query<{ customer_id: string; name: string }>("SELECT customer_id, name FROM customers WHERE org_id = $1", [ctx.orgId])).rows.map((r) => [r.name.toLowerCase(), r]),
    );
    const products = new Map(
      (await db.query<{ product_id: string; name: string }>("SELECT product_id, name FROM products WHERE org_id = $1", [ctx.orgId])).rows.map((r) => [r.name.toLowerCase(), r]),
    );

    const outcomes: { row_no: number; status: "done" | "failed"; order_ref: string | null; reason: string | null }[] = [];
    const orders = new Map<string, ImportRow[]>();
    for (const row of rows) orders.set(row.order_number || `(row ${row.row_no})`, [...(orders.get(row.order_number || `(row ${row.row_no})`) ?? []), row]);

    for (const [orderNumber, lines] of orders) {
      // Check every line; one bad line fails the whole order, so no half-imported orders.
      const problems = new Map<number, string>();
      const today = new Date().toISOString().slice(0, 10);
      const seen = new Set<string>();
      for (const line of lines) {
        const issue =
          !line.order_number ? "order_number is empty"
          : !/^\d{4}-\d{2}-\d{2}$/.test(line.order_date) || Number.isNaN(Date.parse(line.order_date)) ? `order_date '${line.order_date}' isn't a date like 2025-03-31`
          : line.order_date > today ? `order_date ${line.order_date} is in the future`
          : line.order_date < "2000-01-01" ? `order_date ${line.order_date} is before 2000`
          : !customers.has(line.customer.toLowerCase()) ? `unknown customer '${line.customer}'`
          : !products.has(line.product.toLowerCase()) ? `unknown product '${line.product}'`
          : !/^\d+$/.test(line.quantity) || +line.quantity < 1 || +line.quantity > 10_000 ? `quantity '${line.quantity}' must be a whole number from 1 to 10,000`
          : !/^\d+(\.\d{1,2})?$/.test(line.unit_price) || +line.unit_price > 10_000_000 ? `unit_price '${line.unit_price}' must be a price like 950 or 950.50`
          : line.customer.toLowerCase() !== lines[0]!.customer.toLowerCase() || line.order_date !== lines[0]!.order_date ? `order ${orderNumber} has lines with different customers or dates`
          : seen.has(line.product.toLowerCase()) ? `product '${line.product}' appears twice in order ${orderNumber}`
          : null;
        seen.add(line.product.toLowerCase());
        if (issue) problems.set(line.row_no, issue);
      }
      if (lines.length > MAX_LINES_PER_ORDER) problems.set(lines[0]!.row_no, `order ${orderNumber} has more than ${MAX_LINES_PER_ORDER} lines`);
      if (problems.size) {
        const first = [...problems.keys()][0];
        for (const line of lines) {
          outcomes.push({ row_no: line.row_no, status: "failed", order_ref: null, reason: problems.get(line.row_no) ?? `not imported: another line of order ${orderNumber} has a problem (row ${first})` });
        }
        continue;
      }

      // 3. Idempotent write: if this import already created this order (a redelivered batch),
      //    reuse it instead of creating a second one.
      let orderRef = (await db.query<{ order_ref: string }>("SELECT order_ref FROM orders WHERE org_id = $1 AND import_id = $2 AND source_ref = $3", [ctx.orgId, importId, orderNumber])).rows[0]?.order_ref;
      if (!orderRef) {
        await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [ctx.orgId]); // order numbers, as in createOrder
        orderRef = (await db.query<{ ref: string }>(
          `SELECT 'SO-' || (coalesce(max(substring(order_ref FROM 4)::int), 1000) + 1) AS ref FROM orders WHERE org_id = $1 AND order_ref ~ '^SO-[0-9]+$'`,
          [ctx.orgId],
        )).rows[0]!.ref;
        const order = await db.query<{ order_id: string }>(
          `INSERT INTO orders (org_id, order_ref, customer_id, order_date, import_id, source_ref) VALUES ($1, $2, $3, $4, $5, $6) RETURNING order_id`,
          [ctx.orgId, orderRef, customers.get(lines[0]!.customer.toLowerCase())!.customer_id, lines[0]!.order_date, importId, orderNumber],
        );
        for (const [i, line] of lines.entries()) {
          await db.query("INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, $3, $4, $5, $6)", [
            ctx.orgId, order.rows[0]!.order_id, i + 1, products.get(line.product.toLowerCase())!.product_id, Number(line.quantity), Number(line.unit_price),
          ]);
        }
      }
      for (const line of lines) outcomes.push({ row_no: line.row_no, status: "done", order_ref: orderRef, reason: null });
    }

    // 4. Record each row's outcome once (a redelivery changes nothing), then the batch.
    for (const o of outcomes) {
      await db.query(
        "INSERT INTO import_rows (org_id, import_id, row_no, status, order_ref, reason) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (org_id, import_id, row_no) DO NOTHING",
        [ctx.orgId, importId, o.row_no, o.status, o.order_ref, o.reason],
      );
    }
    await db.query("UPDATE import_batches SET status = 'done' WHERE org_id = $1 AND import_id = $2 AND batch_no = $3", [ctx.orgId, importId, batchNo]);
    await finishIfComplete(db, ctx.orgId, importId);
    return "imported";
  });
}

/**
 * A batch that failed every retry lands on the dead-letter queue. Record its rows as failed
 * (so the import can still finish and the person knows what to re-send), without writing orders.
 */
export async function recordDeadBatch(body: unknown): Promise<void> {
  if (!isImportMessage(body)) return;
  const { envelope, importId, batchNo, rows } = body;
  await forTenant(await serviceContext(envelope), async (db) => {
    for (const row of rows) {
      await db.query(
        "INSERT INTO import_rows (org_id, import_id, row_no, status, reason) VALUES ($1, $2, $3, 'failed', $4) ON CONFLICT (org_id, import_id, row_no) DO NOTHING",
        [envelope.orgId, importId, row.row_no, "couldn't be processed after several tries (the database didn't answer); import this row again"],
      );
    }
    await db.query("UPDATE import_batches SET status = 'dead' WHERE org_id = $1 AND import_id = $2 AND batch_no = $3 AND status = 'pending'", [envelope.orgId, importId, batchNo]);
    await finishIfComplete(db, envelope.orgId, importId);
  });
}

// ---- Status ----

export type ImportStatus = {
  import_id: string;
  status: "running" | "done" | "refused";
  status_reason: string | null;
  finished: boolean;
  started_at: string;
  total_rows: number;
  rows_done: number;
  rows_failed: number;
  rows_waiting: number;
  orders_created: number;
  failures: { row: number; reason: string }[];
  more_failures: number;
};

/** The caller's own imports only: newest first, or one by ID. Failures are capped, to stay small. */
export async function importStatus(db: Db, ctx: Pick<TenantContext, "orgId" | "userId">, importId?: string): Promise<ImportStatus[]> {
  const imports = await db.query<{ import_id: string; status: ImportStatus["status"]; status_reason: string | null; started_at: Date; total_rows: number }>(
    `SELECT import_id, status, status_reason, started_at, total_rows FROM imports
      WHERE org_id = $1 AND started_by = $2 AND ($3::uuid IS NULL OR import_id = $3::uuid)
      ORDER BY started_at DESC LIMIT 5`,
    [ctx.orgId, ctx.userId, importId ?? null],
  );
  const result: ImportStatus[] = [];
  for (const imp of imports.rows) {
    const counts = (await db.query<{ done: number; failed: number; orders: number }>(
      `SELECT count(*) FILTER (WHERE status = 'done')::int AS done, count(*) FILTER (WHERE status = 'failed')::int AS failed,
              count(DISTINCT order_ref)::int AS orders
         FROM import_rows WHERE org_id = $1 AND import_id = $2`,
      [ctx.orgId, imp.import_id],
    )).rows[0]!;
    const failures = await db.query<{ row_no: number; reason: string }>(
      "SELECT row_no, reason FROM import_rows WHERE org_id = $1 AND import_id = $2 AND status = 'failed' ORDER BY row_no LIMIT $3",
      [ctx.orgId, imp.import_id, SAMPLE_FAILURES],
    );
    result.push({
      import_id: imp.import_id,
      status: imp.status,
      status_reason: imp.status_reason,
      finished: imp.status !== "running",
      started_at: imp.started_at.toISOString(),
      total_rows: imp.total_rows,
      rows_done: counts.done,
      rows_failed: counts.failed,
      rows_waiting: Math.max(0, imp.total_rows - counts.done - counts.failed),
      orders_created: counts.orders,
      failures: failures.rows.map((f) => ({ row: f.row_no, reason: f.reason })),
      more_failures: Math.max(0, counts.failed - failures.rows.length),
    });
  }
  return result;
}

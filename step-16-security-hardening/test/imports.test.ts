/**
 * Step 12: bulk imports through a queue. Most tests deliver the batches themselves, one at a
 * time (startImport with a collecting `send`, then processImportBatch), so they can change
 * things between batches. One test goes through the real queue end to end.
 * Writes use test-w (shared) and test-ent (dedicated).
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { processImportBatch, recordDeadBatch, startImport, type ImportMessage } from "../src/imports";
import { resolveTenant, type TenantContext } from "../src/tenant";
import { forTenant } from "../src/tenant-db";
import { addUser, callTool, removeFromCompany, setRole, type TestUser } from "./helpers";

const HEADER = "order_number,order_date,customer,product,quantity,unit_price";
const GOOD_AND_BAD = [
  HEADER,
  "OLD-1,2025-03-01,Karachi Foods,Saffron 1g,2,900", // row 2: ok
  "OLD-1,2025-03-01,Karachi Foods,Basmati Rice 5kg,1,1400", // row 3: ok (same order)
  "OLD-2,2025-03-02,Quetta Wholesale,Gold Bar,1,100", // row 4: unknown product
  "OLD-3,2025-03-03,Nobody Ltd,Saffron 1g,1,900", // row 5: unknown customer
  "OLD-4,2099-01-01,Karachi Foods,Saffron 1g,1,900", // row 6: future date
  "OLD-5,2025-03-05,Karachi Foods,Saffron 1g,0,900", // row 7: bad quantity
  'OLD-6,2025-03-06,"Peshawar Cash & Carry",Saffron 1g,3,950', // row 8: ok (quoted field)
  "OLD-7,2025-03-07,Karachi Foods,Saffron 1g,1,900", // row 9: ok line...
  "OLD-7,2025-03-07,Karachi Foods,Gold Bar,1,900", // row 10: ...but this line fails, so all of OLD-7 fails
].join("\n");

/** Starts an import as `user`, collecting the queue messages instead of sending them. */
async function start(user: TestUser, csv: string) {
  const ctx = (await resolveTenant(env.AUTH_DB, { sub: user.userId, org_id: user.orgId }, crypto.randomUUID())) as TenantContext;
  const sent: ImportMessage[] = [];
  const started = await startImport(ctx, csv, async (messages) => void sent.push(...messages.map((m) => m.body)));
  return { ...started, sent, ctx };
}

async function status(user: TestUser, importId: string) {
  const reply = await callTool("get_import_status", { import_id: importId }, user);
  expect(reply.isError, reply.content[0]?.text).toBeFalsy();
  return reply.structuredContent.imports[0];
}

async function importedOrders(ctx: TenantContext, importId: string) {
  return forTenant(ctx, async (db) =>
    (await db.query<{ source_ref: string; order_date: string; lines: number; total: string }>(
      `SELECT o.source_ref, o.order_date::text AS order_date, count(*)::int AS lines, sum(i.quantity * i.unit_price) AS total
         FROM orders o JOIN order_items i USING (org_id, order_id)
        WHERE o.org_id = $1 AND o.import_id = $2 GROUP BY o.source_ref, o.order_date ORDER BY o.source_ref`,
      [ctx.orgId, importId],
    )).rows,
  );
}

/** n one-line orders, so the import spans several batches of 50. */
function manyOrders(n: number, prefix: string): string {
  return [HEADER, ...Array.from({ length: n }, (_, i) => `${prefix}-${i + 1},2025-06-01,Karachi Foods,Saffron 1g,1,900`)].join("\n");
}

describe("bulk_import_orders checks the CSV before queueing anything", () => {
  it("rejects a wrong header, an empty file and a member", async () => {
    const admin = await addUser("Importer", "test-w", "admin");
    expect((await callTool("bulk_import_orders", { csv: "number,date,who\nA,B,C" }, admin)).content[0]?.text).toContain("The first line must be exactly");
    expect((await callTool("bulk_import_orders", { csv: HEADER }, admin)).content[0]?.text).toContain("no rows");
    expect((await callTool("bulk_import_orders", { csv: manyOrders(501, "BIG") }, admin)).content[0]?.text).toContain("the limit is 500");
    const member = await addUser("NotAdmin", "test-w", "member");
    expect((await callTool("bulk_import_orders", { csv: GOOD_AND_BAD }, member)).content[0]?.text).toContain("403 Forbidden");
  });
});

describe("the consumer", () => {
  it("imports the good orders with their own dates and prices, and records each bad row with a reason", async () => {
    const admin = await addUser("Loader", "test-w", "admin");
    const run = await start(admin, GOOD_AND_BAD);
    expect(run).toMatchObject({ rows: 9, batches: 1 });
    for (const message of run.sent) expect(await processImportBatch(message)).toBe("imported");

    expect(await importedOrders(run.ctx, run.import_id)).toEqual([
      { source_ref: "OLD-1", order_date: "2025-03-01", lines: 2, total: "3200.00" },
      { source_ref: "OLD-6", order_date: "2025-03-06", lines: 1, total: "2850.00" },
    ]);
    const s = await status(admin, run.import_id);
    expect(s).toMatchObject({ status: "done", finished: true, total_rows: 9, rows_done: 3, rows_failed: 6, rows_waiting: 0, orders_created: 2 });
    const reasons = Object.fromEntries(s.failures.map((f: { row: number; reason: string }) => [f.row, f.reason]));
    expect(reasons[4]).toContain("unknown product 'Gold Bar'");
    expect(reasons[5]).toContain("unknown customer 'Nobody Ltd'");
    expect(reasons[6]).toContain("in the future");
    expect(reasons[7]).toContain("quantity");
    expect(reasons[9]).toContain("another line of order OLD-7 has a problem (row 10)");
  });

  it("a batch delivered twice creates no duplicate orders and changes no outcomes", async () => {
    const admin = await addUser("Twice", "test-w", "admin");
    const run = await start(admin, GOOD_AND_BAD);
    await processImportBatch(run.sent[0]);
    const once = await importedOrders(run.ctx, run.import_id);
    const statusOnce = await status(admin, run.import_id);
    // Redelivered (at-least-once): once while the import is finished, and once as if it were
    // still running (a crash right after writing, before the batch was marked done).
    await processImportBatch(run.sent[0]);
    await forTenant(run.ctx, (db) => db.query("UPDATE imports SET status = 'running' WHERE org_id = $1 AND import_id = $2", [run.ctx.orgId, run.import_id]));
    await processImportBatch(run.sent[0]);
    expect(await importedOrders(run.ctx, run.import_id)).toEqual(once);
    expect(await status(admin, run.import_id)).toMatchObject({ rows_done: statusOnce.rows_done, rows_failed: statusOnce.rows_failed, orders_created: 2 });
  });

  it("stops when the person who started it is REMOVED from the company between batches", async () => {
    const admin = await addUser("Leaving", "test-w", "admin");
    const run = await start(admin, manyOrders(80, "RM"));
    expect(run.batches).toBe(2);
    expect(await processImportBatch(run.sent[0])).toBe("imported");
    await removeFromCompany(admin);
    expect(await processImportBatch(run.sent[1])).toBe("refused");

    expect(await importedOrders(run.ctx, run.import_id)).toHaveLength(50); // batch 1 only
    const row = await forTenant(run.ctx, async (db) => (await db.query("SELECT status, status_reason FROM imports WHERE org_id = $1 AND import_id = $2", [run.ctx.orgId, run.import_id])).rows[0]);
    expect(row).toMatchObject({ status: "refused" });
    expect(row.status_reason).toContain("no longer a member");
  });

  it("stops when the person who started it is DEMOTED to member between batches", async () => {
    const admin = await addUser("Demoted", "test-w", "admin");
    const run = await start(admin, manyOrders(80, "DM"));
    await processImportBatch(run.sent[0]);
    await setRole(admin, "member");
    expect(await processImportBatch(run.sent[1])).toBe("refused");
    expect(await importedOrders(run.ctx, run.import_id)).toHaveLength(50);
    const s = await status(admin, run.import_id); // members may still read their own imports
    expect(s).toMatchObject({ status: "refused", finished: true, rows_done: 50, rows_waiting: 30 });
    expect(s.status_reason).toContain("no longer a company admin");
  });

  it("a dead-lettered batch is recorded as failed rows, so the import still finishes", async () => {
    const admin = await addUser("Unlucky", "test-w", "admin");
    const run = await start(admin, manyOrders(60, "DL"));
    await processImportBatch(run.sent[0]);
    await recordDeadBatch(run.sent[1]);
    const s = await status(admin, run.import_id);
    expect(s).toMatchObject({ status: "done", rows_done: 50, rows_failed: 10, rows_waiting: 0 });
    expect(s.failures[0].reason).toContain("couldn't be processed after several tries");
  });

  it("drops a malformed message instead of retrying it forever", async () => {
    expect(await processImportBatch({ hello: "world" })).toBe("skipped");
  });
});

describe("tenant isolation", () => {
  it("a message can't write into another company: the envelope's company must own the import", async () => {
    const adminW = await addUser("Owner", "test-w", "admin");
    const run = await start(adminW, GOOD_AND_BAD);
    // Same import, but the envelope claims another company (and a real admin of it).
    const adminB = await addUser("Intruder", "test-b", "admin");
    const forged: ImportMessage = { ...run.sent[0]!, envelope: { orgId: "test-b", userId: adminB.userId, requestId: "forged" } };
    expect(await processImportBatch(forged)).toBe("skipped");
    const ctxB = (await resolveTenant(env.AUTH_DB, { sub: adminB.userId, org_id: "test-b" }, "check")) as TenantContext;
    expect(await importedOrders(ctxB, run.import_id)).toEqual([]);
    expect(await importedOrders(run.ctx, run.import_id)).toEqual([]);
  });

  it("only the person who started an import sees it, even in the same company", async () => {
    const admin = await addUser("Private", "test-w", "admin");
    const run = await start(admin, GOOD_AND_BAD);
    const colleague = await addUser("Nosy", "test-w", "admin");
    expect((await callTool("get_import_status", { import_id: run.import_id }, colleague)).structuredContent.imports).toEqual([]);
    expect((await callTool("get_import_status", { import_id: run.import_id }, await addUser("Other", "test-b", "admin"))).structuredContent.imports).toEqual([]);
  });

  it("a dedicated company's import is written to its own database", async () => {
    const admin = await addUser("EntImporter", "test-ent", "admin", "dedicated");
    const run = await start(admin, GOOD_AND_BAD);
    expect(run.ctx.database).toBe("HYPERDRIVE_ENTERPRISE");
    await processImportBatch(run.sent[0]);
    expect(await importedOrders(run.ctx, run.import_id)).toHaveLength(2);
    expect((await status(admin, run.import_id)).status).toBe("done");
  });
});

describe("end to end through the real queue", () => {
  it("the tool answers at once, and the queue consumer finishes the import in the background", async () => {
    const admin = await addUser("RealQueue", "test-w", "admin");
    const reply = await callTool("bulk_import_orders", { csv: GOOD_AND_BAD }, admin);
    expect(reply.isError, reply.content[0]?.text).toBeFalsy();
    const importId = reply.structuredContent.import_id as string;
    let s = await status(admin, importId);
    for (let i = 0; i < 40 && !s.finished; i++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      s = await status(admin, importId);
    }
    expect(s).toMatchObject({ status: "done", rows_done: 3, rows_failed: 6, orders_created: 2 });
  });
});

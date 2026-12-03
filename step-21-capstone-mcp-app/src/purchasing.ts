/**
 * Purchase orders (core) and their approval Workflow (extra: a multi-step job with waiting).
 *
 * The life of a purchase order (PO):
 *
 *   create_purchase_order / submit_po_draft   pending_approval  (anyone in the company)
 *   approve_purchase_order (a manager)        approved          (or reject_purchase_order: rejected)
 *   the Workflow sends it                     sent              expected_on = today + supplier lead time
 *   receive_delivery (anyone)                 received          stock goes up, by receipt movements
 *   cancel_purchase_order (a manager)         cancelled         before anything is received
 *   nobody decides after 3 reminders          expired
 *
 * The TOOLS change the PO in the database at once, with the caller's role checked then. The
 * WORKFLOW is the patient part: one run per PO that waits (costing nothing) for the decision
 * and the delivery, adds a reminder to the PO's timeline each time a wait runs out, expires the
 * PO after the third approval reminder, and, right before sending, re-checks that the manager
 * who approved still IS a manager (AGENTS.md: authority at run time). It never trusts what it
 * remembers: after every wait it reads the PO's status again, so a decision made while an event
 * was lost, or a cancellation, is always seen.
 */
import { env, WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { serviceContext } from "./background";
import type { Db } from "./db";
import { findLocation, findProduct, findSupplier, InventoryError } from "./inventory";
import { resolveTenant, tenantEnvelope, type TenantContext, type TenantEnvelope } from "./tenant";
import { forTenant } from "./tenant-db";

export const DECISION_EVENT = "po-decision";
export const DELIVERY_EVENT = "po-delivery";
export const MAX_REMINDERS = 3;
export const PO_STATUSES = ["pending_approval", "approved", "sent", "received", "rejected", "cancelled", "expired"] as const;
export type PoStatus = (typeof PO_STATUSES)[number];
const OPEN: PoStatus[] = ["pending_approval", "approved", "sent"];

export const poRef = (n: number) => `PO-${n}`;
/** "PO-1003", "po1003" or "1003" → 1003. */
export function poNumber(ref: string): number {
  const n = Number(ref.trim().toUpperCase().replace(/^PO-?/, ""));
  if (!Number.isInteger(n) || n <= 1000) throw new InventoryError(`'${ref}' isn't a purchase order number. Use the form PO-1003.`);
  return n;
}

interface PoHeader { po_id: string; po_number: number; status: PoStatus; supplier: string; supplier_email: string | null; lead_time_days: number; note: string | null; created_by: string; decided_by: string | null; expected_on: string | null; status_reason: string | null; workflow_id: string | null; created_at: string }

async function header(db: Db, orgId: string, number: number, lock = false): Promise<PoHeader> {
  const { rows } = await db.query<PoHeader>(
    `SELECT po.po_id::text, po.po_number, po.status, s.name AS supplier, s.email AS supplier_email, s.lead_time_days, po.note, po.created_by, po.decided_by,
            to_char(po.expected_on, 'YYYY-MM-DD') AS expected_on, po.status_reason, po.workflow_id, to_char(po.created_at, 'YYYY-MM-DD HH24:MI') AS created_at
       FROM purchase_orders po JOIN suppliers s ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
      WHERE po.org_id = $1 AND po.po_number = $2${lock ? " FOR UPDATE OF po" : ""}`,
    [orgId, number],
  );
  if (!rows[0]) throw new InventoryError(`Your company has no purchase order ${poRef(number)}.`);
  return rows[0];
}

async function addEvent(db: Db, orgId: string, poId: string, kind: string, byUser: string | null, detail: string | null) {
  await db.query("INSERT INTO po_events (org_id, po_id, kind, by_user, detail) VALUES ($1, $2, $3, $4, $5)", [orgId, poId, kind, byUser, detail]);
}

// ---- Reading ----

export async function getPurchaseOrder(db: Db, orgId: string, ref: string) {
  const po = await header(db, orgId, poNumber(ref));
  const lines = await db.query<{ line_no: number; sku: string; product: string; unit: string; qty_ordered: number; qty_received: number; unit_cost: number }>(
    `SELECT l.line_no, p.sku, p.name AS product, p.unit, l.qty_ordered, l.qty_received, l.unit_cost::float8 AS unit_cost
       FROM po_lines l JOIN products p ON p.org_id = l.org_id AND p.product_id = l.product_id
      WHERE l.org_id = $1 AND l.po_id = $2 ORDER BY l.line_no`,
    [orgId, po.po_id],
  );
  const events = await db.query<{ at: string; kind: string; detail: string | null; by_system: boolean }>(
    "SELECT to_char(at, 'YYYY-MM-DD HH24:MI') AS at, kind, detail, by_user IS NULL AS by_system FROM po_events WHERE org_id = $1 AND po_id = $2 ORDER BY seq",
    [orgId, po.po_id],
  );
  const items = lines.rows.map((l) => ({ ...l, line_total: Math.round(l.qty_ordered * l.unit_cost * 100) / 100 }));
  const overdue = po.status === "sent" && po.expected_on !== null && po.expected_on < new Date().toISOString().slice(0, 10);
  return {
    po_number: poRef(po.po_number),
    status: po.status,
    supplier: po.supplier,
    note: po.note,
    expected_on: po.expected_on,
    overdue,
    status_reason: po.status_reason,
    created_at: po.created_at,
    lines: items,
    total: Math.round(items.reduce((s, l) => s + l.line_total, 0) * 100) / 100,
    timeline: events.rows,
  };
}

export async function listPurchaseOrders(db: Db, input: { orgId: string; status?: PoStatus | "open"; supplier?: string; limit: number }) {
  const supplier = input.supplier ? await findSupplier(db, input.orgId, input.supplier) : null;
  const statuses = input.status === "open" ? OPEN : input.status ? [input.status] : null;
  const { rows } = await db.query<{ po_number: number; status: PoStatus; supplier: string; lines: number; total: number; expected_on: string | null; created_at: string }>(
    `SELECT po.po_number, po.status, s.name AS supplier,
            (SELECT count(*) FROM po_lines l WHERE l.org_id = po.org_id AND l.po_id = po.po_id)::int AS lines,
            (SELECT coalesce(sum(l.qty_ordered * l.unit_cost), 0) FROM po_lines l WHERE l.org_id = po.org_id AND l.po_id = po.po_id)::float8 AS total,
            to_char(po.expected_on, 'YYYY-MM-DD') AS expected_on, to_char(po.created_at, 'YYYY-MM-DD') AS created_at
       FROM purchase_orders po JOIN suppliers s ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
      WHERE po.org_id = $1 AND ($2::text[] IS NULL OR po.status = ANY($2)) AND ($3::bigint IS NULL OR po.supplier_id = $3)
      ORDER BY po.po_number DESC LIMIT $4`,
    [input.orgId, statuses, supplier?.supplier_id ?? null, input.limit],
  );
  const today = new Date().toISOString().slice(0, 10);
  return rows.map((r) => ({ ...r, po_number: poRef(r.po_number), overdue: r.status === "sent" && r.expected_on !== null && r.expected_on < today }));
}

// ---- Creating ----

export interface NewPurchaseOrder { supplier: string; items: { product: string; quantity: number }[]; note?: string }

/**
 * Creates the PO (pending approval) with its lines at today's unit costs, then starts its
 * approval Workflow. The PO is saved first; if the Workflow can't start, the PO is cancelled
 * with that reason rather than left waiting for reminders that would never come.
 */
export async function createPurchaseOrder(ctx: TenantContext, input: NewPurchaseOrder) {
  if (!input.items.length) throw new InventoryError("A purchase order needs at least one product.");
  const workflowId = `po-${crypto.randomUUID()}`;
  const created = await forTenant(ctx, async (db) => {
    const supplier = await findSupplier(db, ctx.orgId, input.supplier);
    const lines: { product_id: string; sku: string; name: string; quantity: number; unit_cost: number }[] = [];
    for (const item of input.items) {
      const product = await findProduct(db, ctx.orgId, item.product);
      if (!product.active) throw new InventoryError(`${product.name} is marked inactive.`);
      if (lines.some((l) => l.product_id === product.product_id)) throw new InventoryError(`${product.name} is listed twice. Put it on one line with the total quantity.`);
      lines.push({ product_id: product.product_id, sku: product.sku, name: product.name, quantity: item.quantity, unit_cost: product.unit_cost });
    }
    // The next PO number for THIS company. Two people ordering at the same moment take turns:
    // a lock per company, held only until this transaction ends, so the second one simply gets
    // the next number (found in testing: without it, the second order failed). Other companies
    // never wait, and (org_id, po_number) stays unique as the last line of defence.
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('po-number:' || $1, 0))", [ctx.orgId]);
    const next = (await db.query<{ n: number }>("SELECT coalesce(max(po_number), 1000) + 1 AS n FROM purchase_orders WHERE org_id = $1", [ctx.orgId])).rows[0]!.n;
    const po = (await db.query<{ po_id: string }>(
      "INSERT INTO purchase_orders (org_id, po_number, supplier_id, note, created_by, workflow_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING po_id::text",
      [ctx.orgId, next, supplier.supplier_id, input.note ?? null, ctx.userId, workflowId],
    )).rows[0]!;
    let lineNo = 0;
    for (const line of lines) {
      await db.query("INSERT INTO po_lines (org_id, po_id, line_no, product_id, qty_ordered, unit_cost) VALUES ($1, $2, $3, $4, $5, $6)", [ctx.orgId, po.po_id, ++lineNo, line.product_id, line.quantity, line.unit_cost]);
    }
    await addEvent(db, ctx.orgId, po.po_id, "created", ctx.userId, `${lines.length} line(s), waiting for a manager's approval`);
    const settings = (await db.query<{ approval_reminder_hours: number; delivery_grace_days: number }>(
      "SELECT approval_reminder_hours, delivery_grace_days FROM company_settings WHERE org_id = $1", [ctx.orgId],
    )).rows[0];
    return {
      po_id: po.po_id,
      po_number: next,
      supplier: supplier.name,
      lead_time_days: supplier.lead_time_days,
      lines: lines.map((l) => ({ sku: l.sku, product: l.name, quantity: l.quantity, unit_cost: l.unit_cost })),
      total: Math.round(lines.reduce((s, l) => s + l.quantity * l.unit_cost, 0) * 100) / 100,
      reminderHours: settings?.approval_reminder_hours ?? 24,
      graceDays: settings?.delivery_grace_days ?? 2,
    };
  });
  try {
    await env.PO_APPROVAL.create({
      id: workflowId,
      params: { envelope: tenantEnvelope(ctx), poId: created.po_id, poNumber: created.po_number, reminderHours: created.reminderHours, leadTimeDays: created.lead_time_days, graceDays: created.graceDays } satisfies PoParams,
    });
  } catch (error) {
    console.error("po workflow failed to start:", error instanceof Error ? error.name : "unknown");
    await forTenant(ctx, (db) => setStatus(db, ctx.orgId, created.po_id, "cancelled", "Cancelled: the approval process couldn't start. Create the order again.", null));
    throw new InventoryError(`${poRef(created.po_number)} couldn't start its approval process, so it was cancelled. Try creating it again.`);
  }
  return { po_number: poRef(created.po_number), status: "pending_approval" as const, supplier: created.supplier, lines: created.lines, total: created.total };
}

/**
 * Changes a PO's status and adds the matching timeline entry (with `detail`, or the reason).
 * The timeline is append-only for the app, so the entry is written once, complete.
 */
async function setStatus(db: Db, orgId: string, poId: string, status: PoStatus, reason: string | null, by: string | null, opts: { expectedInDays?: number; detail?: string } = {}) {
  await db.query(
    `UPDATE purchase_orders SET status = $3, status_reason = $4, updated_at = now(),
            expected_on = CASE WHEN $5::int IS NULL THEN expected_on ELSE current_date + $5::int END
      WHERE org_id = $1 AND po_id = $2`,
    [orgId, poId, status, reason, opts.expectedInDays ?? null],
  );
  if (status !== "pending_approval") await addEvent(db, orgId, poId, status, by, opts.detail ?? reason);
}

/** Tells the PO's Workflow something changed. Best effort: the run re-reads the PO after every wait anyway. */
async function notify(workflowId: string | null, type: string, payload: Record<string, unknown>) {
  if (!workflowId) return;
  try {
    await (await env.PO_APPROVAL.get(workflowId)).sendEvent({ type, payload });
  } catch (error) {
    console.warn("po workflow not notified:", error instanceof Error ? error.name : "unknown");
  }
}

// ---- Deciding, receiving, cancelling (the tools check the caller's role first) ----

export async function decidePurchaseOrder(ctx: TenantContext, ref: string, decision: "approve" | "reject", reason?: string) {
  const result = await forTenant(ctx, async (db) => {
    const po = await header(db, ctx.orgId, poNumber(ref), true);
    if (po.status !== "pending_approval") throw new InventoryError(`${poRef(po.po_number)} is ${po.status.replace("_", " ")}, so it can't be ${decision === "approve" ? "approved" : "rejected"}.`);
    await db.query("UPDATE purchase_orders SET decided_by = $3 WHERE org_id = $1 AND po_id = $2", [ctx.orgId, po.po_id, ctx.userId]);
    if (decision === "approve") await setStatus(db, ctx.orgId, po.po_id, "approved", null, ctx.userId);
    else await setStatus(db, ctx.orgId, po.po_id, "rejected", reason ?? "Rejected by a manager.", ctx.userId);
    return po;
  });
  await notify(result.workflow_id, DECISION_EVENT, { decision, by: ctx.userId });
  return { po_number: poRef(result.po_number), status: decision === "approve" ? "approved" : "rejected", supplier: result.supplier };
}

/**
 * Records a delivery against a PO: each line (or the lines named) is received up to what's
 * still outstanding, as receipt movements at a location, so stock goes up. When everything has
 * arrived the PO becomes received and its Workflow finishes.
 */
export async function receiveDelivery(ctx: TenantContext, input: { po: string; items?: { product: string; quantity: number }[]; location?: string }) {
  const result = await forTenant(ctx, async (db) => {
    const po = await header(db, ctx.orgId, poNumber(input.po), true);
    if (po.status !== "sent" && po.status !== "approved") {
      throw new InventoryError(`${poRef(po.po_number)} is ${po.status.replace("_", " ")}: only an approved or sent order can be received.`);
    }
    const location = await findLocation(db, ctx.orgId, input.location);
    const lines = (await db.query<{ line_no: number; product_id: string; sku: string; name: string; outstanding: number }>(
      `SELECT l.line_no, l.product_id::text, p.sku, p.name, l.qty_ordered - l.qty_received AS outstanding
         FROM po_lines l JOIN products p ON p.org_id = l.org_id AND p.product_id = l.product_id
        WHERE l.org_id = $1 AND l.po_id = $2 ORDER BY l.line_no`,
      [ctx.orgId, po.po_id],
    )).rows;
    const wanted = new Map<string, number>();
    if (input.items?.length) {
      for (const item of input.items) {
        const product = await findProduct(db, ctx.orgId, item.product);
        const line = lines.find((l) => l.product_id === product.product_id);
        if (!line) throw new InventoryError(`${product.name} isn't on ${poRef(po.po_number)}.`);
        if (item.quantity > line.outstanding) throw new InventoryError(`Only ${line.outstanding} of ${product.name} are still expected on ${poRef(po.po_number)}.`);
        wanted.set(line.product_id, item.quantity);
      }
    } else {
      for (const line of lines) wanted.set(line.product_id, line.outstanding);
    }
    const received: { sku: string; product: string; quantity: number }[] = [];
    for (const line of lines) {
      const qty = wanted.get(line.product_id) ?? 0;
      if (qty <= 0) continue;
      await db.query(
        "INSERT INTO stock_movements (org_id, product_id, location_id, qty, kind, po_id, note, created_by) VALUES ($1, $2, $3, $4, 'receipt', $5, $6, $7)",
        [ctx.orgId, line.product_id, location.location_id, qty, po.po_id, `Received on ${poRef(po.po_number)}`, ctx.userId],
      );
      await db.query("UPDATE po_lines SET qty_received = qty_received + $4 WHERE org_id = $1 AND po_id = $2 AND line_no = $3", [ctx.orgId, po.po_id, line.line_no, qty]);
      received.push({ sku: line.sku, product: line.name, quantity: qty });
    }
    if (!received.length) throw new InventoryError(`Nothing is still expected on ${poRef(po.po_number)}.`);
    const left = lines.reduce((s, l) => s + l.outstanding, 0) - received.reduce((s, r) => s + r.quantity, 0);
    const detail = `${received.map((r) => `${r.quantity} ${r.product}`).join(", ")} into ${location.name}${left ? `; ${left} still to come` : ""}`;
    if (left === 0) await setStatus(db, ctx.orgId, po.po_id, "received", null, ctx.userId, { detail });
    else await addEvent(db, ctx.orgId, po.po_id, "received", ctx.userId, detail); // part of the order
    return { po, received, complete: left === 0, location: location.name, left };
  });
  if (result.complete) await notify(result.po.workflow_id, DELIVERY_EVENT, { by: ctx.userId });
  return { po_number: poRef(result.po.po_number), status: result.complete ? "received" : result.po.status, received: result.received, location: result.location, still_expected: result.left };
}

export async function cancelPurchaseOrder(ctx: TenantContext, ref: string, reason: string) {
  const po = await forTenant(ctx, async (db) => {
    const po = await header(db, ctx.orgId, poNumber(ref), true);
    if (!OPEN.includes(po.status)) throw new InventoryError(`${poRef(po.po_number)} is ${po.status.replace("_", " ")}, so it can't be cancelled.`);
    const got = (await db.query<{ n: number }>("SELECT coalesce(sum(qty_received), 0)::int AS n FROM po_lines WHERE org_id = $1 AND po_id = $2", [ctx.orgId, po.po_id])).rows[0]!.n;
    if (got > 0) throw new InventoryError(`Part of ${poRef(po.po_number)} has already been received, so it can't be cancelled. Receive the rest, or adjust stock.`);
    await setStatus(db, ctx.orgId, po.po_id, "cancelled", reason, ctx.userId);
    return po;
  });
  // Stop its Workflow now; even if this fails, the run sees "cancelled" at its next check.
  if (po.workflow_id) await (await env.PO_APPROVAL.get(po.workflow_id)).terminate().catch(() => {});
  return { po_number: poRef(po.po_number), status: "cancelled" as const };
}

// ---- The Workflow ----

export interface PoParams { envelope: TenantEnvelope; poId: string; poNumber: number; reminderHours: number; leadTimeDays: number; graceDays: number }

const DB_STEP = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" } as const;

export class PurchaseOrderWorkflow extends WorkflowEntrypoint<Env, PoParams> {
  override async run(event: Readonly<WorkflowEvent<PoParams>>, step: WorkflowStep) {
    const { envelope, poId, poNumber: number, reminderHours, leadTimeDays, graceDays } = event.payload;
    const ref = poRef(number);
    // The system's own work on this company's PO: row-level security still applies.
    const db = async <T>(work: (db: Db) => Promise<T>) => forTenant(await serviceContext(envelope), work);
    const status = () => step.do("read-status", DB_STEP, () => db(async (d) => (await d.query<{ status: PoStatus; decided_by: string | null }>("SELECT status, decided_by FROM purchase_orders WHERE org_id = $1 AND po_id = $2", [envelope.orgId, poId])).rows[0] ?? { status: "cancelled" as PoStatus, decided_by: null }));

    // 1. Wait for a manager's decision, with a reminder each time the wait runs out.
    let current = await status();
    for (let reminder = 1; current.status === "pending_approval"; reminder++) {
      try {
        await step.waitForEvent(`wait-for-decision-${reminder}`, { type: DECISION_EVENT, timeout: `${reminderHours} hours` });
      } catch {
        // No decision in time. (The tool may have decided while the event got lost: re-read.)
        current = await status();
        if (current.status !== "pending_approval") break;
        if (reminder > MAX_REMINDERS) {
          await step.do("expire", DB_STEP, () => db((d) => setStatus(d, envelope.orgId, poId, "expired", `Expired: no manager approved it after ${MAX_REMINDERS} reminders.`, null)));
          return { status: "expired" };
        }
        await step.do(`approval-reminder-${reminder}`, DB_STEP, () =>
          db((d) => addEvent(d, envelope.orgId, poId, "approval_reminder", null, `Reminder ${reminder} of ${MAX_REMINDERS}: ${ref} is still waiting for a manager's approval.`)),
        );
        console.log(JSON.stringify({ event: "po_reminder", kind: "approval", po: ref, reminder, org: envelope.orgId, request: envelope.requestId }));
        continue;
      }
      current = await status();
    }
    if (current.status !== "approved") return { status: current.status };

    // 2. Send it, after re-checking authority NOW: the manager who approved may have been
    //    removed or demoted since (the order could have waited days).
    const sent = await step.do("send", DB_STEP, async () => {
      const approver = current.decided_by ? await resolveTenant(this.env.AUTH_DB, { sub: current.decided_by, org_id: envelope.orgId }, envelope.requestId) : null;
      if (!approver || approver.role !== "admin") {
        await db((d) => setStatus(d, envelope.orgId, poId, "cancelled", "Stopped before sending: the manager who approved it is no longer a manager. Approve it again.", null));
        return false;
      }
      await db(async (d) => {
        const supplier = (await d.query<{ name: string; email: string | null }>(
          "SELECT s.name, s.email FROM purchase_orders po JOIN suppliers s ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id WHERE po.org_id = $1 AND po.po_id = $2",
          [envelope.orgId, poId],
        )).rows[0]!;
        await setStatus(d, envelope.orgId, poId, "sent", null, null, {
          expectedInDays: leadTimeDays,
          detail: `Marked as sent to ${supplier.name}${supplier.email ? ` (${supplier.email})` : ""}; expected in ${leadTimeDays} day(s). (Emailing the supplier is outside this build.)`,
        });
      });
      return true;
    });
    if (!sent) return { status: "cancelled" };

    // 3. Wait for the delivery: until the expected date plus the company's grace days, then a
    //    reminder a day, up to three. A late delivery isn't cancelled: the PO stays "sent" and
    //    shows as overdue on the dashboard.
    for (let reminder = 0; reminder <= MAX_REMINDERS; reminder++) {
      try {
        await step.waitForEvent(`wait-for-delivery-${reminder}`, { type: DELIVERY_EVENT, timeout: reminder === 0 ? `${leadTimeDays + graceDays} days` : "1 day" });
      } catch {
        current = await status();
        if (current.status !== "sent" && current.status !== "approved") return { status: current.status };
        if (reminder === MAX_REMINDERS) return { status: "overdue" };
        await step.do(`delivery-reminder-${reminder + 1}`, DB_STEP, () =>
          db((d) => addEvent(d, envelope.orgId, poId, "delivery_reminder", null, `Reminder ${reminder + 1} of ${MAX_REMINDERS}: ${ref} hasn't been fully received yet.`)),
        );
        console.log(JSON.stringify({ event: "po_reminder", kind: "delivery", po: ref, reminder: reminder + 1, org: envelope.orgId, request: envelope.requestId }));
        continue;
      }
      current = await status();
      if (current.status === "received") return { status: "received" };
    }
    return { status: (await status()).status };
  }
}

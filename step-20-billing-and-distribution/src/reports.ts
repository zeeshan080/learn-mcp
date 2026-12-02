/**
 * Year-end sales reports as a Cloudflare Workflow (step 13).
 *
 * A Workflow is a job made of NAMED STEPS. Cloudflare saves each finished step's result, so
 * if a step fails it is retried on its own, and if the Worker restarts, the run picks up
 * after the last finished step instead of starting again (durable execution). A run can also
 * wait for days (step.waitForEvent) without running or costing anything.
 *
 *   start_sales_report  inserts a `reports` row and starts a run with the same ID
 *   the run             check-starter → read-orders-page-1..N → compute-totals → save-report
 *                       → wait-for-approval (up to 7 days) → publish
 *   get_report_status   reads the row (row-level security: own company only) + the run status
 *   approve_report      (admins) sends the "approval" event to the run
 *
 * Every step is safe to retry: reading is read-only, computing is pure, and every write is an
 * UPDATE of this run's own row to a fixed value, guarded by the status it expects.
 */
import { planIncludes } from "./billing";
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { serviceContext } from "./background";
import type { Db } from "./db";
import { resolveTenant, type TenantEnvelope } from "./tenant";
import { forTenant } from "./tenant-db";

export const APPROVAL_EVENT = "approval";
export const APPROVAL_TIMEOUT = "7 days";
const ORDERS_PER_PAGE = 100;
const TOP = 5;

export interface ReportParams {
  envelope: TenantEnvelope;
  year: number;
  /** Step 14: the last year to include, for a report over several years. */
  toYear?: number;
}
/** Step 14: the answer to "this report covers N orders over Y years, continue?" (via tasks/update). */
export interface SizeConfirmation {
  userId: string;
  accept: boolean;
}
export const SIZE_CONFIRMATION_EVENT = "size-confirmation";
export const SIZE_CONFIRMATION_KEY = "confirm-size";
export const SIZE_CONFIRMATION_TIMEOUT = "1 day";
export interface ApprovalPayload {
  approverId: string;
}

/** Totals for part of the year. Pages are added together into the full report. */
type Totals = {
  orders: number;
  revenue: number;
  units: number;
  byMonth: Record<string, number>;
  byProduct: Record<string, number>;
  byCustomer: Record<string, number>;
};

export type ReportSummary = {
  year: number;
  to_year: number;
  orders: number;
  revenue: number;
  units: number;
  average_order: number;
  best_month: { month: string; revenue: number } | null;
  by_month: { month: string; revenue: number }[];
  top_products: { product: string; revenue: number }[];
  top_customers: { customer: string; revenue: number }[];
};

const emptyTotals = (): Totals => ({ orders: 0, revenue: 0, units: 0, byMonth: {}, byProduct: {}, byCustomer: {} });

/** One page of the year's orders (whole orders, all their lines), as totals plus a cursor. */
export async function readOrdersPage(db: Db, orgId: string, year: number, toYear: number, afterOrderId: string): Promise<{ totals: Totals; next: string | null }> {
  const { rows } = await db.query<{ order_id: string; month: string; customer: string; product: string; quantity: number; line_total: string }>(
    `WITH page AS (
       SELECT order_id FROM orders
        WHERE org_id = $1 AND order_date >= make_date($2, 1, 1) AND order_date < make_date($5 + 1, 1, 1) AND order_id > $3::bigint
        ORDER BY order_id LIMIT $4)
     SELECT o.order_id::text, to_char(o.order_date, 'YYYY-MM') AS month, c.name AS customer, p.name AS product,
            i.quantity, (i.quantity * i.unit_price)::text AS line_total
       FROM page JOIN orders o ON o.org_id = $1 AND o.order_id = page.order_id
       JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
       JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
       JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      ORDER BY o.order_id, i.line_no`,
    [orgId, year, afterOrderId, ORDERS_PER_PAGE, toYear],
  );
  const totals = emptyTotals();
  const orderIds = new Set<string>();
  for (const r of rows) {
    const amount = Number(r.line_total);
    orderIds.add(r.order_id);
    totals.revenue += amount;
    totals.units += r.quantity;
    totals.byMonth[r.month] = (totals.byMonth[r.month] ?? 0) + amount;
    totals.byProduct[r.product] = (totals.byProduct[r.product] ?? 0) + amount;
    totals.byCustomer[r.customer] = (totals.byCustomer[r.customer] ?? 0) + amount;
  }
  totals.orders = orderIds.size;
  const last = rows.at(-1)?.order_id ?? null;
  return { totals, next: orderIds.size === ORDERS_PER_PAGE ? last : null };
}

/** Adds the pages together and keeps only what a reader needs. Pure: same input, same output. */
export function summarize(year: number, toYear: number, pages: Totals[]): ReportSummary {
  const all = emptyTotals();
  for (const page of pages) {
    all.orders += page.orders;
    all.revenue += page.revenue;
    all.units += page.units;
    for (const [key, field] of [["byMonth", "byMonth"], ["byProduct", "byProduct"], ["byCustomer", "byCustomer"]] as const) {
      for (const [name, amount] of Object.entries(page[key])) all[field][name] = (all[field][name] ?? 0) + amount;
    }
  }
  const round = (n: number) => Math.round(n * 100) / 100;
  const top = (map: Record<string, number>) => Object.entries(map).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, TOP);
  const byMonth = Object.entries(all.byMonth).sort(([a], [b]) => a.localeCompare(b)).map(([month, revenue]) => ({ month, revenue: round(revenue) }));
  const best = [...byMonth].sort((a, b) => b.revenue - a.revenue)[0] ?? null;
  return {
    year,
    to_year: toYear,
    orders: all.orders,
    revenue: round(all.revenue),
    units: all.units,
    average_order: all.orders ? round(all.revenue / all.orders) : 0,
    best_month: best,
    by_month: byMonth,
    top_products: top(all.byProduct).map(([product, revenue]) => ({ product, revenue: round(revenue) })),
    top_customers: top(all.byCustomer).map(([customer, revenue]) => ({ customer, revenue: round(revenue) })),
  };
}

// Database steps retry 3 times (5s, 10s, 20s) if the database doesn't answer.
const DB_STEP = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" } as const;

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  override async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep) {
    const { envelope, year } = event.payload;
    const toYear = event.payload.toYear ?? year;
    const reportId = event.instanceId;

    /**
     * Updates this run's own row. Runs as the system on the envelope's company (RLS applies).
     * Returns nothing on purpose: a step's return value is saved by Cloudflare, so it must be
     * plain data, never the database driver's result object.
     */
    const update = async (sql: string, values: unknown[] = []): Promise<void> => {
      await forTenant(await serviceContext(envelope), (db) => db.query(`UPDATE reports SET updated_at = now(), ${sql} WHERE org_id = $1 AND report_id = $2`, [envelope.orgId, reportId, ...values]));
    };

    // 1. The person who asked must still be a member now (the run may start later than the request).
    // Step 20: and the company's plan must still include reports (a cancellation may have
    // happened between the request and this run).
    const starter = await step.do("check-starter", DB_STEP, async () => {
      const ctx = await resolveTenant(this.env.AUTH_DB, { sub: envelope.userId, org_id: envelope.orgId }, envelope.requestId);
      await update("current_step = 'check-starter'");
      return { member: ctx !== null, planOk: await planIncludes(envelope.orgId, "reports") };
    });
    if (!starter.member || !starter.planOk) {
      const reason = !starter.member
        ? "Stopped: the person who started this report is no longer a member of the company."
        : "Stopped: the company's plan no longer includes reports (it changed after this report was requested).";
      await step.do("refuse", DB_STEP, () => update("status = 'refused', status_reason = $3, current_step = 'refused'", [reason]));
      return { status: "refused" };
    }

    // 1b. (Step 14) A report over more than one year can be large: ask the starter to confirm
    //     first. The task shows the question as input_required (tasks/get), the app answers with
    //     tasks/update, and that sends the SIZE_CONFIRMATION_EVENT this step waits for.
    if (toYear > year) {
      const orders = await step.do("count-orders", DB_STEP, () =>
        serviceContext(envelope).then((ctx) => forTenant(ctx, async (db) =>
          Number((await db.query<{ n: string }>("SELECT count(*) AS n FROM orders WHERE org_id = $1 AND order_date >= make_date($2, 1, 1) AND order_date < make_date($3 + 1, 1, 1)", [envelope.orgId, year, toYear])).rows[0]!.n),
        )),
      );
      const question = { key: SIZE_CONFIRMATION_KEY, orders, message: `This report covers ${orders} orders over ${toYear - year + 1} years (${year}–${toYear}). Do you want to continue?` };
      await step.do("ask-to-confirm", DB_STEP, () =>
        update("status = 'input_required', input_request = $3::jsonb, current_step = 'waiting for you to confirm the size'", [JSON.stringify(question)]),
      );
      let answer: SizeConfirmation;
      try {
        answer = (await step.waitForEvent<SizeConfirmation>("wait-for-size-confirmation", { type: SIZE_CONFIRMATION_EVENT, timeout: SIZE_CONFIRMATION_TIMEOUT })).payload;
      } catch {
        await step.do("cancel-unanswered", DB_STEP, () => update("status = 'cancelled', input_request = NULL, status_reason = $3, current_step = 'cancelled'", [`Cancelled: nobody confirmed the size within ${SIZE_CONFIRMATION_TIMEOUT}.`]));
        return { status: "cancelled" };
      }
      // The answer must come from the person who started it, who must STILL be a member now.
      const go = await step.do("check-confirmation", DB_STEP, async () => {
        const starter = await resolveTenant(this.env.AUTH_DB, { sub: envelope.userId, org_id: envelope.orgId }, envelope.requestId);
        const reason =
          answer.userId !== envelope.userId ? "Cancelled: the answer didn't come from the person who started this report."
          : !starter ? "Cancelled: the person who started this report was removed from the company while it waited."
          : !answer.accept ? "Cancelled: you chose not to continue."
          : null;
        if (reason) {
          await update("status = 'cancelled', input_request = NULL, status_reason = $3, current_step = 'cancelled'", [reason]);
          return false;
        }
        await update("status = 'running', input_request = NULL, current_step = 'confirmed, reading orders'");
        return true;
      });
      if (!go) return { status: "cancelled" };
    }

    // 2. Read the year(s) page by page. Each page is its own step, so a failure re-reads one page.
    const pages: Totals[] = [];
    let cursor = "0";
    for (let page = 1; ; page++) {
      const result = await step.do(`read-orders-page-${page}`, DB_STEP, async () => {
        await update("current_step = $3", [`reading orders (page ${page})`]);
        return forTenant(await serviceContext(envelope), (db) => readOrdersPage(db, envelope.orgId, year, toYear, cursor));
      });
      pages.push(result.totals);
      if (!result.next) break;
      cursor = result.next;
    }

    // 3. Compute the report (no database: pure, so retrying it is trivially safe).
    const summary = await step.do("compute-totals", async () => summarize(year, toYear, pages));

    // 4. Save it and mark it waiting for approval. Writing the same summary twice changes nothing.
    await step.do("save-report", DB_STEP, () =>
      update("summary = $3::jsonb, status = 'awaiting_approval', current_step = 'waiting for an admin to approve'", [JSON.stringify(summary)]),
    );

    // 5. Wait for approve_report. Meanwhile the run hibernates: nothing runs, nothing is billed.
    let approval: ApprovalPayload;
    try {
      const received = await step.waitForEvent<ApprovalPayload>("wait-for-approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
      approval = received.payload;
    } catch {
      await step.do("expire", DB_STEP, () => update("status = 'expired', status_reason = $3, current_step = 'expired'", [`Nobody approved it within ${APPROVAL_TIMEOUT}.`]));
      return { status: "expired" };
    }

    // 6. Publish, after re-checking authority NOW: the approver may have been demoted, or the
    //    starter removed, since the approval was sent.
    return step.do("publish", DB_STEP, async () => {
      const approver = await resolveTenant(this.env.AUTH_DB, { sub: approval.approverId, org_id: envelope.orgId }, envelope.requestId);
      const starter = await resolveTenant(this.env.AUTH_DB, { sub: envelope.userId, org_id: envelope.orgId }, envelope.requestId);
      const problem = !approver || approver.role !== "admin"
        ? "Stopped: the person who approved this report is no longer a company admin."
        : !starter
          ? "Stopped: the person who started this report is no longer a member of the company."
          : !(await planIncludes(envelope.orgId, "reports"))
            ? "Stopped: the company's plan no longer includes reports (it changed while this report waited for approval)."
            : null;
      if (problem) {
        await update("status = 'refused', status_reason = $3, current_step = 'refused'", [problem]);
        return { status: "refused" };
      }
      await update("status = 'published', approved_by = $3, published_at = coalesce(published_at, now()), current_step = 'published'", [approval.approverId]);
      return { status: "published" };
    });
  }
}

/**
 * The MCP Tasks extension (io.modelcontextprotocol/tasks, spec 2026-07-28), step 14.
 *
 * Our MCP toolkit has no Tasks support yet, so these few JSON-RPC methods are handled here,
 * in serveMcp(), AFTER the token is verified and the tenant resolved, and BEFORE the request
 * reaches the MCP handler:
 *
 *   tools/call generate_sales_report   when the request declares the extension, answer with a
 *                                      TASK HANDLE ({ resultType: "task", taskId, ... }) instead
 *                                      of a result. The task ID IS the Workflow run ID.
 *   tasks/get      the task's status: working / input_required / completed / cancelled / failed
 *   tasks/update   answers to the task's question (its inputRequests), e.g. "continue? yes"
 *   tasks/cancel   terminates the Workflow run
 *
 * Authorization on every call (the spec's "auth binding"): a task is found only through the
 * `reports` table under row-level security (so only in the caller's company) and only if the
 * caller started it. Anything else is "Task not found" (-32602), so another company's task
 * IDs reveal nothing. A client that didn't declare the extension never gets a task handle,
 * and gets -32021 for the task methods.
 */
import { meterCall, refundUnits } from "./billing";
import { env } from "cloudflare:workers";
import { z } from "zod";
import {
  SIZE_CONFIRMATION_EVENT,
  SIZE_CONFIRMATION_KEY,
  type ReportParams,
  type SizeConfirmation,
} from "./reports";
import type { TenantContext } from "./tenant";
import { span } from "./observability";
import { forTenant } from "./tenant-db";
import { userState, WRITE_LIMIT } from "./user-state";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
export const TASK_TOOL = "generate_sales_report";
const POLL_INTERVAL_MS = 2_000;
const TTL_MS = 7 * 24 * 60 * 60 * 1000; // as long as a report waits for approval

const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const MISSING_CLIENT_CAPABILITY = -32021;

type Json = Record<string, unknown>;
interface RpcRequest {
  jsonrpc: "2.0";
  id: string | number | null;
  method: string;
  params?: Json & { _meta?: Json };
}

// ---- Starting a report (shared by start_sales_report, generate_sales_report and the task path) ----

/**
 * The year inputs, built PER REQUEST. Workers freeze the clock at 1 January 1970 while a module
 * loads (outside any request), so "this year" computed at load time would be 1970 and no year
 * could pass. (Found live in step 14: Claude reported "at least 2000 and at most 1970".)
 */
export function reportYears() {
  const thisYear = new Date().getUTCFullYear();
  return {
    year: z.number().int().min(2000).max(thisYear).describe("The first (or only) year, e.g. 2026."),
    to_year: z.number().int().min(2000).max(thisYear).optional().describe("The last year, for a report over several years (at most 5). Leave out for one year."),
  };
}
export function reportYearsInput() {
  return z
    .object(reportYears())
    .strict()
    .refine((a) => a.to_year === undefined || (a.to_year >= a.year && a.to_year - a.year < 5), { message: "to_year must be from year to year + 4." });
}

/** Records the run (row-level security) and starts the Workflow. The run ID is also the task ID. */
export async function startReport(ctx: TenantContext, year: number, toYear?: number): Promise<{ run_id: string; created_at: string }> {
  const runId = `report-${crypto.randomUUID()}`; // 122 random bits: unguessable, as the spec requires
  const createdAt = await forTenant(ctx, async (db) =>
    (await db.query<{ created_at: Date }>("INSERT INTO reports (org_id, report_id, started_by, year, to_year) VALUES ($1, $2, $3, $4, $5) RETURNING created_at", [
      ctx.orgId, runId, ctx.userId, year, toYear ?? null,
    ])).rows[0]!.created_at,
  );
  const params: ReportParams = { envelope: { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId }, year, ...(toYear && toYear > year ? { toYear } : {}) };
  try {
    await span("workflow.create", { workflow: "sales-report", org: ctx.orgId, request: ctx.requestId }, () => env.SALES_REPORT.create({ id: runId, params }));
  } catch (error) {
    await forTenant(ctx, (db) => db.query("UPDATE reports SET status = 'failed', status_reason = 'The report job could not be started.', current_step = 'failed' WHERE org_id = $1 AND report_id = $2", [ctx.orgId, runId]));
    throw error;
  }
  return { run_id: runId, created_at: createdAt.toISOString() };
}

// ---- Reading a task ----

type ReportRow = {
  report_id: string;
  started_by: string;
  year: number;
  to_year: number | null;
  status: string;
  current_step: string;
  summary: Json | null;
  status_reason: string | null;
  input_request: { key: string; message: string; orders: number } | null;
  created_at: Date;
  updated_at: Date;
};

/** The caller's OWN task in the caller's company, or null. */
async function ownTask(ctx: TenantContext, taskId: unknown): Promise<ReportRow | null> {
  if (typeof taskId !== "string" || !/^report-[0-9a-f-]{36}$/.test(taskId)) return null;
  const row = await forTenant(ctx, async (db) =>
    (await db.query<ReportRow>(
      "SELECT report_id, started_by, year, to_year, status, current_step, summary, status_reason, input_request, created_at, updated_at FROM reports WHERE org_id = $1 AND report_id = $2",
      [ctx.orgId, taskId],
    )).rows[0] ?? null,
  );
  return row && row.started_by === ctx.userId ? row : null;
}

/** What a finished generate_sales_report call returns: the CallToolResult the task carries. */
function reportResult(row: ReportRow): Json {
  const s = row.summary as { revenue?: number; orders?: number; best_month?: { month: string; revenue: number } | null } | null;
  const years = row.to_year && row.to_year > row.year ? `${row.year}–${row.to_year}` : `${row.year}`;
  if (!s) {
    return { content: [{ type: "text", text: `The ${years} report was not built: ${row.status_reason ?? row.status}.` }], isError: true };
  }
  return {
    content: [{
      type: "text",
      text: `Sales report ${years}: revenue ${s.revenue} from ${s.orders} orders; best month ${s.best_month?.month ?? "none"}. ` +
        (row.status === "published" ? "It has been approved and published." : row.status === "awaiting_approval" ? "It is saved and waiting for a company admin to approve it (approve_report)." : `Status: ${row.status}. ${row.status_reason ?? ""}`),
    }],
    structuredContent: { run_id: row.report_id, year: row.year, to_year: row.to_year ?? row.year, status: row.status, summary: row.summary },
    ...(row.status === "refused" || row.status === "expired" ? { isError: true } : {}),
  };
}

/** Maps the report's status to a Task (spec "DetailedTask"). */
export function taskFromRow(row: ReportRow): Json {
  const base = {
    taskId: row.report_id,
    createdAt: row.created_at.toISOString(),
    lastUpdatedAt: row.updated_at.toISOString(),
    ttlMs: TTL_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
  switch (row.status) {
    case "running":
      return { ...base, status: "working", statusMessage: row.current_step };
    case "input_required": {
      const q = row.input_request!;
      return {
        ...base,
        status: "input_required",
        statusMessage: q.message,
        inputRequests: {
          [q.key]: {
            method: "elicitation/create",
            params: {
              mode: "form",
              message: q.message,
              requestedSchema: {
                type: "object",
                properties: { confirm: { type: "boolean", title: "Continue?", description: `Build the report over ${q.orders} orders.` } },
                required: ["confirm"],
              },
            },
          },
        },
      };
    }
    case "cancelled":
      return { ...base, status: "cancelled", statusMessage: row.status_reason ?? "Cancelled." };
    case "failed":
      // `failed` is only for errors at the protocol level, as here: the job never started.
      return { ...base, status: "failed", statusMessage: row.status_reason ?? "Failed.", error: { code: INTERNAL_ERROR, message: row.status_reason ?? "The report job failed." } };
    default:
      // awaiting_approval, published, refused, expired: the report call itself finished.
      return { ...base, status: "completed", statusMessage: row.status_reason ?? row.current_step, result: reportResult(row) };
  }
}

// ---- Answering the task's question (tasks/update, or the answer_report_question tool) ----

/**
 * Sends the starter's answer to "this report covers N orders, continue?" to the run. Only the
 * person who started it, in the same company (ownTask), and only while that question is open.
 * The run itself re-checks, when the answer arrives, that they're still a member.
 */
export async function answerReportQuestion(ctx: TenantContext, runId: string, accept: boolean): Promise<"sent" | "not-found" | "not-asking"> {
  const row = await ownTask(ctx, runId);
  if (!row) return "not-found";
  if (row.status !== "input_required" || row.input_request?.key !== SIZE_CONFIRMATION_KEY) return "not-asking";
  const payload: SizeConfirmation = { userId: ctx.userId, accept };
  await (await env.SALES_REPORT.get(row.report_id)).sendEvent({ type: SIZE_CONFIRMATION_EVENT, payload });
  return "sent";
}

// ---- The HTTP-level router ----

function reply(id: RpcRequest["id"], result: Json): Response {
  return Response.json({ jsonrpc: "2.0", id, result });
}
function fail(id: RpcRequest["id"], code: number, message: string, data?: Json): Response {
  return Response.json({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } });
}

/** Did THIS request declare the Tasks extension? (The spec decides per request, not per session.) */
export function declaresTasks(params: RpcRequest["params"]): boolean {
  const caps = params?._meta?.["io.modelcontextprotocol/clientCapabilities"] as { extensions?: Json } | undefined;
  return Boolean(caps?.extensions && TASKS_EXTENSION in caps.extensions);
}

/**
 * Handles the request if it's one of ours (see the top of this file) and returns the response;
 * returns null for everything else, which then goes to the normal MCP handler.
 */
export async function handleTaskRequest(ctx: TenantContext, body: unknown): Promise<Response | null> {
  const rpc = body as RpcRequest;
  if (typeof rpc !== "object" || rpc === null || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string" || rpc.id === undefined) return null;
  const isTaskMethod = rpc.method === "tasks/get" || rpc.method === "tasks/update" || rpc.method === "tasks/cancel";
  const isTaskToolCall = rpc.method === "tools/call" && rpc.params?.name === TASK_TOOL && declaresTasks(rpc.params);
  // Which apps ask for tasks: one line per call of the task tool (no arguments or user data logged).
  if (rpc.method === "tools/call" && rpc.params?.name === TASK_TOOL) {
    const client = rpc.params?._meta?.["io.modelcontextprotocol/clientInfo"] as { name?: string } | undefined;
    console.log(`task tool called by ${String(client?.name ?? "unknown").slice(0, 40)}; declares Tasks: ${declaresTasks(rpc.params)}`);
  }
  if (!isTaskMethod && !isTaskToolCall) return null;

  if (isTaskMethod && !declaresTasks(rpc.params)) {
    return fail(rpc.id, MISSING_CLIENT_CAPABILITY, "Missing required client capability", { requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } });
  }

  try {
    // tools/call generate_sales_report → a task handle
    if (isTaskToolCall) {
      const args = reportYearsInput().safeParse(rpc.params?.arguments ?? {});
      if (!args.success) {
        return reply(rpc.id, { content: [{ type: "text", text: `Invalid arguments: ${args.error.issues.map((i) => i.message).join("; ")}` }], isError: true });
      }
      const rate = await userState(env, ctx).takeWrite();
      if (!rate.allowed) {
        return reply(rpc.id, { content: [{ type: "text", text: `429 Too many changes: you can make at most ${WRITE_LIMIT} changes a minute. Nothing was changed. Try again in ${rate.retryAfterSeconds} seconds.` }], isError: true });
      }
      // Step 20: this path skips the tool wrapper, so it checks the plan and units itself.
      const meter = await meterCall(ctx, TASK_TOOL, args.data);
      if (!meter.ok) return reply(rpc.id, meter.result);
      let started;
      try {
        started = await startReport(ctx, args.data.year, args.data.to_year);
      } catch (error) {
        await refundUnits(ctx, meter.month, meter.units).catch(() => {});
        throw error;
      }
      // Durably created (the row exists and the run is queued), so tasks/get will find it.
      return reply(rpc.id, {
        resultType: "task",
        taskId: started.run_id,
        status: "working",
        statusMessage: "Report started; reading your orders.",
        createdAt: started.created_at,
        lastUpdatedAt: started.created_at,
        ttlMs: TTL_MS,
        pollIntervalMs: POLL_INTERVAL_MS,
      });
    }

    const row = await ownTask(ctx, rpc.params?.taskId);
    if (!row) return fail(rpc.id, INVALID_PARAMS, "Failed to retrieve task: Task not found");

    if (rpc.method === "tasks/get") {
      return reply(rpc.id, { resultType: "complete", ...taskFromRow(row) });
    }

    if (rpc.method === "tasks/update") {
      const responses = (rpc.params?.inputResponses ?? {}) as Record<string, { action?: string; content?: { confirm?: unknown } }>;
      const answer = responses[SIZE_CONFIRMATION_KEY];
      // Only an answer to the question that is outstanding right now counts; others are ignored.
      if (answer) await answerReportQuestion(ctx, row.report_id, answer.action === "accept" && answer.content?.confirm === true);
      return reply(rpc.id, { resultType: "complete" });
    }

    // tasks/cancel: stop the Workflow run, then record why. Already finished? Just acknowledge.
    if (["running", "input_required"].includes(row.status)) {
      await (await env.SALES_REPORT.get(row.report_id)).terminate().catch(() => undefined);
      await forTenant(ctx, (db) =>
        db.query("UPDATE reports SET status = 'cancelled', input_request = NULL, status_reason = 'Cancelled by the person who started it.', current_step = 'cancelled', updated_at = now() WHERE org_id = $1 AND report_id = $2 AND status IN ('running', 'input_required')", [ctx.orgId, row.report_id]),
      );
    }
    return reply(rpc.id, { resultType: "complete" });
  } catch (error) {
    console.error("task request failed:", rpc.method, error instanceof Error ? error.name : "unknown");
    return fail(rpc.id, INTERNAL_ERROR, "The report service is not answering right now. Try again in a moment.");
  }
}

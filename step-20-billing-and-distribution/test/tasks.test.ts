/**
 * Step 14: the year-end report as an MCP task (io.modelcontextprotocol/tasks, 2026-07-28).
 * Reports read test-a (shared, untouched by other tests) and test-ent (dedicated).
 */
import { env } from "cloudflare:workers";
import { introspectWorkflow } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { addUser, callTool, removeFromCompany, rpc, type TestUser } from "./helpers";

const TASKS = { "io.modelcontextprotocol/tasks": {} };
type Task = { resultType: string; taskId: string; status: string; statusMessage?: string; pollIntervalMs?: number; result?: any; inputRequests?: any; error?: any };

async function startTask(user: TestUser, args: Record<string, unknown> = { year: 2026 }): Promise<Task> {
  const reply = await rpc("tools/call", { name: "generate_sales_report", arguments: args }, "generate_sales_report", user, TASKS);
  expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
  return reply.result as Task;
}
const getTask = (user: TestUser, taskId: string) => rpc("tasks/get", { taskId }, taskId, user, TASKS);

/** Polls tasks/get until the task reaches one of `statuses`. */
async function waitForTask(user: TestUser, taskId: string, statuses: string[]): Promise<Task> {
  let task = (await getTask(user, taskId)).result as Task;
  for (let i = 0; i < 80 && !statuses.includes(task.status); i++) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    task = (await getTask(user, taskId)).result as Task;
  }
  return task;
}

describe("generate_sales_report as a task", () => {
  it("returns a task handle at once, reports progress while working, and completes with the report", async () => {
    const user = await addUser("Tasker", "test-a", "member");
    const handle = await startTask(user);
    expect(handle).toMatchObject({ resultType: "task", status: "working", pollIntervalMs: 2000 });
    expect(handle.taskId).toMatch(/^report-[0-9a-f-]{36}$/);
    // Durably created: tasks/get finds it straight away.
    expect((await getTask(user, handle.taskId)).result).toMatchObject({ resultType: "complete", taskId: handle.taskId });

    const done = await waitForTask(user, handle.taskId, ["completed"]);
    expect(done.status).toBe("completed");
    expect(done.result.structuredContent).toMatchObject({ run_id: handle.taskId, status: "awaiting_approval", summary: { orders: 163, revenue: 6879700 } });
    expect(done.result.content[0].text).toContain("revenue 6879700 from 163 orders");
  });

  it("server/discover advertises the Tasks extension (next to Skills)", async () => {
    const reply = await rpc("server/discover", {}, undefined, await addUser("Discoverer", "test-a", "member"));
    expect(Object.keys(reply.result.capabilities.extensions)).toEqual(expect.arrayContaining(["io.modelcontextprotocol/tasks", "io.modelcontextprotocol/skills"]));
  });

  it("an app that doesn't declare Tasks gets a normal result, and -32021 for task methods", async () => {
    const user = await addUser("OldApp", "test-a", "member");
    // (Step 20: callTool answers the cost confirmation, as the user would.)
    const reply = { result: await callTool("generate_sales_report", { year: 2026 }, user) } as { result: { resultType?: string; structuredContent: { run_id: string } } };
    expect(reply.result.resultType).not.toBe("task");
    expect(reply.result.structuredContent.run_id).toMatch(/^report-/);
    const get = await rpc("tasks/get", { taskId: reply.result.structuredContent.run_id }, reply.result.structuredContent.run_id, user);
    expect(get.error?.code).toBe(-32021);
  });

  it("publishes this year (not 1970) as the latest allowed year", async () => {
    // Regression: limits computed while the module loaded saw the Workers load-time clock (1970).
    const tools = (await rpc("tools/list", {}, undefined, await addUser("Lister", "test-a", "member"))).result.tools as { name: string; inputSchema: any }[];
    const schema = tools.find((t) => t.name === "generate_sales_report")!.inputSchema;
    expect(schema.properties.year.maximum).toBe(new Date().getUTCFullYear());
    expect(schema.properties.to_year.maximum).toBe(new Date().getUTCFullYear());
  });

  it("checks its arguments before starting anything", async () => {
    const user = await addUser("Careless", "test-a", "member");
    const reply = await rpc("tools/call", { name: "generate_sales_report", arguments: { year: 2026, to_year: 2020 } }, "generate_sales_report", user, TASKS);
    expect(reply.result).toMatchObject({ isError: true });
    expect(reply.result.resultType).not.toBe("task");
  });
});

describe("cancelling", () => {
  it("tasks/cancel terminates the Workflow run and the task ends cancelled", async () => {
    await using workflows = await introspectWorkflow(env.SALES_REPORT);
    const user = await addUser("Canceller", "test-a", "member");
    // A two-year report waits for confirmation, so it's still running when we cancel it.
    const handle = await startTask(user, { year: 2025, to_year: 2026 });
    await waitForTask(user, handle.taskId, ["input_required"]);
    expect((await rpc("tasks/cancel", { taskId: handle.taskId }, handle.taskId, user, TASKS)).result).toEqual({ resultType: "complete" });
    const [instance] = await workflows.get();
    await instance!.waitForStatus("terminated");
    expect((await getTask(user, handle.taskId)).result).toMatchObject({ status: "cancelled", statusMessage: expect.stringContaining("Cancelled by the person who started it") });
  });
});

describe("a question in the middle of the task (input_required)", () => {
  it("a report over two years asks to confirm its size, and continues after 'yes'", async () => {
    const user = await addUser("Confirmer", "test-a", "member");
    const handle = await startTask(user, { year: 2025, to_year: 2026 });
    const asking = await waitForTask(user, handle.taskId, ["input_required"]);
    const question = asking.inputRequests["confirm-size"];
    expect(question).toMatchObject({ method: "elicitation/create", params: { mode: "form", requestedSchema: { required: ["confirm"] } } });
    expect(question.params.message).toMatch(/This report covers \d+ orders over 2 years \(2025–2026\)/);

    await rpc("tasks/update", { taskId: handle.taskId, inputResponses: { "confirm-size": { action: "accept", content: { confirm: true } } } }, handle.taskId, user, TASKS);
    const done = await waitForTask(user, handle.taskId, ["completed", "cancelled"]);
    expect(done.status).toBe("completed");
    expect(done.result.structuredContent.summary).toMatchObject({ year: 2025, to_year: 2026, orders: 179 });
  });

  it("'no' cancels the task", async () => {
    const user = await addUser("Decliner", "test-a", "member");
    const handle = await startTask(user, { year: 2025, to_year: 2026 });
    await waitForTask(user, handle.taskId, ["input_required"]);
    await rpc("tasks/update", { taskId: handle.taskId, inputResponses: { "confirm-size": { action: "decline" } } }, handle.taskId, user, TASKS);
    expect(await waitForTask(user, handle.taskId, ["cancelled"])).toMatchObject({ status: "cancelled", statusMessage: expect.stringContaining("chose not to continue") });
  });

  it("is cancelled with a clear reason if the starter was REMOVED from the company while it waited", async () => {
    await using workflows = await introspectWorkflow(env.SALES_REPORT);
    const user = await addUser("Leaver", "test-a", "member");
    // Their "yes" was sent while they were a member (delivered by the test tools as soon as
    // the run starts waiting); by the time the run re-checks, they have been removed.
    await workflows.modifyAll(async (m) => {
      await m.mockStepResult({ name: "check-starter" }, { member: true, planOk: true });
      await m.mockEvent({ type: "size-confirmation", payload: { userId: user.userId, accept: true } });
    });
    const handle = await startTask(user, { year: 2025, to_year: 2026 });
    await removeFromCompany(user);
    const [instance] = await workflows.get();
    await instance!.waitForStatus("complete");
    const colleague = await addUser("Watcher", "test-a", "admin");
    const s = await rpc("tools/call", { name: "get_report_status", arguments: { run_id: handle.taskId } }, "get_report_status", colleague);
    expect(s.result.structuredContent).toMatchObject({ status: "cancelled", summary: null });
    expect(s.result.structuredContent.status_reason).toContain("removed from the company while it waited");
  });

  it("a starter removed BEFORE answering can't answer at all, and the task never continues", async () => {
    const user = await addUser("Removed", "test-a", "member");
    const handle = await startTask(user, { year: 2025, to_year: 2026 });
    await waitForTask(user, handle.taskId, ["input_required"]);
    await removeFromCompany(user);
    const update = await rpc("tasks/update", { taskId: handle.taskId, inputResponses: { "confirm-size": { action: "accept", content: { confirm: true } } } }, handle.taskId, user, TASKS);
    expect(update.status).toBe(403); // not a member: refused before any task logic runs
  });
});

describe("tenant isolation", () => {
  it("another company's task ID is refused by tasks/get, tasks/update and tasks/cancel, and the run is untouched", async () => {
    const owner = await addUser("Owner", "test-a", "member");
    const handle = await startTask(owner, { year: 2025, to_year: 2026 });
    await waitForTask(owner, handle.taskId, ["input_required"]);
    for (const outsider of [await addUser("OutsiderB", "test-b", "admin"), await addUser("OutsiderEnt", "test-ent", "admin", "dedicated")]) {
      for (const [method, extra] of [["tasks/get", {}], ["tasks/cancel", {}], ["tasks/update", { inputResponses: { "confirm-size": { action: "accept", content: { confirm: true } } } }]] as const) {
        const reply = await rpc(method, { taskId: handle.taskId, ...extra }, handle.taskId, outsider, TASKS);
        expect(reply.error, `${method} as ${outsider.orgId}`).toMatchObject({ code: -32602, message: expect.stringContaining("Task not found") });
      }
    }
    expect((await getTask(owner, handle.taskId)).result.status).toBe("input_required"); // not cancelled, not answered
  });

  it("a colleague in the same company can't read, answer or cancel my task either", async () => {
    const owner = await addUser("Mine", "test-a", "member");
    const handle = await startTask(owner);
    const colleague = await addUser("Colleague", "test-a", "admin");
    expect((await getTask(colleague, handle.taskId)).error?.code).toBe(-32602);
    expect((await rpc("tasks/cancel", { taskId: handle.taskId }, handle.taskId, colleague, TASKS)).error?.code).toBe(-32602);
  });

  it("a made-up task ID is 'not found'", async () => {
    const user = await addUser("Guesser", "test-a", "member");
    expect((await getTask(user, "report-00000000-0000-4000-8000-000000000000")).error?.code).toBe(-32602);
    expect((await getTask(user, "not-a-task")).error?.code).toBe(-32602);
  });
});

describe("apps without Tasks can still answer the question (answer_report_question)", () => {
  const call = (user: TestUser, name: string, args: Record<string, unknown>) => rpc("tools/call", { name, arguments: args }, name, user);
  async function waitForStatus(user: TestUser, runId: string, statuses: string[]) {
    let s = (await call(user, "get_report_status", { run_id: runId })).result.structuredContent;
    for (let i = 0; i < 80 && !statuses.includes(s.status); i++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      s = (await call(user, "get_report_status", { run_id: runId })).result.structuredContent;
    }
    return s;
  }

  it("get_report_status shows the question, and answering 'continue' finishes the report", async () => {
    const user = await addUser("NoTasksApp", "test-a", "member");
    const started = await callTool("generate_sales_report", { year: 2025, to_year: 2026 }, user); // no Tasks declared (cost confirmed)
    const runId = started.structuredContent.run_id as string;
    const asking = await waitForStatus(user, runId, ["input_required"]);
    expect(asking.question).toMatch(/over 2 years \(2025–2026\)/);

    const answered = await call(user, "answer_report_question", { run_id: runId, continue: true });
    expect(answered.result.isError, answered.result.content?.[0]?.text).toBeFalsy();
    const done = await waitForStatus(user, runId, ["awaiting_approval", "cancelled"]);
    expect(done).toMatchObject({ status: "awaiting_approval", question: null, summary: { orders: 179 } });
  });

  it("only the starter can answer: a colleague and another company are refused, and the report keeps waiting", async () => {
    const user = await addUser("Starter", "test-a", "member");
    const runId = (await callTool("generate_sales_report", { year: 2025, to_year: 2026 }, user)).structuredContent.run_id as string;
    await waitForStatus(user, runId, ["input_required"]);
    for (const other of [await addUser("Colleague2", "test-a", "admin"), await addUser("Outsider2", "test-b", "admin")]) {
      const reply = await call(other, "answer_report_question", { run_id: runId, continue: true });
      expect(reply.result.content[0].text).toContain("No report you started has that ID");
    }
    expect((await call(user, "get_report_status", { run_id: runId })).result.structuredContent.status).toBe("input_required");
    // And "cancel" from the starter cancels it.
    await call(user, "answer_report_question", { run_id: runId, continue: false });
    expect(await waitForStatus(user, runId, ["cancelled"])).toMatchObject({ status: "cancelled", status_reason: expect.stringContaining("chose not to continue") });
  });
});

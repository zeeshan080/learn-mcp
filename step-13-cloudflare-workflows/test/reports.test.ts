/**
 * Step 13: the year-end sales report Workflow. Cloudflare's Workflow test tools let us skip
 * the wait, fake an approval event, force a step to fail and force the wait to time out.
 * Reports read test-a (shared, untouched) and test-ent (dedicated).
 */
import { env } from "cloudflare:workers";
import { introspectWorkflow } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { addUser, callTool, removeFromCompany, setRole, type TestUser } from "./helpers";

type Status = { status: string; current_step: string; workflow_status: string; status_reason: string | null; summary: Record<string, any> | null };

async function reportStatus(user: TestUser, runId: string): Promise<Status> {
  const reply = await callTool("get_report_status", { run_id: runId }, user);
  expect(reply.isError, reply.content[0]?.text).toBeFalsy();
  return reply.structuredContent as Status;
}

/** Polls until the report reaches one of `statuses` (the run works in the background). */
async function waitFor(user: TestUser, runId: string, statuses: string[]): Promise<Status> {
  let s = await reportStatus(user, runId);
  for (let i = 0; i < 60 && !statuses.includes(s.status); i++) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    s = await reportStatus(user, runId);
  }
  return s;
}

async function start(user: TestUser, year = 2026): Promise<string> {
  const reply = await callTool("start_sales_report", { year }, user);
  expect(reply.isError, reply.content[0]?.text).toBeFalsy();
  return reply.structuredContent.run_id as string;
}

describe("the report run", () => {
  it("builds the report in named steps, waits for approval, and publishes when an admin approves", async () => {
    await using workflows = await introspectWorkflow(env.SALES_REPORT);
    const starter = await addUser("Analyst", "test-a", "member");
    const admin = await addUser("Boss", "test-a", "admin");
    const runId = await start(starter);

    const waiting = await waitFor(starter, runId, ["awaiting_approval"]);
    // Hibernating until the event. (The live service calls this "waiting"; the local test runtime says "running".)
    expect(waiting.status).toBe("awaiting_approval");
    expect(["waiting", "running"]).toContain(waiting.workflow_status);
    // test-a holds the demo data: its 2026 orders, built page by page (179 orders = 2 pages of 100).
    expect(waiting.summary).toMatchObject({ year: 2026, orders: 163, revenue: 6879700 });
    expect(waiting.summary!.by_month).toHaveLength(11);
    expect(waiting.summary!.top_customers[0]).toMatchObject({ customer: expect.any(String) });
    const [instance] = await workflows.get();
    expect(await instance!.waitForStepResult({ name: "read-orders-page-2" })).toMatchObject({ next: null });

    // A member can't approve; an admin can.
    expect((await callTool("approve_report", { run_id: runId }, starter)).content[0]?.text).toContain("403 Forbidden");
    expect((await callTool("approve_report", { run_id: runId }, admin)).isError).toBeFalsy();
    await instance!.waitForStatus("complete");
    expect(await reportStatus(starter, runId)).toMatchObject({ status: "published", current_step: "published" });
  });

  it("a step that fails is retried on its own, and the run still finishes", async () => {
    await using workflows = await introspectWorkflow(env.SALES_REPORT);
    await workflows.modifyAll(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read-orders-page-1" }, new Error("database not answering"), 2);
    });
    const starter = await addUser("Retry", "test-a", "member");
    const runId = await start(starter);
    expect(await waitFor(starter, runId, ["awaiting_approval", "failed"])).toMatchObject({ status: "awaiting_approval" });
    expect((await reportStatus(starter, runId)).summary).toMatchObject({ orders: 163 });
  });

  it("expires if nobody approves in time", async () => {
    await using workflows = await introspectWorkflow(env.SALES_REPORT);
    await workflows.modifyAll((m) => m.forceEventTimeout({ name: "wait-for-approval" }));
    const starter = await addUser("Waiting", "test-a", "member");
    const runId = await start(starter);
    const s = await waitFor(starter, runId, ["expired"]);
    expect(s.status).toBe("expired");
    expect(s.status_reason).toContain("Nobody approved it");
  });

  it("a dedicated company's report reads its own database", async () => {
    const starter = await addUser("EntAnalyst", "test-ent", "member", "dedicated");
    const runId = await start(starter);
    const s = await waitFor(starter, runId, ["awaiting_approval"]);
    expect(s.summary).toMatchObject({ year: 2026 });
    expect(s.summary!.orders).toBeGreaterThan(0);
  });
});

describe("authority is re-checked right before publishing", () => {
  it("refuses to publish if the STARTER was removed from the company after approval was asked", async () => {
    await using workflows = await introspectWorkflow(env.SALES_REPORT);
    const starter = await addUser("Gone", "test-a", "member");
    const admin = await addUser("Approver", "test-a", "admin");
    const runId = await start(starter);
    await waitFor(starter, runId, ["awaiting_approval"]);
    await removeFromCompany(starter);
    await callTool("approve_report", { run_id: runId }, admin);
    const [instance] = await workflows.get();
    await instance!.waitForStatus("complete");
    const s = await reportStatus(admin, runId);
    expect(s.status).toBe("refused");
    expect(s.status_reason).toContain("started this report is no longer a member");
  });

  it("refuses to publish if the APPROVER was demoted between approving and publishing", async () => {
    await using workflows = await introspectWorkflow(env.SALES_REPORT);
    const starter = await addUser("Hopeful", "test-a", "member");
    const approver = await addUser("SoonDemoted", "test-a", "admin");
    // The approval event as it was sent while they were still an admin...
    await workflows.modifyAll((m) => m.mockEvent({ type: "approval", payload: { approverId: approver.userId } }));
    // ...but by the time the publish step runs, they are a member.
    await setRole(approver, "member");
    const runId = await start(starter);
    const [instance] = await workflows.get();
    await instance!.waitForStatus("complete");
    const s = await reportStatus(starter, runId);
    expect(s.status).toBe("refused");
    expect(s.status_reason).toContain("approved this report is no longer a company admin");
  });
});

describe("tenant isolation", () => {
  it("another company can't check or approve a run, even with its exact ID", async () => {
    const starter = await addUser("Owner", "test-a", "member");
    const runId = await start(starter);
    const otherAdmin = await addUser("Outsider", "test-b", "admin");
    expect((await callTool("get_report_status", { run_id: runId }, otherAdmin)).content[0]?.text).toContain("No report run of your company");
    expect((await callTool("approve_report", { run_id: runId }, otherAdmin)).content[0]?.text).toContain("No report run of your company");
    const entAdmin = await addUser("EntOutsider", "test-ent", "admin", "dedicated");
    expect((await callTool("get_report_status", { run_id: runId }, entAdmin)).content[0]?.text).toContain("No report run of your company");
  });

  it("no report tool accepts a company or user ID", async () => {
    const user = await addUser("Sneaky", "test-a", "admin");
    expect((await callTool("start_sales_report", { year: 2026, org_id: "test-b" }, user)).isError).toBe(true);
    expect((await callTool("get_report_status", { run_id: "report-00000000-0000-4000-8000-000000000000", org_id: "test-b" }, user)).isError).toBe(true);
  });
});

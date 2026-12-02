/**
 * Step 11: the UserState Durable Object, the draft order tools and the write rate limit.
 * Writes use test-w (the shared "writes" company, reset before every run).
 */
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { tenantObjectName } from "../src/tenant";
import { DRAFT_MAX_AGE_MS, userState, WRITE_LIMIT, type UserState } from "../src/user-state";
import { addUser, callTool, removeFromCompany, rpc, type TestUser } from "./helpers";

const text = (reply: { content: { text?: string }[] }) => reply.content[0]?.text ?? "";

describe("each user's object is named from the verified company and user", () => {
  it("the same user ID in two companies gets two different objects, and never shares a draft", async () => {
    const inA = await addUser("Twin", "test-w", "member");
    await addUser("Neighbour", "test-b", "member"); // makes sure company test-b exists
    // The very same person is also a member of test-b.
    await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, 'test-b', ?, 'member', ?)")
      .bind(crypto.randomUUID(), inA.userId, Date.now()).run();
    const inB: TestUser = { userId: inA.userId, orgId: "test-b" };

    expect(tenantObjectName(inA)).toBe(`org:test-w:user:${inA.userId}`);
    expect(env.USER_STATE.idFromName(tenantObjectName(inA)).toString()).not.toBe(env.USER_STATE.idFromName(tenantObjectName(inB)).toString());

    await callTool("add_to_draft", { customer: "Karachi Foods", items: [{ product: "Saffron 1g", quantity: 2 }] }, inA);
    expect((await callTool("view_draft", {}, inA)).structuredContent.items).toEqual([{ product: "Saffron 1g", quantity: 2 }]);
    expect((await callTool("view_draft", {}, inB)).structuredContent.items).toEqual([]);
  });

  it("no draft tool accepts a company, user or object name as input", async () => {
    const user = await addUser("Sneaky", "test-w", "member");
    for (const extra of [{ org_id: "test-a" }, { user_id: "someone" }, { object: "org:test-a:user:x" }]) {
      expect((await callTool("add_to_draft", { customer: "Karachi Foods", ...extra }, user)).isError).toBe(true);
      expect((await callTool("view_draft", extra, user)).isError).toBe(true);
    }
  });

  it("a colleague in the same company can't see my draft", async () => {
    const me = await addUser("Mine", "test-w", "member");
    await callTool("add_to_draft", { customer: "Quetta Wholesale" }, me);
    expect((await callTool("view_draft", {}, await addUser("Colleague", "test-w", "member"))).structuredContent.customer).toBeNull();
  });

  it("a removed person can't reach their draft any more", async () => {
    const leaver = await addUser("Leaver", "test-w", "member");
    await callTool("add_to_draft", { customer: "Karachi Foods" }, leaver);
    await removeFromCompany(leaver);
    const reply = await rpc("tools/call", { name: "view_draft", arguments: {} }, "view_draft", leaver);
    expect(JSON.stringify(reply)).toMatch(/403|not a member/i);
  });
});

describe("building and submitting a draft", () => {
  it("builds over several calls with exact names, then submit_draft places one order and clears the draft", async () => {
    const rep = await addUser("Builder", "test-w", "member");
    await callTool("add_to_draft", { customer: "karachi foods" }, rep);
    await callTool("add_to_draft", { items: [{ product: "saffron 1g", quantity: 2 }, { product: "Basmati Rice 5kg", quantity: 1 }] }, rep);
    await callTool("add_to_draft", { items: [{ product: "Saffron 1g", quantity: 3 }], remove: ["Basmati Rice 5kg"] }, rep);
    const draft = (await callTool("view_draft", {}, rep)).structuredContent;
    expect(draft).toMatchObject({ customer: "Karachi Foods", items: [{ product: "Saffron 1g", quantity: 5 }] });

    const placed = await callTool("submit_draft", {}, rep);
    expect(placed.isError, text(placed)).toBeFalsy();
    expect(placed.structuredContent).toMatchObject({ customer: "Karachi Foods", lines: [{ product: "Saffron 1g", quantity: 5 }] });
    expect((await callTool("view_draft", {}, rep)).structuredContent.items).toEqual([]);
  });

  it("rejects unknown customers and products when they're added, with the company's own lists", async () => {
    const rep = await addUser("Typo", "test-w", "member");
    expect(text(await callTool("add_to_draft", { customer: "Nobody Ltd" }, rep))).toContain("Your customers are");
    expect(text(await callTool("add_to_draft", { items: [{ product: "Gold Bar", quantity: 1 }] }, rep))).toContain("Your products are");
    expect((await callTool("view_draft", {}, rep)).structuredContent.items).toEqual([]);
  });

  it("two submits at once place exactly one order", async () => {
    const rep = await addUser("Clicker", "test-w", "member");
    await callTool("add_to_draft", { customer: "Quetta Wholesale", items: [{ product: "Saffron 1g", quantity: 1 }] }, rep);
    const [first, second] = await Promise.all([callTool("submit_draft", {}, rep), callTool("submit_draft", {}, rep)]);
    expect([first, second].filter((r) => !r.isError)).toHaveLength(1);
    expect(text([first, second].find((r) => r.isError)!)).toMatch(/already being submitted|empty/);
  });

  it("if saving fails, the draft is kept and unlocked", async () => {
    const rep = await addUser("Unlucky", "test-w", "member");
    await callTool("add_to_draft", { customer: "Karachi Foods", items: [{ product: "Saffron 1g", quantity: 1 }] }, rep);
    // Simulate a product that disappeared after it was added: put a bad name straight into storage.
    await runInDurableObject(userState(env, rep), async (_instance: UserState, state) => {
      const stored = await state.storage.get<{ items: { product: string; quantity: number }[] }>("draft");
      await state.storage.put("draft", { ...stored, items: [{ product: "Discontinued Tea", quantity: 1 }] });
    });
    const failed = await callTool("submit_draft", {}, rep);
    expect(failed.isError).toBe(true);
    expect(text(failed)).toContain("Unknown product");
    // Still there, and not stuck behind the lock: it can be fixed and submitted.
    await callTool("add_to_draft", { remove: ["Discontinued Tea"], items: [{ product: "Saffron 1g", quantity: 1 }] }, rep);
    expect((await callTool("submit_draft", {}, rep)).isError).toBeFalsy();
  });

  it("the alarm clears a draft untouched for a day, and keeps a fresh one", async () => {
    const rep = await addUser("Sleeper", "test-w", "member");
    await callTool("add_to_draft", { customer: "Karachi Foods" }, rep);
    const stub = userState(env, rep);
    expect(await runDurableObjectAlarm(stub)).toBe(true); // fresh: kept
    expect((await callTool("view_draft", {}, rep)).structuredContent.customer).toBe("Karachi Foods");

    await runInDurableObject(stub, async (_instance: UserState, state) => {
      const stored = await state.storage.get<object>("draft");
      await state.storage.put("draft", { ...stored, updatedAt: Date.now() - DRAFT_MAX_AGE_MS - 1000 });
      await state.storage.setAlarm(Date.now() + 1000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await callTool("view_draft", {}, rep)).structuredContent.customer).toBeNull();
  });
});

describe("the write rate limit", () => {
  // Arguments that pass each write tool's input checks, so a refusal can only be the limit.
  const WRITE_CALLS: Record<string, Record<string, unknown>> = {
    create_order: { customer: "Karachi Foods", items: [{ product: "Saffron 1g", quantity: 1 }] },
    add_to_draft: { customer: "Karachi Foods" },
    clear_draft: {},
    submit_draft: {},
    add_policy_document: { document_id: "limit-test", title: "Limit test", text: "1. A rule." },
    update_company_settings: { currency: "PKR" },
    invite_member: { email: "limit@example.com", role: "member" },
    remove_member: { email: "limit@example.com" },
    update_company_playbook: { monthly_sales_target: 1 },
    start_sales_report: { year: 2025 },
    generate_sales_report: { year: 2025 },
    answer_report_question: { run_id: "report-00000000-0000-4000-8000-000000000000", continue: true },
    cancel_order: { order_ref: "SO-1001" },
    approve_report: { run_id: "report-00000000-0000-4000-8000-000000000000" },
    bulk_import_orders: { csv: "order_number,order_date,customer,product,quantity,unit_price\nX-1,2025-01-01,Karachi Foods,Saffron 1g,1,950" },
    upgrade_plan: { plan: "pro" }, // step 20
  };

  it(`allows ${WRITE_LIMIT} writes a minute, then refuses every write tool with when to retry, while reads still work`, async () => {
    const busy = await addUser("Busy", "test-w", "admin");
    // Fill this minute's window directly in the user's object, so the test doesn't depend on
    // how fast 20 tool calls run (on CI they can take over a minute, and the window slides).
    const stub = userState(env, busy);
    for (let i = 0; i < WRITE_LIMIT; i++) expect(await stub.takeWrite()).toMatchObject({ allowed: true });

    // Every tool that changes something must be limited, including any added later.
    const tools = (await rpc("tools/list", {}, undefined, busy)).result.tools as { name: string; annotations?: { readOnlyHint?: boolean } }[];
    const writeTools = tools.filter((t) => t.annotations?.readOnlyHint === false).map((t) => t.name).sort();
    expect(writeTools).toEqual(Object.keys(WRITE_CALLS).sort());
    for (const name of writeTools) {
      const reply = await callTool(name, WRITE_CALLS[name]!, busy);
      expect(reply.isError, name).toBe(true);
      expect(text(reply), name).toMatch(/^429 Too many changes.*Try again in \d+ seconds\.$/);
    }
    expect((await callTool("view_draft", {}, busy)).isError).toBeFalsy();
    expect((await callTool("list_orders", { limit: 1 }, busy)).isError).toBeFalsy();
  });

  it("is counted per user: one busy user doesn't block a colleague", async () => {
    const busy = await addUser("Hammer", "test-w", "member");
    for (let i = 0; i <= WRITE_LIMIT; i++) await callTool("clear_draft", {}, busy);
    expect(text(await callTool("clear_draft", {}, busy))).toContain("429");
    expect((await callTool("clear_draft", {}, await addUser("Calm", "test-w", "member"))).isError).toBeFalsy();
  });

  it("frees up again after the minute", async () => {
    const stub = userState(env, await addUser("Patient", "test-w", "member"));
    const start = Date.now();
    for (let i = 0; i < WRITE_LIMIT; i++) await stub.takeWrite(start);
    expect(await stub.takeWrite(start + 1000)).toMatchObject({ allowed: false, retryAfterSeconds: 59 });
    expect(await stub.takeWrite(start + 60_001)).toMatchObject({ allowed: true });
  });
});

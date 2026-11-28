import { describe, expect, it } from "vitest";
import { COMPARISON_NAMES, comparisonSql, QUESTION_NAMES, questionSql } from "../src/sales";
import { addUser, callTool, rpc } from "./helpers";

/*
 * These tests read the Neon dev branch (DATABASE_URL in .dev.vars), where migrations 0001
 * to 0004 loaded the demo company, whose org_id is 'demo'. The test auth database makes
 * "demo" a company and puts a test person in it, so tool calls act exactly as a real
 * signed-in member of that company would.
 */
const demoMember = () => addUser("Analyst", "demo", "member");

describe("sales tools, for the demo company", () => {
  it("lists the five clean tables with their keys", async () => {
    const result = await callTool("describe_schema", {}, await demoMember());
    expect(result.isError).toBeFalsy();
    const tables = result.structuredContent.tables;
    expect(tables.map((t: { table: string }) => t.table)).toEqual(["categories", "products", "customers", "orders", "order_items"]);
    const items = tables.find((t: { table: string }) => t.table === "order_items");
    expect(items.keys).toContain("primary key: PRIMARY KEY (org_id, order_id, line_no)");
  });

  it("answers every one of the ten questions without error", async () => {
    const member = await demoMember();
    for (const question of QUESTION_NAMES) {
      const result = await callTool("answer_business_question", { question }, member);
      expect(result.isError, question).toBeFalsy();
      expect(result.structuredContent.rows.length, question).toBeGreaterThan(0);
    }
  });

  it("gives the same total as the original spreadsheet, once its crammed cells are split", async () => {
    const result = await callTool("answer_business_question", { question: "average_order_value" }, await demoMember());
    expect(result.structuredContent.rows[0]).toMatchObject({ orders: 179, revenue: 7381920 });
  });

  it("filters by month", async () => {
    const result = await callTool("answer_business_question", { question: "monthly_revenue", month: "2026-10" }, await demoMember());
    expect(result.structuredContent.rows).toHaveLength(1);
    expect(result.structuredContent.rows[0].month).toBe("2026-10");
  });

  it("shows the spreadsheet's two cities for Lahore Traders, and the clean table's one", async () => {
    const result = await callTool("compare_designs", { comparison: "customer_cities" }, await demoMember());
    const find = (rows: { customer: string }[]) => rows.find((r) => r.customer === "Lahore Traders");
    expect(find(result.structuredContent.spreadsheet)).toMatchObject({ cities: ["Gujranwala", "Lahore"] });
    expect(find(result.structuredContent.normalized)).toMatchObject({ cities: ["Gujranwala"] });
  });

  it("rejects a question that isn't on the list, and a badly written month", async () => {
    const member = await demoMember();
    expect((await callTool("answer_business_question", { question: "drop_tables" }, member)).isError).toBe(true);
    expect((await callTool("answer_business_question", { question: "monthly_revenue", month: "Oct 2026" }, member)).isError).toBe(true);
  });
});

describe("tenant isolation for sales data", () => {
  it("another company sees none of the demo company's sales, through any tool", async () => {
    const outsider = await addUser("Outsider", "org-empty", "admin");
    for (const question of QUESTION_NAMES) {
      const result = await callTool("answer_business_question", { question }, outsider);
      const rows = result.structuredContent.rows as Record<string, unknown>[];
      // Either no rows, or a single totals row with nothing in it.
      const hasData = rows.some((r) => (r.orders ?? r.units ?? r.revenue ?? 0) !== 0 && (r.orders ?? r.units ?? r.revenue) !== null);
      expect(hasData, question).toBe(false);
    }
    for (const comparison of COMPARISON_NAMES) {
      const result = await callTool("compare_designs", { comparison }, outsider);
      const rows = [...result.structuredContent.spreadsheet, ...result.structuredContent.normalized] as Record<string, unknown>[];
      expect(rows.filter((r) => Object.values(r).some((v) => v !== null && v !== 0)), comparison).toHaveLength(0);
    }
  });

  it("every query filters by the company parameter, and every join matches org_id", () => {
    const all = [...QUESTION_NAMES.map(questionSql), ...COMPARISON_NAMES.flatMap(comparisonSql)];
    for (const sql of all) {
      expect(sql).toMatch(/org_id = \$1/);
      for (const join of sql.match(/JOIN \w+(?: \w+)? ON [^\n]+/g) ?? []) expect(join).toMatch(/org_id/);
    }
  });

  it("no tool accepts a company or user ID as input", async () => {
    const { result } = await rpc("tools/list", {}, undefined, await addUser("Lister", "org-list", "admin"));
    for (const tool of result.tools as { name: string; inputSchema?: { properties?: Record<string, unknown> } }[]) {
      const inputs = Object.keys(tool.inputSchema?.properties ?? {});
      expect(inputs.filter((name) => /org|company|tenant|user/i.test(name)), tool.name).toEqual([]);
    }
  });
});

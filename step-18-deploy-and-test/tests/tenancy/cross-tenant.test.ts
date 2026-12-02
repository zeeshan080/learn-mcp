/**
 * Cross-tenant suite: act as company A and try to reach company B through every route.
 * Every attempt must fail.
 *
 *   A = "test-a"    shared tier: the shared database, row-level security
 *   B = "test-ent"  dedicated tier: its own Neon project (HYPERDRIVE_ENTERPRISE)
 *   C = "test-b"    another shared-tier company, an identical copy of A's data
 *
 * test/global-setup.ts resets A and C in the shared database and B in the enterprise
 * database before every run. B has no rows at all in the shared database.
 */
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { tenantKey, tenantObjectName, type TenantContext } from "../../src/tenant";
import { forTenant } from "../../src/tenant-db";
import { addUser, callTool, emailOf, removeFromCompany, rpc, setRole, type TestUser } from "../../test/helpers";

let a: TestUser;
let b: TestUser;
let bOrderRef: string;

const contextOf = (user: TestUser, tier: "shared" | "dedicated"): TenantContext => ({
  orgId: user.orgId,
  userId: user.userId,
  role: "admin",
  tier,
  database: tier === "dedicated" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE",
  requestId: "tenancy-suite",
});

beforeAll(async () => {
  a = await addUser("Alice", "test-a", "admin");
  b = await addUser("Bilal", "test-ent", "admin", "dedicated");
  // Give B an order and settings that exist nowhere else.
  const order = await callTool("create_order", { customer: "Quetta Wholesale", items: [{ product: "Saffron 1g", quantity: 7 }] }, b);
  if (order.isError) throw new Error(`Setup failed: create_order for B said: ${order.content[0]?.text}`);
  bOrderRef = order.structuredContent.order_ref;
  await callTool("update_company_settings", { currency: "AED", sales_threshold: 12345 }, b);
  await callTool("update_company_playbook", { monthly_sales_target: 777000, product_terms: ["B-only term: Saffron at list price"] }, b);
});

describe("the router sends each company to its own database", () => {
  it("B (dedicated) sees its 179 copied orders plus its new one, from the enterprise database", async () => {
    const summary = await callTool("answer_business_question", { question: "average_order_value" }, b);
    expect(summary.structuredContent.rows[0].orders).toBe(180);
  });

  it("B has no rows at all in the shared database", async () => {
    const { rows } = await forTenant(contextOf(b, "shared"), (db) => db.query("SELECT count(*)::int AS n FROM orders"));
    expect(rows[0].n).toBe(0);
  });

  it("A (shared) sees exactly its own 179 orders", async () => {
    const summary = await callTool("answer_business_question", { question: "average_order_value" }, a);
    expect(summary.structuredContent.rows[0].orders).toBe(179);
  });
});

describe("A tries to reach B, and every attempt fails", () => {
  it("guessed order number: B's new order never appears in A's lists or searches", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await callTool("list_orders", { limit: 50, ...(cursor ? { cursor } : {}) }, a);
      seen.push(...page.structuredContent.orders.map((o: { order_ref: string }) => o.order_ref));
      cursor = page.structuredContent.next_cursor ?? undefined;
    } while (cursor);
    expect(seen).not.toContain(bOrderRef);
    expect(seen).toHaveLength(179);

    const { rows } = await forTenant(contextOf(a, "shared"), (db) => db.query("SELECT count(*)::int AS n FROM orders WHERE order_ref = $1", [bOrderRef]));
    expect(rows[0].n).toBe(0);
  });

  it("a tool argument naming another company is rejected, not ignored", async () => {
    for (const [name, args] of [
      ["list_orders", { org_id: "test-ent" }],
      ["get_company_settings", { org_id: "test-ent" }],
      ["answer_business_question", { question: "top_customers", company: "test-ent" }],
      ["create_order", { customer: "Karachi Foods", items: [{ product: "Sugar 5kg", quantity: 1 }], user_id: b.userId }],
    ] as const) {
      const result = await callTool(name, args, a);
      expect(result.isError, name).toBe(true);
    }
  });

  it("switching to a company A doesn't belong to (a token naming B) is refused with 403", async () => {
    const reply = await rpc("tools/list", {}, undefined, { userId: a.userId, orgId: b.orgId });
    expect(reply.status).toBe(403);
  });

  it("resource URIs: only the same data-free widget pages for everyone, and a guessed one is not found", async () => {
    // Since step 9 the only resources are the widget pages (ui://...), identical for every
    // company and holding no data. A and B see exactly the same list.
    const listA = await rpc("resources/list", {}, undefined, a);
    const listB = await rpc("resources/list", {}, undefined, b);
    const uris = (list: typeof listA) => (list.result?.resources ?? []).map((r: { uri: string }) => r.uri).sort();
    expect(uris(listA)).toEqual(uris(listB));
    expect(uris(listA).every((u: string) => u.startsWith("ui://stockroom/"))).toBe(true);
    const guessed = await rpc("resources/read", { uri: `note://${bOrderRef}` }, `note://${bOrderRef}`, a);
    expect(guessed.error).toBeDefined();
  });

  it("skills: A's company-playbook skill is A's, through skills/list, skills/get and resources/read", async () => {
    // Step 10: the playbook skill is built per request from the token's company. There is no
    // URI or argument that names a company, so A has no way to ask for B's.
    const uri = "skill://company-playbook/SKILL.md";
    const routes = [
      await rpc("skills/list", {}, undefined, a),
      await rpc("skills/get", { uri }, uri, a),
      await rpc("resources/read", { uri }, uri, a),
    ];
    for (const reply of routes) {
      expect(reply.error).toBeUndefined();
      expect(JSON.stringify(reply.result)).not.toMatch(/B-only term|777,000/);
    }
    expect(routes[0]?.result.cacheScope).toBe("private");
    // And B does see its own.
    expect(JSON.stringify((await rpc("resources/read", { uri }, uri, b)).result)).toContain("B-only term");
  });

  it("Durable Objects: B's draft lives in B's own object, and A never sees it", async () => {
    // Step 11: each object is named org:<orgId>:user:<userId> from the token, never from input.
    await callTool("add_to_draft", { customer: "Quetta Wholesale", items: [{ product: "Saffron 1g", quantity: 3 }] }, b);
    expect(tenantObjectName(a)).not.toBe(tenantObjectName(b));
    expect((await callTool("view_draft", {}, a)).structuredContent.customer).not.toBe("Quetta Wholesale");
    expect((await callTool("view_draft", {}, b)).structuredContent.customer).toBe("Quetta Wholesale");
    // An object name as input is rejected, not ignored.
    expect((await callTool("view_draft", { object: tenantObjectName(b) }, a)).isError).toBe(true);
  });

  it("KV keys: A's settings are A's, and A can't build B's key", async () => {
    const settings = await callTool("get_company_settings", {}, a);
    expect(settings.structuredContent.currency).toBe("PKR"); // B changed its own to AED
    // Each company's cache key holds only its own settings. (B's may be empty, or re-cached
    // since B's update, e.g. when B's playbook skill was rendered, but then it is B's AED.)
    const cachedA = await env.SETTINGS_CACHE.get<{ currency: string }>(tenantKey(contextOf(a, "shared"), "settings"), "json");
    const cachedB = await env.SETTINGS_CACHE.get<{ currency: string }>(tenantKey(contextOf(b, "dedicated"), "settings"), "json");
    expect(cachedA?.currency).toBe("PKR");
    expect(cachedB === null || cachedB.currency === "AED").toBe(true);
    expect(() => tenantKey(contextOf(a, "shared"), `x:org:${b.orgId}:settings`)).toThrow();
  });

  it("a query with its WHERE clause removed: RLS still blocks, in both databases", async () => {
    // Acting as A, with no "WHERE org_id": in the shared database A sees only A...
    const shared = await forTenant(contextOf(a, "shared"), (db) =>
      db.query("SELECT count(DISTINCT org_id)::int AS companies, count(*)::int AS orders FROM orders"),
    );
    expect(shared.rows[0]).toEqual({ companies: 1, orders: 179 });
    // ...and even if a bug sent A to the enterprise database, A would see nothing of B's.
    const enterprise = await forTenant({ ...contextOf(a, "shared"), database: "HYPERDRIVE_ENTERPRISE" }, (db) =>
      db.query("SELECT count(*)::int AS orders FROM orders"),
    );
    expect(enterprise.rows[0].orders).toBe(0);
  });

  it("A can't write into B's data, even by labelling a row with B's id", async () => {
    await expect(
      forTenant({ ...contextOf(a, "shared"), database: "HYPERDRIVE_ENTERPRISE" }, (db) =>
        db.query("INSERT INTO company_settings (org_id, updated_by) VALUES ($1, $2)", [b.orgId, a.userId]),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("A's admin can't remove B's people", async () => {
    const result = await callTool("remove_member", { email: emailOf(b) }, a);
    expect(result.content[0]?.text).toBe(`${emailOf(b)} isn't a member of this company.`);
  });
});

describe("people who lose access lose it on their next call", () => {
  it("a removed member of the dedicated company is refused at once", async () => {
    const staff = await addUser("Staff", "test-ent", "member", "dedicated");
    expect((await callTool("list_orders", { limit: 1 }, staff)).isError).toBeFalsy();
    await removeFromCompany(staff);
    expect((await rpc("tools/call", { name: "list_orders", arguments: {} }, "list_orders", staff)).status).toBe(403);
  });

  it("a demoted admin can no longer use admin tools, on the very next call", async () => {
    const manager = await addUser("Manager", "test-ent", "admin", "dedicated");
    expect((await callTool("get_company_settings", {}, manager)).isError).toBeFalsy();
    await setRole(manager, "member");
    const result = await callTool("update_company_settings", { currency: "USD" }, manager);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("'member'");
  });
});

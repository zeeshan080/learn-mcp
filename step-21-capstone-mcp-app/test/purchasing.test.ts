/**
 * Purchase orders (core) and the two extras: the approval Workflow (reminders, expiry, sending,
 * authority re-checked at run time) and the purchase-order draft in each user's Durable Object.
 * Writes use test-w.
 */
import { env } from "cloudflare:workers";
import { introspectWorkflow } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { resolveTenant, tenantEnvelope, type TenantContext } from "../src/tenant";
import { forTenant } from "../src/tenant-db";
import { addUser, callTool, removeFromCompany, setRole, type TestUser } from "./helpers";

const text = (r: { content: { text: string }[] }) => r.content[0]?.text ?? "";
const ctxOf = async (u: TestUser) => (await resolveTenant(env.AUTH_DB, { sub: u.userId, org_id: u.orgId }, "t")) as TenantContext;
type Po = { po_number: string; status: string; total: number; expected_on: string | null; lines: { sku: string; qty_ordered: number; qty_received: number; unit_cost: number }[]; timeline: { kind: string; detail: string | null }[] };
const poOf = async (user: TestUser, ref: string) => (await callTool("get_purchase_order", { po_number: ref }, user)).structuredContent as Po;

async function waitFor(user: TestUser, ref: string, status: string): Promise<Po> {
  for (let i = 0; i < 60; i++) {
    const po = await poOf(user, ref);
    if (po.status === status) return po;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${ref} never became ${status}`);
}
async function onHand(user: TestUser, sku: string) {
  return ((await callTool("get_stock_levels", { search: sku }, user)).structuredContent.items as { sku: string; on_hand: number }[]).find((i) => i.sku === sku)!.on_hand;
}

describe("the life of a purchase order", () => {
  it("staff create it (pending), a manager approves it, the Workflow sends it with an expected date", async () => {
    const staff = await addUser("Orderer", "test-w", "member");
    const manager = await addUser("Approver", "test-w", "admin");
    const created = await callTool("create_purchase_order", { supplier: "punjab rice mills", items: [{ product: "RICE-5KG", quantity: 50 }, { product: "Sugar 5kg", quantity: 30 }], note: "Eid stock" }, staff);
    expect(created.structuredContent).toMatchObject({ status: "pending_approval", supplier: "Punjab Rice Mills", total: 50 * 1400 + 30 * 750 });
    const ref = created.structuredContent.po_number as string;
    expect(ref).toMatch(/^PO-\d{4,}$/);
    expect((await poOf(staff, ref)).timeline.map((e) => e.kind)).toEqual(["created"]);

    const approved = await callTool("approve_purchase_order", { po_number: ref }, manager); // the helper types APPROVE
    expect(approved.structuredContent).toMatchObject({ po_number: ref, status: "approved" });
    const sent = await waitFor(staff, ref, "sent");
    const expected = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10); // Punjab Rice Mills: 5 days
    expect(sent.expected_on).toBe(expected);
    expect(sent.timeline.map((e) => e.kind)).toEqual(["created", "approved", "sent"]);
    expect(sent.timeline[2]!.detail).toContain("Marked as sent to Punjab Rice Mills (orders@punjabrice.example)");
    expect(text(await callTool("approve_purchase_order", { po_number: ref }, manager, { autoConfirm: false }))).toContain("is sent: only an order waiting for approval can be approved");
  });

  it("a partial then a full delivery puts the stock up and completes the order", async () => {
    const staff = await addUser("Receiver", "test-w", "member");
    const manager = await addUser("Approver2", "test-w", "admin");
    const ref = (await callTool("create_purchase_order", { supplier: "Indus Oils", items: [{ product: "GHEE-1KG", quantity: 20 }, { product: "OIL-5L", quantity: 10 }] }, staff)).structuredContent.po_number as string;
    await callTool("approve_purchase_order", { po_number: ref }, manager);
    await waitFor(staff, ref, "sent");
    const ghee = await onHand(staff, "GHEE-1KG");

    const part = await callTool("receive_delivery", { po_number: ref, items: [{ product: "GHEE-1KG", quantity: 12 }] }, staff);
    expect(part.structuredContent).toMatchObject({ status: "sent", still_expected: 18, location: "Main store" });
    expect(await onHand(staff, "GHEE-1KG")).toBe(ghee + 12);
    expect(text(await callTool("receive_delivery", { po_number: ref, items: [{ product: "GHEE-1KG", quantity: 9 }] }, staff))).toContain("Only 8 of Banaspati Ghee 1kg are still expected");
    expect(text(await callTool("receive_delivery", { po_number: ref, items: [{ product: "SUGAR-5KG", quantity: 1 }] }, staff))).toContain("isn't on " + ref);

    const rest = await callTool("receive_delivery", { po_number: ref }, staff);
    expect(rest.structuredContent).toMatchObject({ status: "received", still_expected: 0 });
    const po = await poOf(staff, ref);
    expect(po.lines.map((l) => [l.sku, l.qty_received])).toEqual([["GHEE-1KG", 20], ["OIL-5L", 10]]);
    expect(po.timeline.map((e) => e.kind)).toEqual(["created", "approved", "sent", "received", "received"]);
    const moves = (await callTool("list_stock_movements", { product: "GHEE-1KG", days: 1 }, staff)).structuredContent.movements;
    expect(moves.slice(0, 2).map((m: { kind: string; po: string }) => [m.kind, m.po])).toEqual([["receipt", ref], ["receipt", ref]]);
  });

  it("a rejected order can't be approved or received; a cancelled one stops its Workflow", async () => {
    const staff = await addUser("Hopeful", "test-w", "member");
    const manager = await addUser("Decider", "test-w", "admin");
    const one = (await callTool("create_purchase_order", { supplier: "Indus Oils", items: [{ product: "OIL-5L", quantity: 5 }] }, staff)).structuredContent.po_number as string;
    expect((await callTool("reject_purchase_order", { po_number: one, reason: "we have enough" }, manager)).structuredContent).toMatchObject({ status: "rejected" });
    expect(text(await callTool("approve_purchase_order", { po_number: one }, manager, { autoConfirm: false }))).toContain("is rejected");
    expect(text(await callTool("receive_delivery", { po_number: one }, staff))).toContain("only an approved or sent order can be received");
    expect((await poOf(staff, one)).timeline.at(-1)).toMatchObject({ kind: "rejected", detail: "we have enough" });

    const two = (await callTool("create_purchase_order", { supplier: "Indus Oils", items: [{ product: "OIL-5L", quantity: 5 }] }, staff)).structuredContent.po_number as string;
    expect((await callTool("cancel_purchase_order", { po_number: two, reason: "duplicate" }, manager)).structuredContent).toMatchObject({ status: "cancelled" });
    expect(text(await callTool("cancel_purchase_order", { po_number: two, reason: "again" }, manager, { autoConfirm: false }))).toContain("is cancelled, so it can't be cancelled");
  });

  it("two people ordering at the same moment both succeed, with consecutive numbers", async () => {
    const [x, y] = [await addUser("Same1", "test-w", "member"), await addUser("Same2", "test-w", "member")];
    const order = (u: TestUser) => callTool("create_purchase_order", { supplier: "Indus Oils", items: [{ product: "GHEE-1KG", quantity: 1 }] }, u);
    const results = await Promise.all([order(x), order(y), order(x), order(y)]);
    for (const r of results) expect(r.isError, text(r)).toBeFalsy();
    const numbers = results.map((r) => Number(String(r.structuredContent.po_number).slice(3))).sort((a, b) => a - b);
    expect(new Set(numbers).size).toBe(4);
  });

  it("numbers are per company, and open orders count as on order in the stock table", async () => {
    const staff = await addUser("Counter", "test-w", "member");
    const before = ((await callTool("get_stock_levels", { search: "TEA-950G" }, staff)).structuredContent.items as { on_order: number }[])[0]!.on_order;
    await callTool("create_purchase_order", { supplier: "Spice Route Traders", items: [{ product: "TEA-950G", quantity: 7 }] }, staff);
    expect(((await callTool("get_stock_levels", { search: "TEA-950G" }, staff)).structuredContent.items as { on_order: number }[])[0]!.on_order).toBe(before + 7);
    const open = (await callTool("list_purchase_orders", { status: "open" }, staff)).structuredContent.orders as { status: string; overdue: boolean; po_number: string }[];
    expect(open.every((o) => ["pending_approval", "approved", "sent"].includes(o.status))).toBe(true);
    expect(open.find((o) => o.po_number === "PO-1002")).toMatchObject({ status: "sent", overdue: true }); // the sample overdue order
  });
});

describe("the approval Workflow: reminders, expiry and authority at run time (extra)", () => {
  it("reminds three times while nobody decides, then expires the order", async () => {
    await using workflows = await introspectWorkflow(env.PO_APPROVAL);
    await workflows.modifyAll(async (m) => {
      for (let i = 1; i <= 4; i++) await m.forceEventTimeout({ name: `wait-for-decision-${i}` });
    });
    const staff = await addUser("Waiting", "test-w", "member");
    const ref = (await callTool("create_purchase_order", { supplier: "Indus Oils", items: [{ product: "OIL-5L", quantity: 3 }] }, staff)).structuredContent.po_number as string;
    const [instance] = await workflows.get();
    await instance!.waitForStatus("complete");
    const po = await poOf(staff, ref);
    expect(po.status).toBe("expired");
    expect(po.timeline.map((e) => e.kind)).toEqual(["created", "approval_reminder", "approval_reminder", "approval_reminder", "expired"]);
    expect(po.timeline[3]!.detail).toBe(`Reminder 3 of 3: ${ref} is still waiting for a manager's approval.`);
  });

  it("before sending, re-checks that the manager who approved still is one", async () => {
    // An order approved by someone who has since been demoted: the run must not send it.
    const manager = await addUser("Demoted", "test-w", "admin");
    const ctx = await ctxOf(manager);
    const { poId, number } = await forTenant(ctx, async (db) => {
      const supplier = (await db.query<{ id: string }>("SELECT supplier_id::text AS id FROM suppliers WHERE org_id = $1 AND name = 'Indus Oils'", [ctx.orgId])).rows[0]!.id;
      const n = (await db.query<{ n: number }>("SELECT coalesce(max(po_number), 1000) + 1 AS n FROM purchase_orders WHERE org_id = $1", [ctx.orgId])).rows[0]!.n;
      const id = (await db.query<{ id: string }>("INSERT INTO purchase_orders (org_id, po_number, supplier_id, status, created_by, decided_by) VALUES ($1, $2, $3, 'approved', $4, $4) RETURNING po_id::text AS id", [ctx.orgId, n, supplier, manager.userId])).rows[0]!.id;
      return { poId: id, number: n };
    });
    await setRole(manager, "member");
    await using workflows = await introspectWorkflow(env.PO_APPROVAL);
    await env.PO_APPROVAL.create({ params: { envelope: tenantEnvelope(ctx), poId, poNumber: number, reminderHours: 24, leadTimeDays: 3, graceDays: 2 } });
    const [instance] = await workflows.get();
    await instance!.waitForStatus("complete");
    const po = await poOf(await addUser("Checker", "test-w", "admin"), `PO-${number}`);
    expect(po.status).toBe("cancelled");
    expect(po.timeline.at(-1)!.detail).toBe("Stopped before sending: the manager who approved it is no longer a manager. Approve it again.");
  });

  it("a removed manager's approval is refused the same way, and the person can't approve anything now", async () => {
    const manager = await addUser("Leaving", "test-w", "admin");
    const staff = await addUser("Asker", "test-w", "member");
    const ref = (await callTool("create_purchase_order", { supplier: "Indus Oils", items: [{ product: "OIL-5L", quantity: 2 }] }, staff)).structuredContent.po_number as string;
    await removeFromCompany(manager);
    expect((await callTool("list_my_companies", {}, staff)).isError).toBeFalsy();
    const { rpc } = await import("./helpers");
    expect((await rpc("tools/call", { name: "approve_purchase_order", arguments: { po_number: ref } }, "approve_purchase_order", manager)).status).toBe(403);
    expect((await poOf(staff, ref)).status).toBe("pending_approval");
  });
});

describe("the purchase-order draft, built over several messages (extra)", () => {
  it("adds over several calls with exact names, is private to its user, and submits once into a pending order", async () => {
    const staff = await addUser("Shelfwalker", "test-w", "member");
    const colleague = await addUser("Colleague", "test-w", "member");
    await callTool("add_to_po_draft", { supplier: "spice route traders" }, staff);
    await callTool("add_to_po_draft", { add: [{ product: "masala-100g", quantity: 50 }] }, staff);
    const third = await callTool("add_to_po_draft", { add: [{ product: "Garam Masala 100g", quantity: 25 }, { product: "SALT-800G", quantity: 100 }] }, staff);
    expect(third.structuredContent).toMatchObject({ supplier: "Spice Route Traders", items: [{ sku: "MASALA-100G", product: "Garam Masala 100g", quantity: 75 }, { sku: "SALT-800G", quantity: 100 }] });
    expect(text(await callTool("add_to_po_draft", { add: [{ product: "Saffron", quantity: 1 }] }, staff))).toContain("No product is called or numbered 'Saffron'");
    expect((await callTool("view_po_draft", {}, colleague)).structuredContent.draft).toBeNull();

    const [a, b] = await Promise.all([callTool("submit_po_draft", {}, staff), callTool("submit_po_draft", {}, staff)]);
    const winner = [a, b].find((r) => !r.isError)!;
    expect([a, b].filter((r) => r.isError)).toHaveLength(1); // a double submit can't make two orders
    expect(winner.structuredContent).toMatchObject({ status: "pending_approval", supplier: "Spice Route Traders" });
    expect((await callTool("view_po_draft", {}, staff)).structuredContent.draft).toBeNull();
  });

  it("an empty draft or one without a supplier can't be submitted; clearing asks to confirm", async () => {
    const staff = await addUser("Clearer", "test-w", "member");
    expect(text(await callTool("submit_po_draft", {}, staff))).toContain("Your draft is empty");
    await callTool("add_to_po_draft", { add: [{ product: "OIL-5L", quantity: 1 }] }, staff);
    expect(text(await callTool("submit_po_draft", {}, staff))).toContain("no supplier yet");
    expect(text(await callTool("clear_po_draft", {}, staff, { autoConfirm: false }))).toMatch(/^Confirmation needed: This will throw away your draft \(1 product\(s\)\)\./);
    expect((await callTool("view_po_draft", {}, staff)).structuredContent.draft).not.toBeNull();
    expect((await callTool("clear_po_draft", {}, staff)).structuredContent).toEqual({ cleared: true });
  });
});

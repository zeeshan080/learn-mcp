/**
 * Step 20: plans, usage and Stripe. These must pass before the step is done:
 *   - the plan and units are checked by the server on every call, per company;
 *   - a member (not an admin) can't upgrade;
 *   - a webhook for company A's Checkout session can't change company B's plan, whatever its metadata says;
 *   - the same event twice changes the plan once; an older event after a newer one changes nothing;
 *   - twenty calls at once can't pass the limit;
 *   - a cancellation stops queued work at its next run-time check.
 * Stripe itself is never called: stripeTransport is replaced with a fake.
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { forBilling, readUpgradeToken, stripeTransport, thisMonth, upgradeLink, verifyStripeSignature } from "../src/billing";
import worker from "../src/index";
import { processImportBatch, startImport } from "../src/imports";
import { resolveTenant, type TenantContext } from "../src/tenant";
import { companyState, PLAN_CACHE_MS } from "../src/user-state";
import { addUser, callTool, rpc, type TestUser } from "./helpers";

const BASE = "http://localhost:8787";
const newOrg = (label: string) => `org-bill-${label}-${crypto.randomUUID().slice(0, 8)}`;
const text = (r: { content: { text: string }[] }) => r.content[0]?.text ?? "";

// ---- A fake Stripe: records calls, answers like the real API ----
let stripeCalls: { method: string; url: string; body: string }[] = [];
const realFetch = stripeTransport.fetch;
beforeEach(() => {
  stripeCalls = [];
  stripeTransport.fetch = async (input, init) => {
    const url = String(input);
    stripeCalls.push({ method: init?.method ?? "GET", url, body: String(init?.body ?? "") });
    if (url.includes("/v1/prices")) return Response.json({ data: [{ id: url.includes("team") ? "price_team" : "price_pro" }] });
    if (url.endsWith("/v1/checkout/sessions")) {
      const id = `cs_test_${crypto.randomUUID().replace(/-/g, "")}`;
      return Response.json({ id, url: `https://checkout.stripe.com/c/pay/${id}` });
    }
    return Response.json({ error: { message: "not faked" } }, { status: 400 });
  };
});
afterEach(() => {
  stripeTransport.fetch = realFetch;
});

/** Signs an event like Stripe does (Stripe-Signature: t=..., v1=HMAC of "t.body"). */
async function sendWebhook(event: Record<string, unknown>, opts: { secret?: string; at?: number } = {}) {
  const body = JSON.stringify(event);
  const t = Math.floor((opts.at ?? Date.now()) / 1000);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(opts.secret ?? env.STRIPE_WEBHOOK_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${body}`)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return worker.fetch(new Request(`${BASE}/billing/webhook`, { method: "POST", headers: { "stripe-signature": `t=${t},v1=${mac}` }, body }));
}

let created = Math.floor(Date.now() / 1000);
const event = (type: string, object: Record<string, unknown>, at = ++created) => ({ id: `evt_${crypto.randomUUID().replace(/-/g, "")}`, type, created: at, data: { object } });
const completed = (sessionId: string, extra: Record<string, unknown> = {}) =>
  event("checkout.session.completed", { id: sessionId, mode: "subscription", payment_status: "paid", customer: "cus_test_1", subscription: `sub_${sessionId}`, livemode: false, ...extra });
const subscription = (type: "updated" | "deleted", subId: string, lookupKey: string, status = "active", at?: number) =>
  event(`customer.subscription.${type}`, { id: subId, status, livemode: false, items: { data: [{ price: { lookup_key: lookupKey }, current_period_end: created + 2_592_000 }] } }, at);

const ctxOf = async (u: TestUser) => (await resolveTenant(env.AUTH_DB, { sub: u.userId, org_id: u.orgId }, crypto.randomUUID())) as TenantContext;
const planOf = async (u: TestUser) => (await callTool("get_my_plan", {}, u)).structuredContent;

/** An admin on Free who goes through checkout: returns the recorded Checkout session ID. */
async function checkoutAs(admin: TestUser, plan: "pro" | "team" = "pro") {
  const link = await upgradeLink(await ctxOf(admin), plan);
  const response = await worker.fetch(new Request(link));
  expect(response.status).toBe(303);
  const location = response.headers.get("location")!;
  expect(location).toMatch(/^https:\/\/checkout\.stripe\.com\//);
  return location.split("/").pop()!;
}

describe("the plan is checked by the server on every call", () => {
  it("a new company is on Free: 500 units a month, no reports or imports, and get_my_plan costs nothing", async () => {
    const admin = await addUser("FreeAdmin", newOrg("free"), "admin", "shared", "free");
    const first = await planOf(admin);
    expect(first.plan).toMatchObject({ id: "free", monthly_units: 500, features: [] });
    expect(first.usage.used).toBe(0);
    await callTool("get_company_settings", {}, admin);
    const second = await planOf(admin);
    expect(second.usage.used).toBe(1); // one unit for get_company_settings, none for get_my_plan
    expect(second.plans.map((p: { id: string; price_usd: number }) => [p.id, p.price_usd])).toEqual([["free", 0], ["pro", 29], ["team", 99]]);
    expect(Object.keys(second.upgrade_links)).toEqual(["pro", "team"]);
    for (const link of Object.values(second.upgrade_links) as string[]) expect(link).toMatch(/^http:\/\/localhost:8787\/billing\/checkout\?t=/);
  });

  it("refuses a feature the plan doesn't include, before anything starts, and charges nothing", async () => {
    const admin = await addUser("NoReports", newOrg("feature"), "admin", "shared", "free");
    const result = await callTool("start_sales_report", { year: 2026 }, admin, { autoConfirm: false });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/^402 Not included: the Free plan doesn't include year-end sales reports\. To upgrade to Pro, open this link .*\/billing\/checkout\?t=.* Nothing was done\.$/);
    expect((await planOf(admin)).usage.used).toBe(0);
  });

  it("at the limit: a clear, recoverable refusal; an admin gets a Stripe link, a member is told to ask an admin", async () => {
    const org = newOrg("limit");
    const admin = await addUser("LimitAdmin", org, "admin", "shared", "free");
    const member = await addUser("LimitMember", org, "member", "shared", "free");
    await companyState(env, { orgId: org }).setPlan({ plan_id: "free", name: "Free", monthly_units: 500, features: [], status: "active", version: 0 });
    await companyState(env, { orgId: org }).meter(thisMonth(), 499);
    expect((await callTool("get_company_settings", {}, admin)).isError).toBeFalsy(); // the 500th
    const refused = await callTool("get_company_settings", {}, admin);
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/^402 Plan limit reached: your company has used 500 of the 500 units in its Free plan this month\. The allowance resets on \d{4}-\d{2}-01\. To upgrade to Pro, open this link/);
    const asMember = await callTool("list_orders", {}, member);
    expect(text(asMember)).toContain('Ask a company admin to upgrade the plan (they can say "upgrade our plan").');
    expect(text(asMember)).not.toContain("/billing/checkout");
    // Seeing the plan still works at the limit.
    expect((await callTool("get_my_plan", {}, member)).isError).toBeFalsy();
  });

  it("twenty calls at once can't pass the limit: the company's object counts them one at a time", async () => {
    const org = newOrg("race");
    const admin = await addUser("Racer", org, "admin", "shared", "free");
    await companyState(env, { orgId: org }).setPlan({ plan_id: "free", name: "Free", monthly_units: 500, features: [], status: "active", version: 0 });
    await companyState(env, { orgId: org }).meter(thisMonth(), 490);
    const results = await Promise.all(Array.from({ length: 20 }, () => callTool("get_company_settings", {}, admin)));
    expect(results.filter((r) => !r.isError)).toHaveLength(10);
    expect(results.filter((r) => text(r).startsWith("402 Plan limit reached"))).toHaveLength(10);
    expect(await companyState(env, { orgId: org }).usage(thisMonth())).toBe(500);
  });

  it("the meter's copy of the plan expires after 10 minutes, so a change made in Neon reaches it", async () => {
    // Found in the step 20 manual test: the Free plan's limit was changed in the catalogue, but
    // a company's object kept its old copy until a Stripe event arrived.
    const org = newOrg("stale");
    const stub = companyState(env, { orgId: org });
    const t0 = Date.now();
    await stub.setPlan({ plan_id: "free", name: "Free", monthly_units: 10, features: [], status: "active", version: 0 }, t0);
    expect(await stub.getPlan(t0 + 9 * 60_000)).toMatchObject({ monthly_units: 10 });
    expect(await stub.getPlan(t0 + PLAN_CACHE_MS)).toBeNull(); // stale: the caller reloads Neon
    expect(await stub.meter(thisMonth(), 1, t0 + PLAN_CACHE_MS)).toEqual({ needsPlan: true });
    // A stale copy doesn't block a reload even if it came from a "newer" event.
    await stub.setPlan({ plan_id: "pro", name: "Pro", monthly_units: 5000, features: ["reports", "imports"], status: "active", version: 99 }, t0);
    await stub.setPlan({ plan_id: "free", name: "Free", monthly_units: 500, features: [], status: "active", version: 0 }, t0 + PLAN_CACHE_MS + 1);
    expect(await stub.getPlan(t0 + PLAN_CACHE_MS + 2)).toMatchObject({ plan_id: "free", monthly_units: 500 });
  });

  it("one company's usage never counts against another's", async () => {
    const full = await addUser("Full", newOrg("full"), "admin", "shared", "free");
    const other = await addUser("Other", newOrg("other"), "admin", "shared", "free");
    await companyState(env, { orgId: full.orgId }).setPlan({ plan_id: "free", name: "Free", monthly_units: 500, features: [], status: "active", version: 0 });
    await companyState(env, { orgId: full.orgId }).meter(thisMonth(), 500);
    expect(text(await callTool("list_orders", {}, full))).toMatch(/^402 Plan limit reached/);
    expect((await callTool("list_orders", {}, other)).isError).toBeFalsy();
    expect((await planOf(other)).usage.used).toBe(1);
  });

  it("a big job asks to confirm its cost first; asking costs nothing, confirming takes the units", async () => {
    const admin = await addUser("Spender", newOrg("spend"), "admin"); // Team
    const ask = await callTool("start_sales_report", { year: 2026 }, admin, { autoConfirm: false });
    expect(text(ask)).toMatch(/^Confirmation needed: This uses 50 of the 25,000 units left in your company's Team plan this month\. Type SPEND to confirm\./);
    expect((await planOf(admin)).usage.used).toBe(0);
    const done = await callTool("start_sales_report", { year: 2026 }, admin); // the helper types SPEND
    expect(done.isError).toBeFalsy();
    expect((await planOf(admin)).usage.used).toBe(50);
  });

  it("the dedicated-tier company's plan is kept with everyone else's, and works the same", async () => {
    const ent = await addUser("EntBilling", "test-ent", "member", "dedicated");
    const status = await planOf(ent);
    expect(status.plan.id).toBe("team");
    expect(status.upgrade_links).toBeNull(); // a member gets no links
  });
});

describe("upgrading: payment happens on Stripe's page, never in the chat", () => {
  it("a member can't upgrade: the tool refuses, and a link made out to them is refused when opened", async () => {
    const org = newOrg("member");
    await addUser("Owner", org, "admin", "shared", "free");
    const member = await addUser("Plain", org, "member", "shared", "free");
    const tool = await callTool("upgrade_plan", { plan: "pro" }, member);
    expect(text(tool)).toMatch(/^403 Forbidden: only company admins can upgrade the plan/);
    const forged = await worker.fetch(new Request(await upgradeLink(await ctxOf(member), "pro")));
    expect(forged.status).toBe(403);
    expect(stripeCalls).toHaveLength(0); // Stripe was never asked
  });

  it("an admin gets a URL-mode elicitation when the app supports it, and a plain link otherwise", async () => {
    const admin = await addUser("Upgrader", newOrg("upgrade"), "admin", "shared", "free");
    const withUrl = await rpc("tools/call", { name: "upgrade_plan", arguments: { plan: "team" } }, "upgrade_plan", admin, undefined, { capabilities: { elicitation: { url: {} } } });
    expect(withUrl.result.resultType).toBe("input_required");
    const request = Object.values(withUrl.result.inputRequests as Record<string, { method: string; params: { mode: string; url: string; message: string } }>)[0]!;
    expect(request.method).toBe("elicitation/create");
    expect(request.params.mode).toBe("url");
    expect(request.params.url).toMatch(/\/billing\/checkout\?t=/);
    expect(JSON.stringify(withUrl.result)).not.toMatch(/card number|cvc/i); // nothing asks for card details

    const plain = await callTool("upgrade_plan", { plan: "pro" }, admin);
    expect(plain.structuredContent).toMatchObject({ plan: "pro", expires_in_minutes: 30 });
    expect(text(plain)).toContain("Open this link in your browser");
    // Nothing has changed yet: only Stripe's webhook changes the plan.
    expect((await planOf(admin)).plan.id).toBe("free");
  });

  it("the link starts a Checkout recorded against THIS company, and expires", async () => {
    const admin = await addUser("Linker", newOrg("link"), "admin", "shared", "free");
    const session = await checkoutAs(admin, "team");
    const recorded = await forBilling(admin.orgId, (db) => db.query<{ org_id: string; plan_id: string }>("SELECT org_id, plan_id FROM billing_checkouts WHERE session_id = $1", [session]));
    expect(recorded.rows).toEqual([{ org_id: admin.orgId, plan_id: "team" }]);
    expect(stripeCalls.find((c) => c.url.endsWith("/checkout/sessions"))?.body).toContain("mode=subscription");

    const old = await upgradeLink(await ctxOf(admin), "pro", Date.now() - 31 * 60_000);
    expect(await readUpgradeToken(new URL(old).searchParams.get("t")!)).toBe("expired");
    expect((await worker.fetch(new Request(old))).status).toBe(410);
    const tampered = old.replace(/t=([^.]+)/, (_m, body: string) => `t=${body.slice(0, -2)}AA`);
    expect((await worker.fetch(new Request(tampered))).status).toBe(400);
  });
});

describe("Stripe's webhook is the only way a plan changes", () => {
  it("refuses a bad signature, an old one and a live-mode event", async () => {
    const e = completed("cs_test_nobody");
    expect((await sendWebhook(e, { secret: "whsec_wrong" })).status).toBe(400);
    expect((await sendWebhook(e, { at: Date.now() - 10 * 60_000 })).status).toBe(400);
    expect((await sendWebhook(completed("cs_test_live", { livemode: true }))).status).toBe(400);
    expect(await verifyStripeSignature(null, "{}", "whsec_x")).toBe(false);
  });

  it("a payment moves the company to the plan it asked for", async () => {
    const admin = await addUser("Payer", newOrg("pay"), "admin", "shared", "free");
    const session = await checkoutAs(admin, "pro");
    expect((await sendWebhook(completed(session))).status).toBe(200);
    const after = await planOf(admin);
    expect(after.plan).toMatchObject({ id: "pro", monthly_units: 5000, features: ["reports", "imports"] });
    // The meter took the new plan at once (the webhook updated the company's object too).
    expect((await callTool("start_sales_report", { year: 2026 }, admin, { autoConfirm: false })).content[0]!.text).toMatch(/^Confirmation needed/);
  });

  it("a session recorded against company A can't change company B's plan, even if its metadata names B", async () => {
    const a = await addUser("CompanyA", newOrg("a"), "admin", "shared", "free");
    const b = await addUser("CompanyB", newOrg("b"), "admin", "shared", "free");
    const session = await checkoutAs(a, "team");
    const response = await sendWebhook(completed(session, { metadata: { org_id: b.orgId }, client_reference_id: b.orgId }));
    expect(response.status).toBe(200);
    expect((await planOf(a)).plan.id).toBe("team");
    expect((await planOf(b)).plan.id).toBe("free");
    // A session that isn't ours at all changes nothing.
    expect((await sendWebhook(completed("cs_test_made_up", { metadata: { org_id: b.orgId } }))).status).toBe(200);
    expect((await planOf(b)).plan.id).toBe("free");
  });

  it("the same event delivered twice changes the plan once", async () => {
    const admin = await addUser("Twice", newOrg("twice"), "admin", "shared", "free");
    const session = await checkoutAs(admin, "pro");
    const paid = completed(session);
    await sendWebhook(paid);
    await sendWebhook(subscription("deleted", `sub_${session}`, "stockroom_pro_monthly", "canceled")); // cancelled later
    expect((await planOf(admin)).plan.id).toBe("free");
    expect((await sendWebhook(paid)).status).toBe(200); // Stripe retries the old payment event
    expect((await planOf(admin)).plan.id).toBe("free"); // ...and it changes nothing
    const rows = await forBilling(admin.orgId, (db) => db.query<{ n: number }>("SELECT count(*)::int AS n FROM stripe_events WHERE event_id = $1", [paid.id]));
    expect(rows.rows[0]!.n).toBe(1);
  });

  it("an older event arriving after a newer one doesn't undo it", async () => {
    const admin = await addUser("Order", newOrg("order"), "admin", "shared", "free");
    const session = await checkoutAs(admin, "pro");
    await sendWebhook(completed(session));
    const sub = `sub_${session}`;
    const newer = subscription("updated", sub, "stockroom_team_monthly", "active", created + 20);
    const older = subscription("updated", sub, "stockroom_pro_monthly", "active", created + 10);
    created += 30;
    await sendWebhook(newer);
    await sendWebhook(older);
    expect((await planOf(admin)).plan.id).toBe("team");
    const outcome = await forBilling(admin.orgId, (db) => db.query<{ outcome: string }>("SELECT outcome FROM stripe_events WHERE event_id = $1", [older.id]));
    expect(outcome.rows[0]!.outcome).toBe("ignored_older");
  });

  it("a cancellation stops queued work at its next run-time check", async () => {
    const admin = await addUser("Canceller", newOrg("cancel"), "admin", "shared", "free");
    const session = await checkoutAs(admin, "pro");
    await sendWebhook(completed(session));
    expect((await planOf(admin)).plan.id).toBe("pro");

    // An import is queued while the company is on Pro...
    const csv = ["order_number,order_date,customer,product,quantity,unit_price", "Q-1,2025-03-01,Karachi Foods,Saffron 1g,1,900"].join("\n");
    const sent: unknown[] = [];
    const started = await startImport(await ctxOf(admin), csv, async (messages) => void sent.push(...messages.map((m) => m.body)));
    // ...then the subscription is cancelled before the batch runs.
    await sendWebhook(subscription("deleted", `sub_${session}`, "stockroom_pro_monthly", "canceled"));
    expect(await processImportBatch(sent[0])).toBe("refused");
    const status = (await callTool("get_import_status", { import_id: started.import_id }, admin)).structuredContent.imports[0];
    expect(status).toMatchObject({ status: "refused", status_reason: "Stopped: the company's plan no longer includes imports (it changed after this import started).", orders_created: 0 });
  });
});

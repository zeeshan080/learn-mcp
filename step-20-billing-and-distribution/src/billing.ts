/**
 * Plans, usage and Stripe (step 20). Stripe runs in TEST MODE only: the server refuses a live key.
 *
 * Who decides what (book lessons 17.9 and 20.15):
 *   - The SERVER decides, on every tool call, whether this company's plan allows it
 *     (meterCall, called from the wrapper around every tool in src/security.ts). The model, the
 *     chat app and the widgets only ever SHOW the plan; none of them can change it.
 *   - PAYMENT happens on Stripe's own Checkout page, reached by a link that opens outside the
 *     chat. No card detail ever passes through the chat, a tool or a widget.
 *   - The PLAN changes only when Stripe's signed webhook says a payment went through or a
 *     subscription changed. The webhook finds the company from OUR record of the Checkout
 *     session (billing_checkouts), never from Stripe metadata or anything a client sent.
 *
 * Usage is counted in units, per company per calendar month, in the company's Durable Object
 * (org:<orgId>), which takes calls one at a time so concurrent calls can't pass the limit.
 */
import { env } from "cloudflare:workers";
import { withDb, type Db } from "./db";
import { resolveTenant, type TenantContext } from "./tenant";
import { companyState, type MeteredPlan } from "./user-state";

// ---- 1. Plans, units and features ----

export type PlanId = MeteredPlan["plan_id"];
export const PAID_PLANS = ["pro", "team"] as const;
export type Feature = "reports" | "imports";

/** Which tools need a paid feature. Checked when the tool is called AND when queued work runs. */
const FEATURE_OF: Record<string, Feature> = {
  generate_sales_report: "reports",
  start_sales_report: "reports",
  bulk_import_orders: "imports",
};
const FEATURE_NAME: Record<Feature, string> = { reports: "year-end sales reports", imports: "bulk order imports" };

/** Tools that never cost a unit: seeing your plan and upgrading must always work. */
const FREE_TOOLS = new Set(["get_my_plan", "upgrade_plan"]);
/** A report reads a whole year (or more) of orders: it costs this many units per year covered. */
export const REPORT_UNITS_PER_YEAR = 50;
/** Above this many units, the tool asks the user to confirm the cost first (form elicitation). */
export const CONFIRM_ABOVE_UNITS = 20;

/** How many units a call costs: 1 per call, more for the heavy ones. */
export function unitsFor(tool: string, args: Record<string, unknown>): number {
  if (FREE_TOOLS.has(tool)) return 0;
  if (tool === "generate_sales_report" || tool === "start_sales_report") {
    const year = Number(args.year);
    const toYear = Number(args.to_year ?? args.year);
    return REPORT_UNITS_PER_YEAR * Math.max(1, Number.isFinite(toYear - year) ? toYear - year + 1 : 1);
  }
  if (tool === "bulk_import_orders") {
    const rows = typeof args.csv === "string" ? Math.max(0, args.csv.trim().split("\n").length - 1) : 0;
    return Math.max(5, Math.ceil(rows / 10)); // 1 unit per 10 rows, at least 5
  }
  return 1;
}

export const thisMonth = (now = new Date()) => now.toISOString().slice(0, 7);
export function resetsOn(now = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
}

// ---- 2. Where billing data lives ----

/**
 * Billing rows are Stockroom's own records about its customers, so they live in the SHARED
 * database for every company (dedicated tier included), under row-level security for the
 * company set in this transaction, exactly like forTenant.
 */
export async function forBilling<T>(orgId: string, work: (db: Db) => Promise<T>): Promise<T> {
  return withDb("HYPERDRIVE", async (db) => {
    await db.query("BEGIN");
    try {
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await work(db);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}

interface PlanRow { plan_id: PlanId; name: string; monthly_units: number; price_cents: number; features: string[] }

export async function planCatalogue(db: Db): Promise<PlanRow[]> {
  return (await db.query<PlanRow>("SELECT plan_id, name, monthly_units, price_cents, features FROM plans ORDER BY position")).rows;
}

/** The company's plan from Neon (the source of truth). No row means the free plan. */
export async function loadPlan(orgId: string): Promise<MeteredPlan> {
  return forBilling(orgId, async (db) => {
    const { rows } = await db.query<PlanRow & { status: MeteredPlan["status"] | null; last_event_created: string | null }>(
      `SELECT p.plan_id, p.name, p.monthly_units, p.price_cents, p.features, cp.status, cp.last_event_created::text
         FROM plans p LEFT JOIN company_plans cp ON cp.org_id = $1
        WHERE p.plan_id = coalesce(cp.plan_id, 'free')`,
      [orgId],
    );
    const row = rows[0]!;
    return { plan_id: row.plan_id, name: row.name, monthly_units: row.monthly_units, features: row.features, status: row.status ?? "active", version: Number(row.last_event_created ?? 0) };
  });
}

/** The plan the meter uses: the company object's copy, loaded from Neon the first time. */
export async function companyPlan(orgId: string): Promise<MeteredPlan> {
  const stub = companyState(env, { orgId });
  const cached = await stub.getPlan();
  if (cached) return cached;
  const plan = await loadPlan(orgId);
  await stub.setPlan(plan);
  return plan;
}

/** For queued work (imports, reports): does the company's plan, NOW, still include this? */
export async function planIncludes(orgId: string, feature: Feature): Promise<boolean> {
  return (await companyPlan(orgId)).features.includes(feature);
}

// ---- 3. The check on every tool call ----

export type MeterOutcome = { ok: true; units: number; month: string; plan: MeteredPlan; used: number } | { ok: false; result: { content: { type: "text"; text: string }[]; isError: true } };

const refusal = (text: string): MeterOutcome => ({ ok: false, result: { content: [{ type: "text", text }], isError: true } });

/**
 * Called before EVERY tool runs. Refuses (402, recoverable, with what to do next) when the plan
 * lacks the tool's feature or this month's units are used up; otherwise takes the units.
 * The wrapper gives them back if the call then fails or only asks for a confirmation.
 */
export async function meterCall(ctx: TenantContext, tool: string, args: Record<string, unknown>): Promise<MeterOutcome> {
  const units = unitsFor(tool, args);
  const month = thisMonth();
  const stub = companyState(env, { orgId: ctx.orgId });
  let result = await stub.meter(month, 0);
  if (result.needsPlan) {
    await stub.setPlan(await loadPlan(ctx.orgId));
    result = await stub.meter(month, 0);
  }
  if (result.needsPlan) throw new Error("plan not cached");
  const plan = result.plan;

  const feature = FEATURE_OF[tool];
  if (feature && !plan.features.includes(feature)) {
    return refusal(`402 Not included: the ${plan.name} plan doesn't include ${FEATURE_NAME[feature]}. ${await nextStep(ctx, "Pro")} Nothing was done.`);
  }
  if (units === 0) return { ok: true, units: 0, month, plan, used: result.used };

  const taken = await stub.meter(month, units);
  if (taken.needsPlan) throw new Error("plan not cached");
  if (!taken.allowed) {
    const left = Math.max(0, plan.monthly_units - taken.used);
    return refusal(
      `402 Plan limit reached: your company has used ${taken.used.toLocaleString("en-US")} of the ${plan.monthly_units.toLocaleString("en-US")} units in its ${plan.name} plan this month` +
        `${left ? ` (${left} left; this needs ${units})` : ""}. The allowance resets on ${resetsOn()}. ${await nextStep(ctx, plan.plan_id === "free" ? "Pro" : "Team")} Nothing was done.`,
    );
  }
  return { ok: true, units, month, plan, used: taken.used };
}

export async function refundUnits(ctx: Pick<TenantContext, "orgId">, month: string, units: number): Promise<void> {
  if (units > 0) await companyState(env, { orgId: ctx.orgId }).refund(month, units);
}

/** What the person can do about a limit: an admin gets a link that opens Stripe outside the chat. */
async function nextStep(ctx: TenantContext, suggest: "Pro" | "Team"): Promise<string> {
  if (ctx.role !== "admin") return "Ask a company admin to upgrade the plan (they can say \"upgrade our plan\").";
  const planId = suggest.toLowerCase() as PlanId;
  return `To upgrade to ${suggest}, open this link in your browser (Stripe test mode, outside the chat): ${await upgradeLink(ctx, planId)}`;
}

// ---- 4. Signed links: upgrading happens on a web page, never in the chat ----

/**
 * A short-lived link that starts a Checkout for ONE company and ONE plan, sealed with HMAC.
 * Opening it re-checks that the person is still an admin of that company. It can only START a
 * checkout; the plan still changes only when Stripe's webhook confirms a payment.
 */
const LINK_MINUTES = 30;
type LinkPayload = { o: string; u: string; p: PlanId; e: number };

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

async function linkKey(): Promise<CryptoKey> {
  // A separate purpose string, so a billing link can never be mistaken for a confirmation token.
  const material = new TextEncoder().encode(`stockroom-billing-link-v1\u0000${env.CONFIRM_HMAC_KEY}`);
  return crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", material), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function upgradeLink(ctx: Pick<TenantContext, "orgId" | "userId">, plan: PlanId, now = Date.now()): Promise<string> {
  const payload = new TextEncoder().encode(JSON.stringify({ o: ctx.orgId, u: ctx.userId, p: plan, e: Math.floor(now / 1000) + LINK_MINUTES * 60 } satisfies LinkPayload));
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await linkKey(), payload));
  return `${env.BETTER_AUTH_URL}/billing/checkout?t=${b64url(payload)}.${b64url(mac)}`;
}

export async function readUpgradeToken(token: string, now = Date.now()): Promise<LinkPayload | "expired" | null> {
  const [body, mac] = token.split(".");
  if (!body || !mac) return null;
  try {
    const payload = fromB64url(body);
    if (!(await crypto.subtle.verify("HMAC", await linkKey(), fromB64url(mac), payload))) return null;
    const data = JSON.parse(new TextDecoder().decode(payload)) as LinkPayload;
    if (!PAID_PLANS.includes(data.p as (typeof PAID_PLANS)[number])) return null;
    return data.e * 1000 < now ? "expired" : data;
  } catch {
    return null;
  }
}

// ---- 5. Stripe's API (test mode only) ----

/** Swappable in tests, so they never reach Stripe. */
export const stripeTransport = { fetch: (input: RequestInfo, init?: RequestInit) => fetch(input, init) };

export function stripeKey(): string {
  const key = String(env.STRIPE_SECRET_KEY ?? "");
  // Test mode only: a live key (sk_live_ / rk_live_) is refused, so a mistake can't take real money.
  if (!/^(sk|rk)_test_/.test(key)) throw new BillingError("Billing isn't set up: this server only accepts a Stripe TEST key.");
  return key;
}

export class BillingError extends Error {}

/** Stripe's API takes form-encoded bodies with bracketed keys (line_items[0][price]=...). */
function form(params: Record<string, string | number | undefined>): string {
  return Object.entries(params).filter(([, v]) => v !== undefined).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join("&");
}

async function stripe<T>(method: "GET" | "POST", path: string, params: Record<string, string | number | undefined> = {}): Promise<T> {
  const body = form(params);
  const response = await stripeTransport.fetch(`https://api.stripe.com/v1/${path}${method === "GET" && body ? `?${body}` : ""}`, {
    method,
    headers: { authorization: `Bearer ${stripeKey()}`, "content-type": "application/x-www-form-urlencoded", "stripe-version": "2025-03-31.basil" },
    body: method === "POST" ? body : undefined,
  });
  const json = (await response.json()) as T & { error?: { message?: string } };
  if (!response.ok) throw new BillingError(`Stripe answered ${response.status}: ${json.error?.message ?? "unknown error"}`);
  return json;
}

export const lookupKey = (plan: PlanId) => `stockroom_${plan}_monthly`;

/** Creates a Checkout session for this company and plan, and records it against the company. */
export async function createCheckout(ctx: Pick<TenantContext, "orgId" | "userId">, plan: PlanId): Promise<string> {
  const prices = await stripe<{ data: { id: string }[] }>("GET", "prices", { "lookup_keys[]": lookupKey(plan), active: "true" });
  const price = prices.data[0]?.id;
  if (!price) throw new BillingError(`Billing isn't set up: no Stripe price with lookup key ${lookupKey(plan)} (run npm run stripe:setup).`);
  const existing = await forBilling(ctx.orgId, (db) => db.query<{ stripe_customer_id: string | null }>("SELECT stripe_customer_id FROM company_plans WHERE org_id = $1", [ctx.orgId]));
  const session = await stripe<{ id: string; url: string }>("POST", "checkout/sessions", {
    mode: "subscription",
    "line_items[0][price]": price,
    "line_items[0][quantity]": 1,
    success_url: `${env.BETTER_AUTH_URL}/billing/done`,
    cancel_url: `${env.BETTER_AUTH_URL}/billing/cancelled`,
    customer: existing.rows[0]?.stripe_customer_id ?? undefined,
    // For people reading Stripe's dashboard only. The webhook never trusts these: it looks the
    // session up in billing_checkouts instead.
    client_reference_id: ctx.orgId,
    "metadata[org_id]": ctx.orgId,
  });
  await forBilling(ctx.orgId, (db) =>
    db.query("INSERT INTO billing_checkouts (session_id, org_id, plan_id, created_by) VALUES ($1, $2, $3, $4)", [session.id, ctx.orgId, plan, ctx.userId]),
  );
  return session.url;
}

/** GET /billing/checkout?t=<signed link>: re-checks the admin, starts Checkout, redirects to Stripe. */
export async function checkoutResponse(url: URL, requestId: string): Promise<Response> {
  const data = await readUpgradeToken(url.searchParams.get("t") ?? "");
  if (data === "expired") return page("This link has expired", `Upgrade links last ${LINK_MINUTES} minutes. Ask again in the chat ("upgrade our plan") for a new one.`, 410);
  if (!data) return page("This link isn't valid", "Ask again in the chat for a new upgrade link.", 400);
  // Authority NOW, from the database: still a member, still an admin, of THIS company.
  const ctx = await resolveTenant(env.AUTH_DB, { sub: data.u, org_id: data.o }, requestId);
  if (!ctx || ctx.role !== "admin") return page("Only a company admin can upgrade", "Ask an admin of your company to upgrade the plan.", 403);
  try {
    return Response.redirect(await createCheckout(ctx, data.p), 303);
  } catch (error) {
    console.error("checkout failed:", error instanceof Error ? error.name : "unknown");
    return page("Checkout couldn't start", error instanceof BillingError ? error.message : "Stripe didn't answer. Try the link again in a minute.", 502);
  }
}

function page(title: string, message: string, status = 200): Response {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>` +
      `<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;line-height:1.5}</style></head>` +
      `<body><h1>${esc(title)}</h1><p>${esc(message)}</p></body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
  );
}

export const donePage = () => page("Payment received", "Thank you. Stripe is confirming your payment; your new plan is active within a minute. You can close this tab and go back to the chat (ask \"what's my plan?\").");
export const cancelledPage = () => page("Checkout cancelled", "Nothing was charged and your plan hasn't changed. You can close this tab.");

// ---- 6. Stripe's webhook: the only way a plan changes ----

const SIGNATURE_TOLERANCE_SECONDS = 300;

/** Stripe-Signature: t=<seconds>,v1=<hex HMAC-SHA256 of "t.body"> (with the endpoint's secret). */
export async function verifyStripeSignature(header: string | null, body: string, secret: string, now = Date.now()): Promise<boolean> {
  if (!header || !secret) return false;
  const parts = header.split(",").map((p) => p.split("=") as [string, string]);
  const t = Number(parts.find(([k]) => k === "t")?.[1]);
  const signatures = parts.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!Number.isFinite(t) || !signatures.length || Math.abs(now / 1000 - t) > SIGNATURE_TOLERANCE_SECONDS) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${body}`)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return signatures.some((s) => constantTimeEqual(s, expected));
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

interface StripeEvent { id: string; type: string; created: number; data: { object: Record<string, unknown> } }
type Applied = { orgId: string; outcome: "applied" | "ignored_older" | "ignored_type" | "duplicate" } | { orgId: null; outcome: "not_ours" };

/** POST /billing/webhook */
export async function webhookResponse(request: Request): Promise<Response> {
  const body = await request.text();
  if (!(await verifyStripeSignature(request.headers.get("stripe-signature"), body, String(env.STRIPE_WEBHOOK_SECRET ?? "")))) {
    return new Response("Invalid signature", { status: 400 });
  }
  const event = JSON.parse(body) as StripeEvent;
  if (event.data?.object && (event.data.object as { livemode?: boolean }).livemode === true) {
    return new Response("Live-mode events are not accepted", { status: 400 }); // test mode only
  }
  try {
    const applied = await applyStripeEvent(event);
    console.log(JSON.stringify({ event: "stripe_webhook", type: event.type, stripe_event: event.id, org: applied.orgId, outcome: applied.outcome }));
    // Bring the company's meter in line with Neon, even for a repeat: if the first delivery
    // committed to Neon but couldn't reach the object, Stripe's retry finishes the job.
    if (applied.orgId) await companyState(env, { orgId: applied.orgId }).setPlan(await loadPlan(applied.orgId));
    return Response.json({ received: true });
  } catch (error) {
    console.error("stripe webhook failed:", error instanceof Error ? error.name : "unknown");
    return new Response("Temporary failure", { status: 500 }); // Stripe retries
  }
}

/** Which company an event is about, from OUR records only. */
async function orgFor(event: StripeEvent): Promise<string | null> {
  const object = event.data.object;
  return withDb("HYPERDRIVE", async (db) => {
    if (event.type === "checkout.session.completed") {
      return (await db.query<{ org: string | null }>("SELECT billing_org_for_checkout($1) AS org", [String(object.id)])).rows[0]?.org ?? null;
    }
    if (event.type.startsWith("customer.subscription.")) {
      return (await db.query<{ org: string | null }>("SELECT billing_org_for_subscription($1) AS org", [String(object.id)])).rows[0]?.org ?? null;
    }
    return null;
  });
}

const PLAN_BY_LOOKUP: Record<string, PlanId> = { stockroom_pro_monthly: "pro", stockroom_team_monthly: "team" };

export async function applyStripeEvent(event: StripeEvent): Promise<Applied> {
  const orgId = await orgFor(event);
  if (!orgId) return { orgId: null, outcome: "not_ours" };
  const object = event.data.object;

  return forBilling(orgId, async (db) => {
    // Once per event: a repeated delivery finds its ID already recorded and changes nothing.
    const fresh = await db.query("INSERT INTO stripe_events (event_id, org_id, type, created, outcome) VALUES ($1, $2, $3, $4, 'applied') ON CONFLICT (event_id) DO NOTHING", [event.id, orgId, event.type, event.created]);
    if (fresh.rowCount === 0) return { orgId, outcome: "duplicate" };
    const mark = (outcome: "ignored_older" | "ignored_type") => db.query("UPDATE stripe_events SET outcome = $2 WHERE event_id = $1", [event.id, outcome]);

    // In order: an event older than the last one applied (Stripe doesn't promise order) is ignored.
    const last = (await db.query<{ last: string }>("SELECT last_event_created::text AS last FROM company_plans WHERE org_id = $1", [orgId])).rows[0];
    if (last && Number(last.last) > event.created) {
      await mark("ignored_older");
      return { orgId, outcome: "ignored_older" };
    }

    if (event.type === "checkout.session.completed") {
      if (object.mode !== "subscription" || !["paid", "no_payment_required"].includes(String(object.payment_status))) {
        await mark("ignored_type");
        return { orgId, outcome: "ignored_type" };
      }
      // The plan comes from OUR record of what this company asked for, not from the event.
      const checkout = (await db.query<{ plan_id: PlanId }>("UPDATE billing_checkouts SET completed_at = now() WHERE session_id = $1 RETURNING plan_id", [String(object.id)])).rows[0]!;
      await db.query(
        `INSERT INTO company_plans (org_id, plan_id, status, stripe_customer_id, stripe_subscription_id, last_event_created, updated_at)
         VALUES ($1, $2, 'active', $3, $4, $5, now())
         ON CONFLICT (org_id) DO UPDATE SET plan_id = $2, status = 'active', stripe_customer_id = $3, stripe_subscription_id = $4, last_event_created = $5, updated_at = now()`,
        [orgId, checkout.plan_id, String(object.customer), String(object.subscription), event.created],
      );
      return { orgId, outcome: "applied" };
    }

    if (event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") {
      const status = String(object.status);
      const items = (object.items as { data?: { price?: { lookup_key?: string }; current_period_end?: number }[] } | undefined)?.data ?? [];
      const plan = PLAN_BY_LOOKUP[items[0]?.price?.lookup_key ?? ""];
      const ended = event.type === "customer.subscription.deleted" || ["canceled", "unpaid", "incomplete_expired"].includes(status);
      const periodEnd = Number(items[0]?.current_period_end ?? object.current_period_end ?? 0);
      if (ended) {
        await db.query("UPDATE company_plans SET plan_id = 'free', status = 'canceled', last_event_created = $2, current_period_end = NULL, updated_at = now() WHERE org_id = $1", [orgId, event.created]);
      } else if (plan) {
        await db.query(
          "UPDATE company_plans SET plan_id = $2, status = $3, last_event_created = $4, current_period_end = to_timestamp($5), updated_at = now() WHERE org_id = $1",
          [orgId, plan, status === "past_due" ? "past_due" : "active", event.created, periodEnd || null],
        );
      } else {
        await mark("ignored_type");
        return { orgId, outcome: "ignored_type" };
      }
      return { orgId, outcome: "applied" };
    }

    await mark("ignored_type");
    return { orgId, outcome: "ignored_type" };
  });
}

// ---- 7. What get_my_plan shows ----

export async function planStatus(ctx: TenantContext) {
  const plan = await companyPlan(ctx.orgId);
  const month = thisMonth();
  const used = await companyState(env, { orgId: ctx.orgId }).usage(month);
  const catalogue = await forBilling(ctx.orgId, (db) => planCatalogue(db));
  const upgrades = catalogue.filter((p) => p.monthly_units > plan.monthly_units);
  return {
    plan: { id: plan.plan_id, name: plan.name, status: plan.status, monthly_units: plan.monthly_units, features: plan.features },
    usage: { month, used, remaining: Math.max(0, plan.monthly_units - used), resets_on: resetsOn() },
    plans: catalogue.map((p) => ({ id: p.plan_id, name: p.name, monthly_units: p.monthly_units, price_usd: p.price_cents / 100, features: p.features })),
    // Only an admin gets links, and each opens Stripe Checkout in the browser, outside the chat.
    upgrade_links: ctx.role === "admin" ? Object.fromEntries(await Promise.all(upgrades.map(async (p) => [p.plan_id, await upgradeLink(ctx, p.plan_id)] as const))) : null,
    can_upgrade: ctx.role === "admin",
    test_mode: true,
  };
}

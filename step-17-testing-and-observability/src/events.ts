/**
 * The MCP Events extension (io.modelcontextprotocol/events, Beta), step 15.
 *
 * Two event types, with minimal payloads (enough to act on, no personal details):
 *
 *   order.created            { order_ref, customer, total, date }   any member may subscribe
 *   sales.threshold_reached  { month, total, threshold }            company admins only
 *
 * How an event travels:
 *   1. create_order / submit_draft save the order, then emitEvent() puts an "emit" message on
 *      the EVENTS queue and the tool answers at once (a slow subscriber never slows an order).
 *   2. The queue consumer (processEventMessage) appends the event to the company's `events`
 *      table (row-level security; event_id UNIQUE per company, so a duplicate delivery is
 *      stored once), checks the monthly sales threshold, and queues one "deliver" message per
 *      matching webhook subscription IN THE SAME COMPANY.
 *   3. Each "deliver" message re-checks that the subscriber may still receive it, then POSTs the
 *      signed event (Standard Webhooks) to their URL. The queue retries it on failure.
 *
 * Delivery modes offered (the spec makes none mandatory):
 *   poll     events/poll with a cursor (the event's `seq`): no server state per client
 *   webhook  events/subscribe / events/unsubscribe: what ChatGPT supports
 *   (push, a long-lived stream per subscription, is not offered: costly and fragile on Workers)
 *
 * Our MCP toolkit has no Events support, so the events/* methods are handled here, in
 * serveMcp(), after the token is verified and the tenant resolved (see handleEventRequest).
 */
import { env } from "cloudflare:workers";
import { z } from "zod";
import { serviceContext } from "./background";
import { span } from "./observability";
import type { Db } from "./db";
import { resolveTenant, type TenantContext, type TenantEnvelope } from "./tenant";
import { forTenant } from "./tenant-db";
import { companyState, userState, type SubscriptionArgs, type WebhookSubscription } from "./user-state";

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
const NEXT_POLL_MS = 30_000;
const MAX_TTL_MS = 24 * 60 * 60 * 1000; // a day: refresh at least daily
const MIN_TTL_MS = 60 * 1000;
const DEFAULT_TTL_MS = 60 * 60 * 1000;
const VERIFIED_FOR_MS = 24 * 60 * 60 * 1000;

// Error codes from the Events specification.
const INVALID_PARAMS = -32602;
const NOT_FOUND = -32023;
const FORBIDDEN = -32024;
const RESOURCE_EXHAUSTED = -32025;
const UNSUPPORTED = -32026;
const CALLBACK_ENDPOINT_ERROR = -32027;
const HEADER_MISMATCH = -32020;
const INTERNAL_ERROR = -32603;

// ---- The event types (what events/list returns) ----

export type EventName = "order.created" | "sales.threshold_reached";

interface EventType {
  name: EventName;
  description: string;
  delivery: ("poll" | "webhook")[];
  inputSchema: Record<string, unknown>;
  payloadSchema: Record<string, unknown>;
  /** Who may subscribe: the arguments' schema, and the role needed. */
  args: z.ZodType<Record<string, unknown>>;
  adminOnly: boolean;
  /** Does an occurrence match a subscription's arguments? */
  matches: (data: Record<string, unknown>, args: Record<string, unknown>) => boolean;
}

export const EVENT_TYPES: Record<EventName, EventType> = {
  "order.created": {
    name: "order.created",
    description:
      "Fires when an order is placed in your company (create_order, the order form or submit_draft). The payload is the order number, customer name, total and date; use list_orders for the full order.",
    delivery: ["poll", "webhook"],
    inputSchema: {
      type: "object",
      properties: { min_total: { type: "number", minimum: 0, description: "Only orders with at least this total." } },
      additionalProperties: false,
    },
    payloadSchema: {
      type: "object",
      properties: { order_ref: { type: "string" }, customer: { type: "string" }, total: { type: "number" }, date: { type: "string", format: "date" } },
      required: ["order_ref", "customer", "total", "date"],
    },
    args: z.object({ min_total: z.number().min(0).optional() }).strict(),
    adminOnly: false,
    matches: (data, args) => args.min_total === undefined || Number(data.total) >= Number(args.min_total),
  },
  "sales.threshold_reached": {
    name: "sales.threshold_reached",
    description:
      "Fires once a month, when that month's sales first reach your company's monthly sales target (set in the company playbook). Only company admins can subscribe. A good moment to start a sales report task or show the sales chart.",
    delivery: ["poll", "webhook"],
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    payloadSchema: {
      type: "object",
      properties: { month: { type: "string", description: "YYYY-MM" }, total: { type: "number" }, threshold: { type: "number" } },
      required: ["month", "total", "threshold"],
    },
    args: z.object({}).strict(),
    adminOnly: true,
    matches: () => true,
  },
};

/** An event as delivered: the spec's EventOccurrence. */
export type EventOccurrence = { eventId: string; name: EventName; timestamp: string; data: Record<string, unknown>; cursor: string | null };

/** What travels on the EVENTS queue. */
export type EventMessage =
  | { kind: "emit"; envelope: TenantEnvelope; eventId: string; name: EventName; data: Record<string, unknown>; timestamp: string }
  | { kind: "deliver"; envelope: TenantEnvelope; subscriptionId: string; webhookId: string; event: EventOccurrence }
  | { kind: "terminate"; envelope: TenantEnvelope; subscription: WebhookSubscription; reason: string };

// ---- 1. Emitting (from the tools) ----

/** Queues an event. Never throws: a problem with events must not fail the order. */
export async function emitEvent(ctx: TenantContext, eventId: string, name: EventName, data: Record<string, unknown>): Promise<void> {
  try {
    const message: EventMessage = {
      kind: "emit",
      envelope: { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId },
      eventId,
      name,
      data,
      timestamp: new Date().toISOString(),
    };
    await span("queue.send", { queue: "events", event: name, org: ctx.orgId, request: ctx.requestId }, () => env.EVENTS.send(message));
  } catch (error) {
    console.error("event not queued:", name, error instanceof Error ? error.name : "unknown");
  }
}

/** order.created for an order that was just saved. The event ID is stable per order. */
export function emitOrderCreated(ctx: TenantContext, order: { order_ref: string; customer: string; total: number; date: string }): Promise<void> {
  return emitEvent(ctx, `order-created-${order.order_ref}`, "order.created", {
    order_ref: order.order_ref,
    customer: order.customer,
    total: order.total,
    date: order.date,
  });
}

// ---- 2. The consumer ----

/** Appends the event once (event_id is unique per company); returns its seq, or null if it was a duplicate. */
async function appendEvent(db: Db, orgId: string, eventId: string, name: EventName, data: Record<string, unknown>, timestamp: string): Promise<string | null> {
  const inserted = await db.query<{ seq: string }>(
    "INSERT INTO events (org_id, event_id, name, data, created_at) VALUES ($1, $2, $3, $4::jsonb, $5) ON CONFLICT (org_id, event_id) DO NOTHING RETURNING seq::text",
    [orgId, eventId, name, JSON.stringify(data), timestamp],
  );
  return inserted.rows[0]?.seq ?? null;
}

/** Queues a webhook delivery for every live subscription in THIS company that matches. */
async function fanOut(envelope: TenantEnvelope, event: EventOccurrence): Promise<number> {
  const messages: { body: EventMessage }[] = [];
  for (const userId of await companyState(env, envelope).subscribers()) {
    const subscriber = { orgId: envelope.orgId, userId };
    for (const sub of await userState(env, subscriber).listWebhooks()) {
      if (sub.name !== event.name || !EVENT_TYPES[event.name].matches(event.data, sub.arguments)) continue;
      // Stable per (subscription, event): the receiver can drop retries by webhook-id.
      const webhookId = `msg_${(await sha256Hex(`${sub.id}|${event.eventId}`)).slice(0, 32)}`;
      messages.push({ body: { kind: "deliver", envelope: { ...subscriber, requestId: envelope.requestId }, subscriptionId: sub.id, webhookId, event } });
    }
  }
  for (let i = 0; i < messages.length; i += 100) await env.EVENTS.sendBatch(messages.slice(i, i + 100));
  return messages.length;
}

/**
 * Handles one EVENTS queue message. Returns when finished (ack); THROWS only for a temporary
 * problem (database or a webhook endpoint not answering), so the queue retries that message.
 */
export async function processEventMessage(body: unknown): Promise<"stored" | "duplicate" | "delivered" | "terminated" | "skipped"> {
  const message = body as EventMessage;
  if (!message || typeof message !== "object" || !message.envelope || typeof message.envelope.orgId !== "string") return "skipped";

  if (message.kind === "emit") {
    if (!(message.name in EVENT_TYPES)) return "skipped";
    const service = await serviceContext(message.envelope);
    const outcome = await forTenant(service, async (db) => {
      const seq = await appendEvent(db, message.envelope.orgId, message.eventId, message.name, message.data, message.timestamp);
      // The monthly threshold: after a new order, has this month's total reached the target?
      let threshold: { seq: string; event: EventOccurrence } | null = null;
      if (seq && message.name === "order.created") {
        const month = String(message.data.date).slice(0, 7);
        const row = (await db.query<{ total: string; target: string | null }>(
          `SELECT coalesce((SELECT sum(i.quantity * i.unit_price) FROM orders o JOIN order_items i USING (org_id, order_id)
                             WHERE o.org_id = $1 AND to_char(o.order_date, 'YYYY-MM') = $2), 0)::text AS total,
                  (SELECT monthly_sales_target::text FROM company_playbooks WHERE org_id = $1) AS target`,
          [message.envelope.orgId, month],
        )).rows[0]!;
        const target = Number(row.target ?? 0);
        if (target > 0 && Number(row.total) >= target) {
          const eventId = `threshold-${month}`; // once per month per company, durably (UNIQUE)
          const data = { month, total: Number(row.total), threshold: target };
          const tSeq = await appendEvent(db, message.envelope.orgId, eventId, "sales.threshold_reached", data, message.timestamp);
          if (tSeq) threshold = { seq: tSeq, event: { eventId, name: "sales.threshold_reached", timestamp: message.timestamp, data, cursor: tSeq } };
        }
      }
      return { seq, threshold };
    });
    if (!outcome.seq) return "duplicate"; // already stored: fan-out happened (or will) the first time
    await fanOut(message.envelope, { eventId: message.eventId, name: message.name, timestamp: message.timestamp, data: message.data, cursor: outcome.seq });
    if (outcome.threshold && (await companyState(env, message.envelope).claimThresholdMonth(String(outcome.threshold.event.data.month)))) {
      await fanOut(message.envelope, outcome.threshold.event);
    }
    return "stored";
  }

  if (message.kind === "deliver") {
    const subscriber = userState(env, message.envelope);
    const sub = (await subscriber.listWebhooks()).find((s) => s.id === message.subscriptionId);
    if (!sub) return "skipped"; // unsubscribed or expired since
    // Authority NOW: still a member, and still an admin for admin-only events?
    const ctx = await resolveTenant(env.AUTH_DB, { sub: message.envelope.userId, org_id: message.envelope.orgId }, message.envelope.requestId);
    const reason = !ctx ? "Access revoked: no longer a member of the company." : EVENT_TYPES[sub.name as EventName].adminOnly && ctx.role !== "admin" ? "Access revoked: no longer a company admin." : null;
    if (reason) {
      await terminate(message.envelope, sub, reason);
      return "terminated";
    }
    const result = await postSigned(sub, message.webhookId, JSON.stringify(message.event));
    await subscriber.recordDelivery(sub.id, result.ok ? null : result.category);
    if (result.ok || result.permanent) return "delivered";
    throw new Error(`webhook delivery failed: ${result.category}`); // the queue retries
  }

  if (message.kind === "terminate") {
    await terminate(message.envelope, message.subscription, message.reason);
    return "terminated";
  }
  return "skipped";
}

/** Ends a subscription: a signed "terminated" envelope (best effort), then forget it. */
async function terminate(envelope: TenantEnvelope, sub: WebhookSubscription, reason: string): Promise<void> {
  const body = JSON.stringify({ type: "terminated", error: { code: FORBIDDEN, message: "Forbidden", data: { reason } } });
  await postSigned(sub, `msg_terminated_${crypto.randomUUID().replace(/-/g, "")}`, body).catch(() => undefined);
  await userState(env, envelope).removeWebhook(sub.id);
  if (!(await userState(env, envelope).listWebhooks()).length) await companyState(env, envelope).removeSubscriber(envelope.userId);
}

// ---- 3. Webhook signing and sending ----

const encoder = new TextEncoder();

async function sha256Hex(text: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function base64ToBytes(b64: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** The signing key from a whsec_ secret: base64 of 24 to 64 random bytes, as the spec requires. */
export function secretBytes(secret: string): Uint8Array | null {
  if (!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret)) return null;
  const bytes = base64ToBytes(secret.slice(6));
  return bytes && bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
}

/** Standard Webhooks: v1,base64(HMAC-SHA256(secret, id + "." + timestamp + "." + body)). */
export async function sign(secret: string, webhookId: string, timestamp: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", secretBytes(secret)!, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`${webhookId}.${timestamp}.${body}`));
  return `v1,${btoa(String.fromCharCode(...new Uint8Array(mac)))}`;
}

/** The one place that makes outbound HTTP calls to callback URLs. Tests replace `post`. */
export const webhookTransport = {
  post: (url: string, init: RequestInit): Promise<Response> => fetch(url, init),
};

type PostResult = { ok: true; response: Response } | { ok: false; category: string; permanent: boolean };

/** POSTs a signed body. Never follows redirects; reports only a category, never the endpoint's response. */
async function postSigned(sub: Pick<WebhookSubscription, "id" | "url" | "secret">, webhookId: string, body: string): Promise<PostResult> {
  if (!isAllowedCallbackUrl(sub.url)) return { ok: false, category: "connection_refused", permanent: true };
  const timestamp = Math.floor(Date.now() / 1000);
  try {
    const response = await webhookTransport.post(sub.url, {
      method: "POST",
      redirect: "manual", // a redirect could point at an internal address
      signal: AbortSignal.timeout(5000),
      headers: {
        "content-type": "application/json",
        "webhook-id": webhookId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": await sign(sub.secret, webhookId, timestamp, body),
        "x-mcp-subscription-id": sub.id,
      },
      body,
    });
    if (response.status >= 200 && response.status < 300) return { ok: true, response };
    // 410 Gone and 413 Too Large: the receiver doesn't want this one; don't retry.
    const permanent = response.status === 410 || response.status === 413;
    return { ok: false, category: response.status >= 500 ? "http_5xx" : "http_4xx", permanent };
  } catch (error) {
    return { ok: false, category: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "connection_refused", permanent: false };
  }
}

/**
 * SSRF guard: https only, and no host that names a private or local address. (Workers'
 * outbound fetch can't reach private networks or pin a resolved IP, so the hostname check is
 * done here and again at every delivery, and redirects are never followed.)
 */
export function isAllowedCallbackUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) return false;
  const v4 = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224) return false;
  }
  if (host.includes(":") && (host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80") || host === "::")) return false;
  return true;
}

// ---- 4. The events/* methods ----

type Json = Record<string, unknown>;
interface RpcRequest {
  jsonrpc: "2.0";
  id: string | number | null;
  method: string;
  params?: Json;
}
function reply(id: RpcRequest["id"], result: Json): Response {
  return Response.json({ jsonrpc: "2.0", id, result: { resultType: "complete", ...result } });
}
function fail(id: RpcRequest["id"], code: number, message: string, data?: Json, status = 200): Response {
  return Response.json({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } }, { status });
}

/** The event type, its checked arguments, and whether this caller may subscribe to it. */
function resolveSubscription(ctx: TenantContext, params: Json | undefined): { type: EventType; args: Record<string, unknown> } | { error: [number, string, Json?] } {
  const name = params?.name;
  if (typeof name !== "string" || !(name in EVENT_TYPES)) return { error: [NOT_FOUND, `Unknown event: ${String(name)}`, { kind: "event" }] };
  const type = EVENT_TYPES[name as EventName];
  const parsed = type.args.safeParse(params?.arguments ?? {});
  if (!parsed.success) return { error: [INVALID_PARAMS, `Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`] };
  if (type.adminOnly && ctx.role !== "admin") return { error: [FORBIDDEN, "Forbidden", { reason: "Only company admins can receive this event." }] };
  return { type, args: parsed.data };
}

/** The company's current position in its event log (the cursor for "from now"). */
async function headCursor(ctx: TenantContext): Promise<string> {
  return forTenant(ctx, async (db) => (await db.query<{ seq: string }>("SELECT coalesce(max(seq), 0)::text AS seq FROM events WHERE org_id = $1", [ctx.orgId])).rows[0]!.seq);
}

/** Canonical JSON (sorted keys), so equal arguments give the same subscription id. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Json)[k])}`).join(",")}}`;
  return JSON.stringify(value);
}

/** Handles events/list, events/poll, events/subscribe and events/unsubscribe; null for anything else. */
export async function handleEventRequest(ctx: TenantContext, body: unknown, mcpName: string | null): Promise<Response | null> {
  const rpc = body as RpcRequest;
  if (typeof rpc !== "object" || rpc === null || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string" || !rpc.method.startsWith("events/") || rpc.id === undefined) return null;
  const params = rpc.params;

  try {
    if (rpc.method === "events/list") {
      return reply(rpc.id, {
        events: Object.values(EVENT_TYPES).map(({ name, description, delivery, inputSchema, payloadSchema }) => ({ name, description, delivery, inputSchema, payloadSchema })),
      });
    }
    if (!["events/poll", "events/subscribe", "events/unsubscribe", "events/stream"].includes(rpc.method)) {
      return fail(rpc.id, -32601, "Method not found");
    }
    // Routing header: Mcp-Name must equal params.name.
    if (mcpName !== String(params?.name ?? "")) return fail(rpc.id, HEADER_MISMATCH, "HeaderMismatch: Mcp-Name must equal params.name", undefined, 400);
    if (rpc.method === "events/stream") return fail(rpc.id, UNSUPPORTED, "Unsupported", { feature: "deliveryMode", value: "push" });

    const resolved = resolveSubscription(ctx, params);
    if ("error" in resolved) return fail(rpc.id, ...resolved.error);
    const { type, args } = resolved;

    if (rpc.method === "events/poll") {
      // No subscribe step and no server state: the cursor is the client's bookmark (an event seq).
      const cursor = params?.cursor;
      if (cursor === null || cursor === undefined) return reply(rpc.id, { events: [], cursor: await headCursor(ctx), truncated: false, hasMore: false, nextPollMs: NEXT_POLL_MS });
      if (typeof cursor !== "string" || !/^\d{1,18}$/.test(cursor)) return fail(rpc.id, INVALID_PARAMS, "Invalid cursor");
      const maxEvents = Math.min(100, Math.max(1, Number(params?.maxEvents ?? 50) || 50));
      const maxAgeMs = Number(params?.maxAgeMs ?? 0);
      const floor = maxAgeMs > 0 ? new Date(Date.now() - maxAgeMs).toISOString() : null;
      const { rows, skipped } = await forTenant(ctx, async (db) => {
        const found = await db.query<{ seq: string; event_id: string; data: Json; created_at: Date }>(
          `SELECT seq::text, event_id, data, created_at FROM events
            WHERE org_id = $1 AND name = $2 AND seq > $3::bigint AND ($4::timestamptz IS NULL OR created_at >= $4)
            ORDER BY seq LIMIT 500`,
          [ctx.orgId, type.name, cursor, floor],
        );
        const older = floor
          ? Number((await db.query<{ n: string }>("SELECT count(*)::text AS n FROM events WHERE org_id = $1 AND name = $2 AND seq > $3::bigint AND created_at < $4", [ctx.orgId, type.name, cursor, floor])).rows[0]!.n)
          : 0;
        return { rows: found.rows, skipped: older };
      });
      const matching = rows.filter((r) => type.matches(r.data, args));
      const page = matching.slice(0, maxEvents);
      const hasMore = matching.length > maxEvents;
      // The cursor advances past everything examined, even non-matching events.
      const nextCursor = hasMore ? page.at(-1)!.seq : (rows.at(-1)?.seq ?? (await headCursor(ctx)));
      return reply(rpc.id, {
        events: page.map((r) => ({ eventId: r.event_id, name: type.name, timestamp: r.created_at.toISOString(), data: r.data })),
        cursor: nextCursor,
        truncated: skipped > 0,
        hasMore,
        nextPollMs: NEXT_POLL_MS,
      });
    }

    // Webhook: the subscription key is (principal, url, name, arguments); principal = company + user.
    const delivery = params?.delivery as { mode?: unknown; url?: unknown; secret?: unknown } | undefined;
    const url = typeof delivery?.url === "string" ? delivery.url : "";
    if (!url || !isAllowedCallbackUrl(url)) return fail(rpc.id, INVALID_PARAMS, "delivery.url must be a public https URL");
    const id = `sub_${(await sha256Hex(`${ctx.orgId}|${ctx.userId}|${url}|${type.name}|${canonical(args)}`)).slice(0, 16)}`;
    const me = userState(env, ctx);

    if (rpc.method === "events/unsubscribe") {
      const removed = await me.removeWebhook(id);
      if (!removed) return fail(rpc.id, NOT_FOUND, "No such subscription", { kind: "subscription" });
      if (!(await me.listWebhooks()).length) await companyState(env, ctx).removeSubscriber(ctx.userId);
      return reply(rpc.id, {});
    }

    // events/subscribe
    if (delivery?.mode !== undefined && delivery.mode !== "webhook") return fail(rpc.id, UNSUPPORTED, "Unsupported", { feature: "deliveryMode", value: String(delivery.mode) });
    const secret = typeof delivery?.secret === "string" ? delivery.secret : "";
    if (!secretBytes(secret)) return fail(rpc.id, INVALID_PARAMS, "delivery.secret must be whsec_ followed by base64 of 24 to 64 random bytes");
    const ttlRequest = params?.ttlMs;
    const ttl = typeof ttlRequest === "number" ? Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, ttlRequest)) : ttlRequest === null ? MAX_TTL_MS : DEFAULT_TTL_MS;

    // Endpoint verification (anti-flooding): before the first delivery to this URL for this
    // principal, the endpoint must echo a one-time challenge, signed like any delivery.
    if (!(await me.isVerified(url))) {
      const challenge = crypto.randomUUID().replace(/-/g, "");
      const result = await postSigned({ id, url, secret }, `msg_verification_${crypto.randomUUID().replace(/-/g, "")}`, JSON.stringify({ type: "verification", challenge }));
      if (!result.ok) return fail(rpc.id, CALLBACK_ENDPOINT_ERROR, "CallbackEndpointError", { reason: result.category });
      const echoed = await result.response.json().then((b) => (b as { challenge?: unknown }).challenge, () => undefined);
      if (typeof echoed !== "string" || !(await constantTimeEqual(echoed, challenge))) return fail(rpc.id, CALLBACK_ENDPOINT_ERROR, "CallbackEndpointError", { reason: "challenge_failed" });
      await me.markVerified(url, Date.now() + VERIFIED_FOR_MS);
    }

    const now = Date.now();
    try {
      const { previous } = await me.upsertWebhook({ id, name: type.name, arguments: args as SubscriptionArgs, url, secret, expiresAt: now + ttl, createdAt: now, lastDeliveryAt: null, lastError: null });
      await companyState(env, ctx).addSubscriber(ctx.userId);
      return reply(rpc.id, {
        id,
        refreshBefore: new Date(now + ttl).toISOString(),
        cursor: await headCursor(ctx),
        truncated: false,
        ...(previous ? { deliveryStatus: { active: true, lastDeliveryAt: previous.lastDeliveryAt ? new Date(previous.lastDeliveryAt).toISOString() : null, lastError: previous.lastError } } : {}),
      });
    } catch (error) {
      if (error instanceof Error && error.message.includes("ResourceExhausted")) return fail(rpc.id, RESOURCE_EXHAUSTED, "ResourceExhausted", { limit: "subscriptions", max: 20 });
      throw error;
    }
  } catch (error) {
    console.error("events request failed:", rpc.method, error instanceof Error ? error.name : "unknown");
    return fail(rpc.id, INTERNAL_ERROR, "The events service is not answering right now. Try again in a moment.");
  }
}

async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  return diff === 0;
}

// ---- 5. The fallback: recent events for apps without Events ----

export async function recentEvents(ctx: TenantContext, name: EventName | undefined, limit: number) {
  const names = (Object.keys(EVENT_TYPES) as EventName[]).filter((n) => (!name || n === name) && (!EVENT_TYPES[n].adminOnly || ctx.role === "admin"));
  return forTenant(ctx, async (db) =>
    (await db.query<{ seq: string; event_id: string; name: EventName; data: Json; created_at: Date }>(
      "SELECT seq::text, event_id, name, data, created_at FROM events WHERE org_id = $1 AND name = ANY($2::text[]) ORDER BY seq DESC LIMIT $3",
      [ctx.orgId, names, limit],
    )).rows.map((r) => ({ eventId: r.event_id, name: r.name, timestamp: r.created_at.toISOString(), data: r.data, cursor: r.seq })),
  );
}

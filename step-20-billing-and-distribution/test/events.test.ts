/**
 * Step 15: the Events extension (poll and webhook), the events queue and list_recent_events.
 * A fake webhook receiver (webhookTransport.post) records deliveries, answers the
 * verification challenge, and lets us check the Standard Webhooks signatures.
 */
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { processEventMessage, sign, webhookTransport, type EventMessage } from "../src/events";
import { forTenant } from "../src/tenant-db";
import { resolveTenant, type TenantContext } from "../src/tenant";
import { userState } from "../src/user-state";
import { addUser, callTool, removeFromCompany, rpc, setRole, type TestUser } from "./helpers";

type Delivery = { url: string; headers: Record<string, string>; body: string };
const deliveries: Delivery[] = [];
const SECRET = `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}`;

beforeAll(() => {
  webhookTransport.post = async (url, init) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const body = String(init.body);
    deliveries.push({ url, headers, body });
    const parsed = JSON.parse(body) as { type?: string; challenge?: string };
    if (url.includes("no-echo")) return new Response("{}", { status: 200 });
    if (parsed.type === "verification") return Response.json({ challenge: parsed.challenge });
    return new Response(null, { status: 200 });
  };
});

const hookUrl = () => `https://hooks.example.com/${crypto.randomUUID()}`;
const ctxOf = async (user: TestUser) => (await resolveTenant(env.AUTH_DB, { sub: user.userId, org_id: user.orgId }, "test")) as TenantContext;
const subscribe = (user: TestUser, name: string, url: string, extra: Record<string, unknown> = {}) =>
  rpc("events/subscribe", { name, arguments: {}, delivery: { mode: "webhook", url, secret: SECRET }, ttlMs: 3_600_000, ...extra }, name, user);
const poll = (user: TestUser, name: string, cursor: string | null, args: Record<string, unknown> = {}) => rpc("events/poll", { name, arguments: args, cursor }, name, user);

/** An "emit" message for a made-up order of `user`'s company (no real order needed). */
type EmitMessage = Extract<EventMessage, { kind: "emit" }>;
function emitMessage(user: TestUser, ref = `SO-T${Math.floor(Math.random() * 1e9)}`, total = 1234): EmitMessage {
  return {
    kind: "emit",
    envelope: { orgId: user.orgId, userId: user.userId, requestId: "test" },
    eventId: `order-created-${ref}`,
    name: "order.created",
    data: { order_ref: ref, customer: "Karachi Foods", total, date: "2026-12-01" },
    timestamp: new Date().toISOString(),
  };
}

async function waitFor<T>(check: () => Promise<T | undefined> | T | undefined, tries = 60): Promise<T | undefined> {
  for (let i = 0; i < tries; i++) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return undefined;
}

describe("discovery", () => {
  it("server/discover advertises Events, and events/list describes both event types", async () => {
    const user = await addUser("Lister", "test-a", "member");
    const discover = await rpc("server/discover", {}, undefined, user);
    expect(Object.keys(discover.result.capabilities.extensions)).toContain("io.modelcontextprotocol/events");
    const list = await rpc("events/list", {}, undefined, user);
    expect(list.result.events.map((e: { name: string }) => e.name).sort()).toEqual(["order.created", "sales.threshold_reached"]);
    expect(list.result.events[0]).toMatchObject({ delivery: ["poll", "webhook"], inputSchema: expect.any(Object), payloadSchema: expect.any(Object) });
  });
});

describe("order.created through the queue, read by polling", () => {
  it("create_order emits one event with a minimal payload; polling from 'now' returns it once", async () => {
    const writer = await addUser("Emitter", "test-w", "member");
    const start = await poll(writer, "order.created", null);
    expect(start.result).toMatchObject({ resultType: "complete", events: [], hasMore: false, nextPollMs: 30000 });
    const order = await callTool("create_order", { customer: "Karachi Foods", items: [{ product: "Saffron 1g", quantity: 1 }] }, writer);
    const ref = order.structuredContent.order_ref as string;

    const found = await waitFor(async () => {
      const r = await poll(writer, "order.created", start.result.cursor);
      return r.result.events.find((e: { data: { order_ref: string } }) => e.data.order_ref === ref) ? r.result : undefined;
    });
    const event = found!.events.find((e: { data: { order_ref: string } }) => e.data.order_ref === ref);
    expect(event).toMatchObject({ eventId: `order-created-${ref}`, name: "order.created", data: { order_ref: ref, customer: "Karachi Foods", total: 950 } });
    expect(Object.keys(event.data).sort()).toEqual(["customer", "date", "order_ref", "total"]); // minimal: no personal details
    // Polling again from the returned cursor doesn't return it again.
    const again = await poll(writer, "order.created", found!.cursor);
    expect(again.result.events.some((e: { data: { order_ref: string } }) => e.data.order_ref === ref)).toBe(false);
  });

  it("a duplicate delivery of the same event is stored once", async () => {
    const writer = await addUser("Twice", "test-w", "member");
    const message = emitMessage(writer);
    expect(await processEventMessage(message)).toBe("stored");
    expect(await processEventMessage(message)).toBe("duplicate");
    const count = await forTenant(await ctxOf(writer), async (db) =>
      Number((await db.query<{ n: string }>("SELECT count(*)::text AS n FROM events WHERE org_id = $1 AND event_id = $2", [writer.orgId, message.eventId])).rows[0]!.n),
    );
    expect(count).toBe(1);
  });

  it("filters by min_total", async () => {
    const writer = await addUser("Filterer", "test-w", "member");
    const start = (await poll(writer, "order.created", null)).result.cursor;
    const small = emitMessage(writer, undefined, 100);
    const big = emitMessage(writer, undefined, 900000);
    await processEventMessage(small);
    await processEventMessage(big);
    const r = await poll(writer, "order.created", start, { min_total: 500000 });
    const refs = r.result.events.map((e: { data: { order_ref: string } }) => e.data.order_ref);
    expect(refs).toContain(big.data.order_ref);
    expect(refs).not.toContain(small.data.order_ref);
  });
});

describe("sales.threshold_reached", () => {
  it("fires once per month when the month's sales reach the playbook target, and only admins can read it", async () => {
    const admin = await addUser("Target", "test-w", "admin");
    await callTool("update_company_playbook", { monthly_sales_target: 1 }, admin);
    const start = (await poll(admin, "sales.threshold_reached", null)).result.cursor;
    await processEventMessage(emitMessage(admin));
    await processEventMessage(emitMessage(admin));
    const r = await poll(admin, "sales.threshold_reached", "0");
    const december = r.result.events.filter((e: { data: { month: string } }) => e.data.month === "2026-12");
    expect(december).toHaveLength(1); // once per month, however many orders follow
    // Other test files may set test-w's target in parallel, and the event fires only once a
    // month: so check its shape, not which target happened to trigger it first.
    expect(december[0].data).toMatchObject({ month: "2026-12", threshold: expect.any(Number), total: expect.any(Number) });
    expect(december[0].data.total).toBeGreaterThanOrEqual(december[0].data.threshold);
    expect(start).toMatch(/^\d+$/);

    const member = await addUser("NotAdmin", "test-w", "member");
    expect((await poll(member, "sales.threshold_reached", null)).error).toMatchObject({ code: -32024, message: "Forbidden" });
    expect((await callTool("list_recent_events", { name: "sales.threshold_reached" }, member)).content[0]?.text).toContain("403 Forbidden");
    const memberView = (await callTool("list_recent_events", { limit: 20 }, member)).structuredContent.events as { name: string }[];
    expect(memberView.every((e) => e.name === "order.created")).toBe(true);
  });
});

describe("tenant isolation", () => {
  it("one company never sees another company's events, by poll or by list_recent_events", async () => {
    const writer = await addUser("Seller", "test-w", "admin");
    const message = emitMessage(writer, `SO-ISO${Math.floor(Math.random() * 1e9)}`);
    await processEventMessage(message);
    const ref = String(message.data.order_ref);
    for (const outsider of [await addUser("OtherCo", "test-b", "admin"), await addUser("EntCo", "test-ent", "admin", "dedicated")]) {
      const polled = await poll(outsider, "order.created", "0");
      expect(JSON.stringify(polled.result)).not.toContain(ref);
      expect(JSON.stringify((await callTool("list_recent_events", { limit: 20 }, outsider)).structuredContent)).not.toContain(ref);
    }
    expect(JSON.stringify((await callTool("list_recent_events", { limit: 20 }, writer)).structuredContent)).toContain(ref);
  });

  it("a webhook subscriber in another company receives nothing from this company", async () => {
    const outsider = await addUser("Listener", "test-b", "member");
    const url = hookUrl();
    expect((await subscribe(outsider, "order.created", url)).error).toBeUndefined();
    const writer = await addUser("Busy", "test-w", "member");
    const message = emitMessage(writer);
    await processEventMessage(message);
    await new Promise((resolve) => setTimeout(resolve, 2000)); // let any (wrong) delivery happen
    const eventId = message.eventId;
    expect(deliveries.filter((d) => d.url === url && d.body.includes(eventId))).toHaveLength(0);
  });
});

describe("webhook subscriptions", () => {
  it("rejects http, private hosts, bad secrets and an endpoint that doesn't echo the challenge", async () => {
    const user = await addUser("Strict", "test-w", "member");
    expect((await subscribe(user, "order.created", "http://hooks.example.com/x")).error?.code).toBe(-32602);
    expect((await subscribe(user, "order.created", "https://127.0.0.1/x")).error?.code).toBe(-32602);
    expect((await subscribe(user, "order.created", "https://localhost/x")).error?.code).toBe(-32602);
    expect((await rpc("events/subscribe", { name: "order.created", arguments: {}, delivery: { url: hookUrl(), secret: "whsec_short" } }, "order.created", user)).error?.code).toBe(-32602);
    expect((await subscribe(user, "order.created", `https://hooks.example.com/no-echo/${crypto.randomUUID()}`)).error).toMatchObject({ code: -32027, data: { reason: "challenge_failed" } });
  });

  it("subscribes after the handshake, delivers signed events, refreshes idempotently and unsubscribes", async () => {
    const user = await addUser("Hooked", "test-w", "member");
    const url = hookUrl();
    const first = await subscribe(user, "order.created", url);
    expect(first.result).toMatchObject({ resultType: "complete", id: expect.stringMatching(/^sub_[0-9a-f]{16}$/), truncated: false });
    expect(Date.parse(first.result.refreshBefore) - Date.now()).toBeLessThanOrEqual(3_600_000 + 5000);
    expect(deliveries.some((d) => d.url === url && JSON.parse(d.body).type === "verification")).toBe(true);

    const message = emitMessage(user);
    await processEventMessage(message);
    const eventId = message.eventId;
    const delivered = await waitFor(() => deliveries.find((d) => d.url === url && d.body.includes(eventId)));
    expect(delivered, "the event reached the webhook").toBeDefined();
    const { headers, body } = delivered!;
    expect(headers["x-mcp-subscription-id"]).toBe(first.result.id);
    expect(headers["webhook-signature"]).toBe(await sign(SECRET, headers["webhook-id"]!, Number(headers["webhook-timestamp"]), body));
    expect(JSON.parse(body)).toMatchObject({ eventId, name: "order.created", data: { order_ref: expect.any(String) } });

    const refresh = await subscribe(user, "order.created", url);
    expect(refresh.result.id).toBe(first.result.id); // same key, same subscription
    expect(refresh.result.deliveryStatus).toMatchObject({ active: true });

    expect((await rpc("events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url } }, "order.created", user)).result).toEqual({ resultType: "complete" });
    expect((await rpc("events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url } }, "order.created", user)).error?.code).toBe(-32023);
  });

  it("a member REMOVED from the company gets a 'terminated' envelope instead of the event, and the subscription ends", async () => {
    const user = await addUser("Leaving", "test-w", "member");
    const url = hookUrl();
    const sub = await subscribe(user, "order.created", url);
    await removeFromCompany(user);
    const message = emitMessage(await addUser("StillHere", "test-w", "member"));
    const outcome = await processEventMessage({
      kind: "deliver",
      envelope: { orgId: user.orgId, userId: user.userId, requestId: "test" },
      subscriptionId: sub.result.id,
      webhookId: "msg_test_removed",
      event: { eventId: message.eventId, name: "order.created", timestamp: new Date().toISOString(), data: {}, cursor: null },
    });
    expect(outcome).toBe("terminated");
    const terminated = deliveries.filter((d) => d.url === url).map((d) => JSON.parse(d.body)).find((b) => b.type === "terminated");
    expect(terminated).toMatchObject({ error: { code: -32024, data: { reason: expect.stringContaining("no longer a member") } } });
    expect(await userState(env, user).listWebhooks()).toEqual([]);
  });

  it("an admin DEMOTED to member stops receiving sales.threshold_reached (terminated)", async () => {
    const admin = await addUser("Manager", "test-w", "admin");
    const url = hookUrl();
    const sub = await subscribe(admin, "sales.threshold_reached", url);
    expect(sub.error).toBeUndefined();
    await setRole(admin, "member");
    const outcome = await processEventMessage({
      kind: "deliver",
      envelope: { orgId: admin.orgId, userId: admin.userId, requestId: "test" },
      subscriptionId: sub.result.id,
      webhookId: "msg_test_demoted",
      event: { eventId: "threshold-2026-12", name: "sales.threshold_reached", timestamp: new Date().toISOString(), data: { month: "2026-12", total: 1, threshold: 1 }, cursor: null },
    });
    expect(outcome).toBe("terminated");
    expect(deliveries.filter((d) => d.url === url).map((d) => JSON.parse(d.body)).find((b) => b.type === "terminated")?.error.data.reason).toContain("no longer a company admin");
    // And a member can't subscribe to it in the first place.
    expect((await subscribe(admin, "sales.threshold_reached", hookUrl())).error?.code).toBe(-32024);
  });

  it("checks the Mcp-Name routing header, and says push isn't offered", async () => {
    const user = await addUser("Headers", "test-w", "member");
    const mismatch = await rpc("events/poll", { name: "order.created", arguments: {}, cursor: null }, "sales.threshold_reached", user);
    expect(mismatch.status).toBe(400);
    expect(mismatch.error?.code).toBe(-32020);
    expect((await rpc("events/stream", { name: "order.created", arguments: {} }, "order.created", user)).error).toMatchObject({ code: -32026, data: { feature: "deliveryMode", value: "push" } });
    expect((await poll(user, "no.such.event", null)).error?.code).toBe(-32023);
  });
});

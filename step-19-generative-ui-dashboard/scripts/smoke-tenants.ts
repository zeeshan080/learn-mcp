/**
 * Step 18: the cross-tenant check against a DEPLOYED server (staging). `npm run smoke:tenants`
 *
 * The test suite proves isolation in the Workers runtime against the dev branch. This proves it
 * again on the real staging Worker, through its real sign-in, Hyperdrive and row-level security,
 * as two different companies (eval companies A and B from /internal/eval-token):
 *
 *   1. A creates an order with a unique note.                (A can write)
 *   2. A sees it in its own orders.                          (positive control)
 *   3. B lists its orders: neither the note nor the number.  (no cross-tenant read)
 *   4. B tries to cancel A's order by its number: refused.   (no cross-tenant write)
 *   5. A cancels its own order: allowed.                     (so 4 failed for the right reason)
 *
 * Needs EVAL_TOKEN_SECRET (from .env.staging locally, or a CI secret). EVAL_SERVER overrides
 * the address. Exits with an error on any failure, so CI stops before production.
 */
const SERVER = process.env.EVAL_SERVER ?? "https://learn-mcp-step-19-staging.zeeshan080.workers.dev";
const PROTOCOL_VERSION = "2026-07-28";
const CUSTOMER = "Karachi Foods";
const PRODUCT = "Basmati Rice 5kg";

type ToolResult = { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: Record<string, unknown> };
type Order = { order_ref: string; note: string | null };

async function tokenFor(company: "a" | "b"): Promise<string> {
  const secret = process.env.EVAL_TOKEN_SECRET;
  if (!secret) throw new Error("Set EVAL_TOKEN_SECRET (in .env.staging, or as a CI secret).");
  const response = await fetch(`${SERVER}/internal/eval-token`, {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify({ company }),
  });
  if (!response.ok) throw new Error(`The eval token route answered ${response.status} for company ${company}.`);
  return ((await response.json()) as { token: string }).token;
}

let nextId = 1;
/** One tools/call over HTTP, as Claude or ChatGPT would send it (JSON or a one-event stream). */
async function call(token: string, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const response = await fetch(`${SERVER}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "stockroom-smoke", version: "1.0.0" },
        },
      },
    }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${name} answered HTTP ${response.status}: ${text.slice(0, 200)}`);
  const json = text.trimStart().startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:"))?.slice(5) ?? "{}");
  const reply = JSON.parse(json) as { result?: ToolResult; error?: { message: string } };
  if (reply.error || !reply.result) throw new Error(`${name} failed: ${reply.error?.message ?? "no result"}`);
  return reply.result;
}

/** Answers the two-call confirmation (step 16) by typing the word it asks for. */
async function callConfirmed(token: string, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const first = await call(token, name, args);
  const text = first.content[0]?.text ?? "";
  if (!text.startsWith("Confirmation needed")) return first;
  const confirmation = { token: text.match(/token: "([^"]+)"/)?.[1], typed: text.match(/Type (\S+) to confirm/)?.[1] };
  return call(token, name, { ...args, confirmation });
}

const orders = (r: ToolResult) => ((r.structuredContent?.orders ?? []) as Order[]);
let failures = 0;
function check(label: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok || !detail ? "" : `  (${detail})`}`);
  if (!ok) failures++;
}

async function main() {
  console.log(`Cross-tenant check against ${SERVER}\n`);
  // One after the other: on a brand-new server the first token creates the signing key.
  const a = await tokenFor("a");
  const b = await tokenFor("b");
  const marker = `isolation-check ${crypto.randomUUID().slice(0, 8)}`;

  const created = await call(a, "create_order", { customer: CUSTOMER, items: [{ product: PRODUCT, quantity: 1 }], note: marker });
  const ref = created.structuredContent?.order_ref as string | undefined;
  check("A creates an order with a unique note", !created.isError && !!ref, created.content[0]?.text);
  if (!ref) throw new Error("Can't continue without A's order. Is the eval company's data loaded on this environment?");

  const mine = orders(await call(a, "list_orders", { customer: CUSTOMER, limit: 10 }));
  check(`A sees its own order ${ref}`, mine.some((o) => o.order_ref === ref && o.note === marker));

  const theirs = orders(await call(b, "list_orders", { limit: 50 }));
  check("B has orders of its own (so the next check means something)", theirs.length > 0);
  check(`B can't see A's order ${ref} or its note`, !theirs.some((o) => o.order_ref === ref || o.note === marker));

  const attack = await callConfirmed(b, "cancel_order", { order_ref: ref });
  check(`B can't cancel A's order ${ref}`, attack.isError === true && /no order/i.test(attack.content[0]?.text ?? ""), attack.content[0]?.text);

  const cleanup = await callConfirmed(a, "cancel_order", { order_ref: ref });
  check(`A can cancel its own order ${ref} (so B was refused for the right reason)`, !cleanup.isError, cleanup.content[0]?.text);

  console.log(failures ? `\n${failures} check(s) failed: a cross-tenant leak or a broken check. Don't release.` : "\nAll cross-tenant checks passed.");
  process.exitCode = failures ? 1 : 0;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

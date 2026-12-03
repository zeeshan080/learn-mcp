/**
 * The cross-tenant check against a DEPLOYED server (staging). `npm run smoke:tenants`
 *
 * The test suite proves isolation in the Workers runtime against the dev branch. This proves it
 * again on the real staging Worker, through its real sign-in, Hyperdrive and row-level security,
 * as two different companies (eval company A, a grocery distributor, and eval company B, a
 * hardware shop, from /internal/eval-token):
 *
 *   1. A creates a purchase order with a unique note.                 (A can write)
 *   2. A sees it, with its note.                                      (positive control)
 *   3. B asks for the same PO number: it's B's own order or none,     (no cross-tenant read)
 *      never A's, and B's order list never shows the note.
 *   4. B can't record stock against A's products.                     (no cross-tenant write)
 *   5. A cancels its own order: allowed.                              (so 3 and 4 failed for the right reason)
 *
 * Needs EVAL_TOKEN_SECRET (from .env.staging locally, or a CI secret). EVAL_SERVER overrides
 * the address. Exits with an error on any failure, so CI stops before production.
 */
const SERVER = process.env.EVAL_SERVER ?? "https://learn-mcp-step-21-staging.zeeshan080.workers.dev";
const PROTOCOL_VERSION = "2026-07-28";
const SUPPLIER = "Indus Oils";
const PRODUCT = "OIL-5L";

type ToolResult = { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: Record<string, unknown> };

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

  const created = await call(a, "create_purchase_order", { supplier: SUPPLIER, items: [{ product: PRODUCT, quantity: 1 }], note: marker });
  const ref = created.structuredContent?.po_number as string | undefined;
  check("A creates a purchase order with a unique note", !created.isError && !!ref, created.content[0]?.text);
  if (!ref) throw new Error("Can't continue without A's order. Is the eval companies' sample data loaded on this environment?");

  const mine = await call(a, "get_purchase_order", { po_number: ref });
  check(`A sees its own order ${ref} with its note`, mine.structuredContent?.note === marker && mine.structuredContent?.supplier === SUPPLIER);

  const same = await call(b, "get_purchase_order", { po_number: ref });
  const sameText = JSON.stringify(same);
  check(`B asking for ${ref} gets its own order or none, never A's`, !sameText.includes(marker) && !sameText.includes(SUPPLIER), same.content[0]?.text);
  const list = JSON.stringify(await call(b, "list_purchase_orders", { limit: 50 }));
  check("B's order list never shows A's note or supplier", !list.includes(marker) && !list.includes(SUPPLIER));

  const write = await call(b, "record_stock_change", { product: PRODUCT, kind: "sale", quantity: 1 });
  check(`B can't record stock against A's product ${PRODUCT}`, write.isError === true && /no product is called/i.test(write.content[0]?.text ?? ""), write.content[0]?.text);

  const cleanup = await callConfirmed(a, "cancel_purchase_order", { po_number: ref, reason: "isolation check" });
  check(`A can cancel its own order ${ref} (so B was refused for the right reason)`, !cleanup.isError, cleanup.content[0]?.text);

  console.log(failures ? `\n${failures} check(s) failed: a cross-tenant leak or a broken check. Don't release.` : "\nAll cross-tenant checks passed.");
  process.exitCode = failures ? 1 : 0;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { processImportBatch, recordDeadBatch } from "./imports";
import { handleTaskRequest } from "./tasks";
import { handleEventRequest, processEventMessage } from "./events";
import { createAuth, mcpResource } from "./auth";
import { evalTokenResponse } from "./eval-token";
import { cancelledPage, checkoutResponse, donePage, webhookResponse } from "./billing";
import { consentPage, loginPage, selectCompanyPage } from "./pages";
import { createServer } from "./server";
import { resolveTenant, type TenantContext, type TokenClaims } from "./tenant";

/*
 * Created once per copy of the Worker. Neither keeps any request's data:
 * - `auth` is Better Auth's configuration; everything it stores lives in D1. It is built
 *   on the first request rather than at start-up, because Better Auth does some setup
 *   that Cloudflare only allows inside a request.
 * - `handler` builds a fresh MCP server for every request, from the tenant context that the
 *   request's verified token resolved to (passed in as authInfo below).
 */
let auth: ReturnType<typeof createAuth> | undefined;
let protectedMcp: ((request: Request) => Promise<Response>) | undefined;
function getAuth() {
  auth ??= createAuth({ baseURL: env.BETTER_AUTH_URL, secret: env.BETTER_AUTH_SECRET, database: env.AUTH_DB });
  return auth;
}
function resetAuth() {
  auth = undefined;
  protectedMcp = undefined;
}

const handler = createMcpHandler(
  ({ authInfo }) => {
    const tenant = authInfo?.extra?.tenant as TenantContext | undefined;
    // Unreachable through fetch() below, which only calls the handler after resolving a tenant.
    if (!tenant) throw new Error("No verified tenant context for this request.");
    return createServer(tenant, getAuth());
  },
  { route: "/mcp" },
);

/**
 * Serves one MCP request whose access token has ALREADY been verified (signature, issuer,
 * audience = this server's /mcp, expiry) by requireMcpAuth. Resolves who is calling and
 * for which company, and refuses anyone who is no longer a member of that company.
 * Exported so the tests can drive it with chosen claims.
 */
export async function serveMcp(request: Request, claims: TokenClaims & { azp?: unknown; client_id?: unknown; scope?: unknown }) {
  const tenant = await resolveTenant(env.AUTH_DB, claims, crypto.randomUUID());
  if (!tenant) {
    return Response.json(
      { error: "forbidden", error_description: "You are not a member of the company this connection was made for. Reconnect and choose a company you belong to." },
      { status: 403 },
    );
  }
  // Step 16: the token's granted scopes, checked per tool (src/security.ts).
  tenant.scopes = String(claims.scope ?? "").split(" ").filter(Boolean);

  // Step 14: the Tasks extension's methods (and generate_sales_report as a task) are handled
  // here, with the tenant already resolved; everything else goes to the MCP handler as before.
  const text = await request.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // not JSON: the MCP handler answers with a parse error
  }
  // Step 15: the Events extension's methods (events/list, poll, subscribe, unsubscribe).
  const eventResponse = await handleEventRequest(tenant, body, request.headers.get("mcp-name"));
  if (eventResponse) return eventResponse;
  const taskResponse = await handleTaskRequest(tenant, body);
  if (taskResponse) return taskResponse;

  return handler.fetch(new Request(request, { body: text }), {
    authInfo: {
      token: "", // the raw token is never handed to the tools
      clientId: String(claims.azp ?? claims.client_id ?? ""),
      scopes: String(claims.scope ?? "").split(" ").filter(Boolean),
      extra: { tenant },
    },
  });
}

/**
 * /mcp without a valid token gets a 401 with a WWW-Authenticate header pointing at
 * /.well-known/oauth-protected-resource/mcp, which is how Claude and ChatGPT find out
 * where to sign the person in.
 */
function getProtectedMcp() {
  protectedMcp ??= requireMcpAuth(getAuth(), serveMcp, { resource: mcpResource(env.BETTER_AUTH_URL) });
  return protectedMcp;
}

export default {
  async fetch(request) {
    const { pathname } = new URL(request.url);

    // Step 18: which environment and Worker version answered. No data, no database: release
    // checks and rollbacks use it to confirm the version that is really serving.
    if (pathname === "/health") {
      return Response.json(
        { ok: true, environment: env.ENVIRONMENT, version: { id: env.CF_VERSION_METADATA.id, tag: env.CF_VERSION_METADATA.tag } },
        { headers: { "cache-control": "no-store" } },
      );
    }

    const auth = getAuth();
    // Better Auth starts its setup (auth.$context) in the background when it's created. Wait
    // for it here, in every request: on Workers a promise belongs to the request that created
    // it, so if that request ended first (e.g. a visit to "/"), the setup would never finish
    // and every later request in this isolate would fail (error 1101). If setup fails, forget
    // it so the next request starts afresh.
    try {
      await auth.$context;
    } catch (error) {
      resetAuth();
      throw error;
    }
    if (pathname === "/mcp") return getProtectedMcp()(request);
    // Step 17: eval-only sign-in (404 unless EVAL_TOKEN_SECRET is set). See src/eval-token.ts.
    if (pathname === "/internal/eval-token") return evalTokenResponse(request, auth);
    // Step 20: billing. Stripe's webhook (signature-checked) is the only thing that changes a
    // plan; /billing/checkout starts a Checkout from a signed, short-lived link.
    if (pathname === "/billing/webhook" && request.method === "POST") return webhookResponse(request);
    if (pathname === "/billing/checkout" && request.method === "GET") return checkoutResponse(new URL(request.url), crypto.randomUUID());
    if (pathname === "/billing/done" && request.method === "GET") return donePage();
    if (pathname === "/billing/cancelled" && request.method === "GET") return cancelledPage();
    // Better Auth's own endpoints, plus the discovery documents clients read after a 401.
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) return auth.handler(request);

    if (request.method === "GET") {
      if (pathname === "/login") return loginPage();
      if (pathname === "/select-company") return selectCompanyPage(request, auth, env.AUTH_DB);
      if (pathname === "/consent") return consentPage(request, auth, env.AUTH_DB);
      if (pathname === "/") {
        return new Response("Stockroom Sales MCP server. Add https://<this address>/mcp as a connector in Claude or ChatGPT.\n", {
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
    }
    return new Response("Not found", { status: 404 });
  },

  /**
   * The queue consumer (step 12). Each message is one batch of an order import.
   * ack()   = finished with it: imported, recorded as failed rows, refused, or not ours.
   * retry() = a temporary problem (the database didn't answer): try again after a growing
   *           delay (10s, 20s, 40s). After max_retries it moves to the dead-letter queue.
   */
  async queue(batch: MessageBatch<unknown>) {
    const deadLetters = batch.queue.endsWith("-dlq");
    const events = batch.queue.includes("-events");
    for (const message of batch.messages) {
      try {
        if (events && deadLetters) {
          // An event or delivery that failed every retry: given up (the client can still poll).
          console.error("event message abandoned after retries:", (message.body as { kind?: string })?.kind ?? "unknown");
        } else if (events) await processEventMessage(message.body);
        else if (deadLetters) await recordDeadBatch(message.body);
        else await processImportBatch(message.body);
        message.ack();
      } catch (error) {
        // Only the error's type is logged: messages can quote row values.
        console.error("import batch failed, will retry:", error instanceof Error ? error.name : "unknown", `attempt ${message.attempts}`);
        message.retry({ delaySeconds: Math.min(300, 10 * 2 ** (message.attempts - 1)) });
      }
    }
  },
} satisfies ExportedHandler<Env>;

// The Durable Object class must be exported from the Worker's main module.
export { UserState } from "./user-state";
// The Workflow class must be exported from the main module too.
export { SalesReportWorkflow } from "./reports";

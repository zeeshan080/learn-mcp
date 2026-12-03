import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { createAuth, mcpResource } from "./auth";
import { evalTokenResponse } from "./eval-token";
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
  // The token's granted scopes, checked per tool (src/security.ts).
  tenant.scopes = String(claims.scope ?? "").split(" ").filter(Boolean);

  return handler.fetch(request, {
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
    // Better Auth's own endpoints, plus the discovery documents clients read after a 401.
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) return auth.handler(request);

    if (request.method === "GET") {
      if (pathname === "/login") return loginPage();
      if (pathname === "/select-company") return selectCompanyPage(request, auth, env.AUTH_DB);
      if (pathname === "/consent") return consentPage(request, auth, env.AUTH_DB);
      if (pathname === "/") {
        return new Response("Stockroom Inventory MCP server. Add https://<this address>/mcp as a connector in Claude or ChatGPT.\n", {
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

// The Durable Object class must be exported from the Worker's main module.
export { UserState } from "./user-state";
// The purchase-order approval Workflow (extra), exported from the main module too.
export { PurchaseOrderWorkflow } from "./purchasing";

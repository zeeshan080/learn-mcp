/**
 * Step 17: an eval-only sign-in for the automated evals (npm run evals).
 *
 * The Claude API's MCP connector needs an OAuth access token for our server. Instead of a person
 * signing in, the eval script asks this route for a short-lived token for ONE fixed eval user in
 * ONE dedicated eval company, which holds its own copy of the demo data. It's a documented risk
 * in SECURITY.md, with these controls:
 *   - it's OFF unless the EVAL_TOKEN_SECRET secret is set (404 otherwise), and that secret must
 *     be long; it's compared in constant time;
 *   - it can only ever mint a token for the eval user in the eval company, never a real user;
 *   - the token lasts 10 minutes and carries the normal scopes; every other check still applies
 *     (audience, row-level security, roles, confirmations).
 *
 * Step 18: a second eval company (B), so `npm run smoke:tenants` can prove on the live staging
 * server that one company can't see or change another's orders. And the route is refused in
 * production whatever the secret: only staging (and local tests) can ever mint these tokens.
 */
import { env } from "cloudflare:workers";
import { mcpResource } from "./auth";
import type { createAuth } from "./auth";

export const EVAL_USER_ID = "eval-user";
export const EVAL_ORG_ID = "eval-co";
/** The fixed eval companies: A for the evals, B for the cross-tenant check. Nothing else. */
const EVAL_COMPANIES = {
  a: { userId: EVAL_USER_ID, orgId: EVAL_ORG_ID, name: "Eval company", member: "eval-member" },
  b: { userId: "eval-user-b", orgId: "eval-co-b", name: "Eval company B", member: "eval-member-b" },
} as const;
const TOKEN_MINUTES = 10;

async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const digest = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

export async function evalTokenResponse(request: Request, auth: ReturnType<typeof createAuth>): Promise<Response> {
  const secret = String(env.EVAL_TOKEN_SECRET ?? "");
  if (env.ENVIRONMENT === "production" || secret.length < 32 || request.method !== "POST") return new Response("Not found", { status: 404 });
  const presented = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (!(await constantTimeEqual(presented, secret))) return new Response("Not found", { status: 404 });

  // Which eval company: A unless the body asks for {"company": "b"}. Anything else is refused.
  const body = (await request.json().catch(() => ({}))) as { company?: unknown };
  const which = body.company === undefined ? "a" : body.company;
  if (which !== "a" && which !== "b") return Response.json({ error: "company must be a or b" }, { status: 400 });
  const co = EVAL_COMPANIES[which];

  // The eval user and company exist only for this (created on first use, admin of its own company).
  const now = Date.now();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare("INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, 'Eval runner', ?, 0, ?, ?)").bind(co.userId, `${co.userId}@stockroom.invalid`, now, now),
    env.AUTH_DB.prepare("INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)").bind(co.orgId, co.name, co.orgId, now),
    env.AUTH_DB.prepare("INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'admin', ?)").bind(co.member, co.orgId, co.userId, now),
  ]);
  const exp = Math.floor(now / 1000) + TOKEN_MINUTES * 60;
  const { token } = await auth.api.signJWT({
    body: {
      payload: {
        sub: co.userId,
        org_id: co.orgId,
        azp: "stockroom-evals",
        scope: "inventory:read inventory:write",
        iss: `${env.BETTER_AUTH_URL}/api/auth`,
        aud: mcpResource(env.BETTER_AUTH_URL),
        exp,
      },
    },
  });
  console.log(JSON.stringify({ event: "eval_token_issued", user: co.userId, org: co.orgId, exp }));
  return Response.json({ token, expires_at: new Date(exp * 1000).toISOString() }, { headers: { "cache-control": "no-store" } });
}

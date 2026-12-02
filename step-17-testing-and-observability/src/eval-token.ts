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
 */
import { env } from "cloudflare:workers";
import { mcpResource } from "./auth";
import type { createAuth } from "./auth";

export const EVAL_USER_ID = "eval-user";
export const EVAL_ORG_ID = "eval-co";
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
  if (secret.length < 32 || request.method !== "POST") return new Response("Not found", { status: 404 });
  const presented = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (!(await constantTimeEqual(presented, secret))) return new Response("Not found", { status: 404 });

  // The eval user and company exist only for this (created on first use, admin of its own company).
  const now = Date.now();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare("INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, 'Eval runner', 'evals@stockroom.invalid', 0, ?, ?)").bind(EVAL_USER_ID, now, now),
    env.AUTH_DB.prepare("INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, 'Eval company', 'eval-co', ?)").bind(EVAL_ORG_ID, now),
    env.AUTH_DB.prepare("INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES ('eval-member', ?, ?, 'admin', ?)").bind(EVAL_ORG_ID, EVAL_USER_ID, now),
  ]);
  const exp = Math.floor(now / 1000) + TOKEN_MINUTES * 60;
  const { token } = await auth.api.signJWT({
    body: {
      payload: {
        sub: EVAL_USER_ID,
        org_id: EVAL_ORG_ID,
        azp: "stockroom-evals",
        scope: "sales:read sales:write",
        iss: `${env.BETTER_AUTH_URL}/api/auth`,
        aud: mcpResource(env.BETTER_AUTH_URL),
        exp,
      },
    },
  });
  console.log(JSON.stringify({ event: "eval_token_issued", user: EVAL_USER_ID, org: EVAL_ORG_ID, exp }));
  return Response.json({ token, expires_at: new Date(exp * 1000).toISOString() }, { headers: { "cache-control": "no-store" } });
}

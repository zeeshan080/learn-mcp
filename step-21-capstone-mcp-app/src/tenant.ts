/**
 * The tenant context: who is calling, for which company, with what role, and on which
 * tier. Resolved ONCE per request (index.ts) and handed to every tool.
 *
 * - The user is the verified token's `sub`.
 * - The company is the token's `org_id`, chosen by the person when they connected the AI
 *   app and written into the signed token by our auth server. A token speaks for one
 *   company for its whole life. It NEVER comes from a tool argument.
 * - Membership and role are read from the `member` table on EVERY request, never trusted
 *   from the token, so a removed member or a demoted admin is affected on the next call
 *   (closing the gap from book lesson 18.14, where a removed person's token kept working
 *   until it expired). Membership decides which company's data a call may touch; the role
 *   decides what the call may do there.
 * - The tier and database come from the `tenants` table (the catalog). No row means the
 *   shared tier.
 */
import type { Role } from "./auth";

export type Tier = "shared" | "dedicated";

/** The Hyperdrive bindings a tenant may be routed to (see wrangler.jsonc). */
// Step 21: one shared database (the enterprise tier wasn't chosen). A dedicated company would
// add its binding here and a row in the tenants catalog; until then any other name is refused.
export const DATABASE_BINDINGS = ["HYPERDRIVE"] as const;
export type DatabaseBinding = (typeof DATABASE_BINDINGS)[number];

export interface TenantContext {
  orgId: string;
  userId: string;
  role: Role;
  tier: Tier;
  /** Which Hyperdrive binding reaches this company's database. */
  database: DatabaseBinding;
  /** A fresh id for this request, carried into logs and (later) background work. */
  requestId: string;
  /** Step 16: the OAuth scopes the verified token was granted (checked per tool). */
  scopes?: string[];
}

/** The claims we read from a verified access token (see customAccessTokenClaims in auth.ts). */
export interface TokenClaims {
  sub?: unknown;
  org_id?: unknown;
}

const ROLES: readonly Role[] = ["admin", "member"];
const TIERS: readonly Tier[] = ["shared", "dedicated"];

/**
 * Returns the caller's tenant context, or null if the token names no company or the
 * person is no longer a member of it.
 */
export async function resolveTenant(db: D1Database, claims: TokenClaims, requestId: string): Promise<TenantContext | null> {
  const userId = typeof claims.sub === "string" ? claims.sub : "";
  const orgId = typeof claims.org_id === "string" ? claims.org_id : "";
  if (!userId || !orgId) return null;

  const row = await db
    .prepare(
      `SELECT m.role AS role, coalesce(t.tier, 'shared') AS tier, coalesce(t.database_binding, 'HYPERDRIVE') AS database
         FROM member m LEFT JOIN tenants t ON t.org_id = m.organizationId
        WHERE m.organizationId = ? AND m.userId = ?`,
    )
    .bind(orgId, userId)
    .first<{ role: string; tier: string; database: string }>();
  const role = ROLES.find((r) => r === row?.role);
  const tier = TIERS.find((t) => t === row?.tier);
  const database = DATABASE_BINDINGS.find((b) => b === row?.database);
  // An unknown role, tier or database name in the catalog is refused, never guessed.
  return role && tier && database ? { orgId, userId, role, tier, database, requestId } : null;
}

// ---- Helpers every later step reuses, so the company is always part of the name ----

/**
 * A Workers KV key inside this company's space: tenantKey(ctx, "settings") gives
 * "org:<orgId>:settings". Parts can't contain ":", so one company's key can never be
 * built to look like another's.
 */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (!parts.length) throw new Error("tenantKey needs at least one part");
  for (const part of parts) {
    if (!part || part.includes(":")) throw new Error(`Invalid key part: ${JSON.stringify(part)}`);
  }
  return ["org", ctx.orgId, ...parts].join(":");
}

/**
 * A Durable Object name for this person in this company ("org:<orgId>:user:<userId>"),
 * or for the company as a whole ("org:<orgId>"). Built only from the verified context.
 */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">, scope: "user" | "company" = "user"): string {
  return scope === "company" ? `org:${ctx.orgId}` : `org:${ctx.orgId}:user:${ctx.userId}`;
}

/**
 * What every queue message, Workflow run, task and event carries (steps 12 to 15), so the
 * handler can re-check membership before touching data, long after the request ended.
 */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export function tenantEnvelope(ctx: TenantContext): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}

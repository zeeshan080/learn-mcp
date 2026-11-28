/**
 * Who is calling, and for which company: resolved once per request, from the verified
 * access token plus a fresh database lookup.
 *
 * - The user ID is the token's `sub`.
 * - The company is the token's `org_id`, chosen by the person when they connected the AI
 *   app and written into the signed token by our auth server. It NEVER comes from a tool
 *   argument, so the model can't be talked into opening another company's data.
 * - The role is looked up in the `member` table on EVERY request, never trusted from the
 *   token, so removing someone or changing their role takes effect on their next call.
 */
import type { Role } from "./auth";

export interface Identity {
  userId: string;
  orgId: string;
  role: Role;
}

/** The claims we read from a verified access token (see customAccessTokenClaims in auth.ts). */
export interface TokenClaims {
  sub?: unknown;
  org_id?: unknown;
}

const ROLES: readonly Role[] = ["admin", "member"];

/**
 * Returns the caller's identity, or null if the token names no company or the person is
 * no longer a member of it.
 */
export async function resolveIdentity(db: D1Database, claims: TokenClaims): Promise<Identity | null> {
  const userId = typeof claims.sub === "string" ? claims.sub : "";
  const orgId = typeof claims.org_id === "string" ? claims.org_id : "";
  if (!userId || !orgId) return null;

  const row = await db
    .prepare("SELECT role FROM member WHERE organizationId = ? AND userId = ?")
    .bind(orgId, userId)
    .first<{ role: string }>();
  const role = ROLES.find((r) => r === row?.role);
  return role ? { userId, orgId, role } : null;
}

/**
 * The start of every KV key for this person's notes in this company. Built only from the
 * verified identity, so one user's prefix can never reach another user's notes.
 */
export function notesPrefix(identity: Identity): string {
  return `org:${identity.orgId}:user:${identity.userId}:note:`;
}

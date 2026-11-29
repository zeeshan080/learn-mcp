/**
 * Company tools: which companies I belong to, the company's settings, and its members.
 *
 * Everything here is scoped by the tenant context from the verified token. No function
 * takes a company or user ID from the model: people are named by email, and the company
 * is always ctx.orgId.
 */
import { env } from "cloudflare:workers";
import type { Auth, Role } from "./auth";
import { tenantKey, type TenantContext } from "./tenant";
import { forTenant } from "./tenant-db";

/** A problem the model can act on (403s, unknown people). Shown to the model as-is. */
export class CompanyError extends Error {}

function requireAdmin(ctx: TenantContext, action: string): void {
  // The role was read from the member table for THIS request (tenant.ts), never from the token.
  if (ctx.role !== "admin") {
    throw new CompanyError(`403 Forbidden: only company admins can ${action}, and your role in this company is '${ctx.role}'.`);
  }
}

// ---- list_my_companies -----------------------------------------------------------------

export async function listMyCompanies(ctx: TenantContext) {
  const { results } = await env.AUTH_DB.prepare(
    `SELECT o.id AS id, o.name AS name, m.role AS role, coalesce(t.tier, 'shared') AS tier
       FROM member m
       JOIN organization o ON o.id = m.organizationId
       LEFT JOIN tenants t ON t.org_id = o.id
      WHERE m.userId = ?
      ORDER BY lower(o.name)`,
  )
    .bind(ctx.userId)
    .all<{ id: string; name: string; role: string; tier: string }>();
  // IDs stay on the server: the model never needs them, and no tool would accept one.
  return results.map(({ id, ...company }) => ({ ...company, current: id === ctx.orgId }));
}

// ---- settings --------------------------------------------------------------------------

// A type (not an interface) so it can be returned as structuredContent, which must be a plain object.
export type CompanySettings = {
  currency: string;
  fiscal_year_start: number;
  sales_threshold: number;
};

const DEFAULTS: CompanySettings = { currency: "PKR", fiscal_year_start: 7, sales_threshold: 100000 };
const CACHE_SECONDS = 300;

export async function getSettings(ctx: TenantContext): Promise<CompanySettings & { source: "cache" | "database" }> {
  const key = tenantKey(ctx, "settings");
  const cached = await env.SETTINGS_CACHE.get<CompanySettings>(key, "json");
  if (cached) return { ...cached, source: "cache" };

  const settings = await forTenant(ctx, async (db) => {
    const { rows } = await db.query<{ currency: string; fiscal_year_start: number; sales_threshold: string }>(
      "SELECT currency, fiscal_year_start, sales_threshold FROM company_settings WHERE org_id = $1",
      [ctx.orgId],
    );
    const row = rows[0];
    return row ? { currency: row.currency, fiscal_year_start: row.fiscal_year_start, sales_threshold: Number(row.sales_threshold) } : DEFAULTS;
  });
  await env.SETTINGS_CACHE.put(key, JSON.stringify(settings), { expirationTtl: CACHE_SECONDS });
  return { ...settings, source: "database" };
}

export async function updateSettings(ctx: TenantContext, changes: Partial<CompanySettings>): Promise<CompanySettings> {
  requireAdmin(ctx, "change company settings");
  const settings = await forTenant(ctx, async (db) => {
    // Insert the company's row the first time; afterwards change only the fields given.
    const { rows } = await db.query<{ currency: string; fiscal_year_start: number; sales_threshold: string }>(
      `INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_by)
       VALUES ($1, coalesce($2, 'PKR'), coalesce($3, 7), coalesce($4, 100000), $5)
       ON CONFLICT (org_id) DO UPDATE SET
         currency          = coalesce($2, company_settings.currency),
         fiscal_year_start = coalesce($3, company_settings.fiscal_year_start),
         sales_threshold   = coalesce($4, company_settings.sales_threshold),
         updated_at = now(), updated_by = $5
       RETURNING currency, fiscal_year_start, sales_threshold`,
      [ctx.orgId, changes.currency ?? null, changes.fiscal_year_start ?? null, changes.sales_threshold ?? null, ctx.userId],
    );
    const row = rows[0]!;
    return { currency: row.currency, fiscal_year_start: row.fiscal_year_start, sales_threshold: Number(row.sales_threshold) };
  });
  // Clear the cached copy, so the next read sees the change.
  await env.SETTINGS_CACHE.delete(tenantKey(ctx, "settings"));
  return settings;
}

// ---- members ---------------------------------------------------------------------------

async function userByEmail(email: string) {
  return env.AUTH_DB.prepare("SELECT id, name, email FROM user WHERE lower(email) = lower(?)")
    .bind(email)
    .first<{ id: string; name: string; email: string }>();
}

/**
 * Adds an EXISTING account to this company, through Better Auth's organization plugin
 * (addMember), which checks the user exists and isn't already a member.
 *
 * Why not invite unknown emails and let them in when they sign up? Emails aren't verified
 * on this server (it can't send email yet), so anyone could sign up with an invited
 * address and walk into the company. Until email is verified, only existing accounts
 * can be added, by an admin who knows who they are.
 */
export async function inviteMember(ctx: TenantContext, auth: Auth, email: string, role: Role) {
  requireAdmin(ctx, "add members");
  const user = await userByEmail(email);
  if (!user) {
    throw new CompanyError(
      `No account uses ${email} yet. Ask them to create one at ${env.BETTER_AUTH_URL}/login, then add them again.`,
    );
  }
  const existing = await env.AUTH_DB.prepare("SELECT role FROM member WHERE organizationId = ? AND userId = ?")
    .bind(ctx.orgId, user.id)
    .first<{ role: string }>();
  if (existing) throw new CompanyError(`${user.email} is already in this company, as ${existing.role}.`);

  await auth.api.addMember({ body: { userId: user.id, role, organizationId: ctx.orgId } });
  return { name: user.name, email: user.email, role };
}

/**
 * Removes someone from this company. Their next call through any AI app is refused,
 * because every request re-checks membership (tenant.ts). Better Auth's own removeMember
 * needs a browser session, which an AI app's token isn't, so this deletes the membership
 * from Better Auth's member table directly, with our own safety rules.
 */
export async function removeMember(ctx: TenantContext, email: string) {
  requireAdmin(ctx, "remove members");
  const user = await userByEmail(email);
  const member = user
    ? await env.AUTH_DB.prepare("SELECT role FROM member WHERE organizationId = ? AND userId = ?").bind(ctx.orgId, user.id).first<{ role: string }>()
    : null;
  // The same answer whether the account doesn't exist or isn't in this company, so this
  // tool can't be used to find out who has an account.
  if (!user || !member) throw new CompanyError(`${email} isn't a member of this company.`);
  // Only an admin can remove, and nobody can remove themselves, so the admin doing the
  // removing always stays: a company can never be left without an admin this way.
  if (user.id === ctx.userId) throw new CompanyError("You can't remove yourself. Ask another admin to do it.");
  await env.AUTH_DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(ctx.orgId, user.id).run();
  return { email: user.email, removed: true as const };
}

/**
 * Helpers for work that runs AFTER the request that started it: queue consumers (step 12)
 * and Workflow steps (step 13).
 */
import { env } from "cloudflare:workers";
import { DATABASE_BINDINGS, type DatabaseBinding, type TenantContext, type TenantEnvelope } from "./tenant";

/** Which database a company lives in, from the tenants catalog (no person needed). */
export async function companyDatabase(orgId: string): Promise<DatabaseBinding> {
  const row = await env.AUTH_DB.prepare("SELECT database_binding FROM tenants WHERE org_id = ?").bind(orgId).first<{ database_binding: string }>();
  const binding = row?.database_binding ?? "HYPERDRIVE";
  return (DATABASE_BINDINGS as readonly string[]).includes(binding) ? (binding as DatabaseBinding) : "HYPERDRIVE";
}

/**
 * A context for the system's own work on the envelope's company: reading its data for a
 * report, or recording an outcome (refused, expired, a dead batch), when the person may no
 * longer be a member. Least privilege: role "member", and never used to decide who may act;
 * that is always re-checked with resolveTenant right before a consequential action.
 */
export async function serviceContext(envelope: TenantEnvelope): Promise<TenantContext> {
  const database = await companyDatabase(envelope.orgId);
  return { orgId: envelope.orgId, userId: envelope.userId, role: "member", tier: database === "HYPERDRIVE" ? "shared" : "dedicated", database, requestId: envelope.requestId };
}

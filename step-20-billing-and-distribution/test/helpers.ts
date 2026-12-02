import { env } from "cloudflare:workers";
import { forBilling } from "../src/billing";
import { expect } from "vitest";
import { serveMcp } from "../src/index";

const PROTOCOL_VERSION = "2026-07-28";
let nextId = 1;

export interface RpcReply {
  id: number;
  result?: any; // any: these tests read many different result shapes
  error?: { code: number; message: string };
}

/** A test person: their user ID, company ID and role. */
export interface TestUser {
  userId: string;
  orgId: string;
}

/**
 * Creates a person and puts them in a company with a role, straight in the auth database.
 * (In real use, signing up does this; see databaseHooks in src/auth.ts.)
 */
export async function addUser(
  name: string,
  orgId: string,
  role: "admin" | "member",
  tier: "shared" | "dedicated" = "shared",
  /** Step 20: the company's plan. Tests run on Team unless they test billing (a new company is on Free). */
  plan: "team" | "free" = "team",
): Promise<TestUser> {
  const userId = `user-${name.toLowerCase()}-${crypto.randomUUID().slice(0, 8)}`;
  const now = Date.now();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare("INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)")
      .bind(userId, name, `${userId}@example.com`, now, now),
    env.AUTH_DB.prepare("INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)")
      .bind(orgId, `${orgId} company`, orgId, now),
    env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
      .bind(crypto.randomUUID(), orgId, userId, role, now),
    // A dedicated company is routed to the enterprise database (see the tenants table).
    ...(tier === "dedicated"
      ? [env.AUTH_DB.prepare("INSERT OR IGNORE INTO tenants (org_id, tier, database_binding) VALUES (?, 'dedicated', 'HYPERDRIVE_ENTERPRISE')").bind(orgId)]
      : []),
  ]);
  if (plan === "team") {
    // As if the company had paid for Team: a row in company_plans, written under row-level
    // security for this company (ON CONFLICT: the first test to create the company sets it).
    await forBilling(orgId, (db) => db.query("INSERT INTO company_plans (org_id, plan_id, status) VALUES ($1, 'team', 'active') ON CONFLICT (org_id) DO NOTHING", [orgId]));
  }
  return { userId, orgId };
}

/** Changes a person's role in a company, as an admin would (e.g. demoting an admin). */
export async function setRole(user: TestUser, role: "admin" | "member"): Promise<void> {
  await env.AUTH_DB.prepare("UPDATE member SET role = ? WHERE organizationId = ? AND userId = ?").bind(role, user.orgId, user.userId).run();
}

/** The email addUser gave a test person. */
export const emailOf = (user: TestUser) => `${user.userId}@example.com`;

/** Removes a person from a company, as an admin would. */
export async function removeFromCompany(user: TestUser): Promise<void> {
  await env.AUTH_DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(user.orgId, user.userId).run();
}

/** The default person most tests act as: an admin of their own company. */
let defaultUser: TestUser | undefined;
async function getDefaultUser() {
  defaultUser ??= await addUser("Tester", `org-tester-${crypto.randomUUID().slice(0, 8)}`, "admin");
  return defaultUser;
}

/**
 * Sends one MCP request as `user`, the way Claude or ChatGPT would AFTER their token was
 * verified: it calls serveMcp with the claims a real token for that person would carry
 * (`sub` = user, `org_id` = company). Token checking itself is tested in auth.test.ts.
 */
export async function rpc(
  method: string,
  params: Record<string, unknown> = {},
  target?: string,
  user?: TestUser,
  /** Extensions this request declares (step 14: { "io.modelcontextprotocol/tasks": {} }). */
  extensions?: Record<string, unknown>,
  /** Step 16: other client capabilities (e.g. { elicitation: { form: {} } }) and token scopes. */
  options: { capabilities?: Record<string, unknown>; scope?: string } = {},
): Promise<RpcReply & { status: number }> {
  const as = user ?? (await getDefaultUser());
  const id = nextId++;
  const headers: Record<string, string> = {
    // Real requests always carry Host; the MCP handler checks it.
    host: "localhost:8787",
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": PROTOCOL_VERSION,
    "mcp-method": method,
  };
  if (target) headers["mcp-name"] = target;
  const request = new Request("http://localhost:8787/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": { ...(options.capabilities ?? {}), ...(extensions ? { extensions } : {}) },
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
        },
      },
    }),
  });
  // A test "token": its claims as the real sign-in guard would pass them on after verifying it.
  const response = await serveMcp(request, { sub: as.userId, org_id: as.orgId, scope: options.scope ?? "openid sales:read sales:write" });
  const reply = (await response.json()) as RpcReply;
  if (response.status === 200) expect(reply.id).toBe(id);
  return { ...reply, status: response.status };
}

/** Calls one tool as `user` (default: the test admin) and returns its result. */
export async function callTool(name: string, args: Record<string, unknown>, user?: TestUser, opts: { autoConfirm?: boolean } = {}) {
  let reply = await rpc("tools/call", { name, arguments: args }, name, user);
  expect(reply.error).toBeUndefined();
  // Step 16: destructive tools ask to confirm first. Older tests aren't about that, so answer
  // the two-call fallback here (type the word it names). test/security.test.ts checks the
  // confirmation itself, with autoConfirm: false.
  const text = reply.result?.content?.[0]?.text as string | undefined;
  if (opts.autoConfirm !== false && text?.startsWith("Confirmation needed")) {
    const token = text.match(/token: "([^"]+)"/)?.[1];
    const word = text.match(/Type (\S+) to confirm/)?.[1];
    reply = await rpc("tools/call", { name, arguments: { ...args, confirmation: { token, typed: word } } }, name, user);
    expect(reply.error).toBeUndefined();
  }
  return reply.result as {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: any; // any: each tool returns a different shape
  };
}

/**
 * Sign-in for Stockroom Inventory: Better Auth as the OAuth server that Claude and ChatGPT
 * sign people in through, storing its data in Cloudflare D1.
 *
 * This file only builds the configuration. It imports nothing from Cloudflare, so the
 * schema script (scripts/generate-auth-schema.ts) can build the same configuration in
 * Node and print the tables D1 needs.
 */
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";

/** The two roles a person can have in a company. */
export type Role = "admin" | "member";

export interface AuthConfig {
  /** The Worker's public address, e.g. https://learn-mcp-step-04.<you>.workers.dev (no trailing slash). */
  baseURL: string;
  /** A long random string that signs cookies and tokens. Kept as a Wrangler secret, never in git. */
  secret: string;
  /** Where Better Auth keeps users, sessions, companies and connected apps: D1 in the Worker. */
  database: D1Database | object;
}

/** The address of the MCP endpoint. Tokens are issued for this address only (the "audience"). */
export const mcpResource = (baseURL: string) => `${baseURL}/mcp`;

/**
 * How Better Auth fetches an AI app's Client ID Metadata Document (its public
 * description card, at the https address the app uses as its client_id).
 *
 * The CIMD plugin asks for a transport that never follows redirects and never reaches
 * private network addresses, so a fake "client" can't make our server request something
 * internal. On Cloudflare Workers, outgoing fetches run on Cloudflare's network, not
 * inside a private network of ours, and we refuse redirects and IP-address hosts here.
 */
const fetchClientMetadataResource: ClientMetadataResourceFetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.protocol !== "https:" || /^[\d.]+$|^\[/.test(url.hostname)) {
    return new Response("Only https addresses with a host name are fetched.", { status: 400 });
  }
  return fetch(url, { ...init, redirect: "manual" });
};

/** The IDs of every company this person belongs to, read fresh from the member table. */
async function companiesOf(db: D1Database, userId: string): Promise<string[]> {
  const { results } = await db
    .prepare("SELECT organizationId FROM member WHERE userId = ? LIMIT 100")
    .bind(userId)
    .all<{ organizationId: string }>();
  return results.map((r) => r.organizationId);
}

/** The company picked on /select-company, which the organization plugin keeps on the session. */
function activeCompanyOf(session: object): string | undefined {
  return (session as { activeOrganizationId?: string | null }).activeOrganizationId ?? undefined;
}

export function createAuth(config: AuthConfig) {
  const { baseURL, secret, database } = config;

  return betterAuth({
    appName: "Stockroom Inventory",
    baseURL,
    secret,
    database,
    // Better Auth's plain session-token endpoint is turned off: what it hands out could be
    // mistaken for an AI app's access token. AI apps get tokens only through OAuth.
    disabledPaths: ["/token"],
    // Cloudflare puts the visitor's real IP address in cf-connecting-ip (a visitor can't
    // forge it: Cloudflare overwrites it). Without this, Better Auth sees no IP on Workers and
    // puts EVERYONE in one rate-limit bucket, so five wrong passwords from anyone would lock
    // out sign-in for everybody.
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },
    // Email and password, the simplest sign-in. There's no email sending yet, so emails
    // aren't verified: anyone can sign up with any address (noted in NOTES.md).
    emailAndPassword: { enabled: true, autoSignIn: true, minPasswordLength: 8, maxPasswordLength: 128 },
    // Slows down password guessing. Counts live in D1, because a Worker's memory is
    // per copy and is forgotten at any time.
    rateLimit: {
      enabled: true,
      storage: "database",
      window: 60,
      max: 100,
      customRules: {
        "/sign-in/email": { window: 60, max: 5 },
        "/sign-up/email": { window: 60 * 60, max: 5 },
      },
    },
    databaseHooks: {
      user: {
        create: {
          // Every new person gets their own company, with themselves as its admin, so
          // every user belongs to a tenant from their very first sign-in.
          after: async (user, ctx) => {
            if (!ctx) return;
            const adapter = ctx.context.adapter;
            const company = await adapter.create<{ id: string }>({
              model: "organization",
              data: { name: `${user.name}'s company`, slug: `personal-${user.id}`.toLowerCase(), createdAt: new Date() },
            });
            await adapter.create({
              model: "member",
              data: { organizationId: company.id, userId: user.id, role: "admin" satisfies Role, createdAt: new Date() },
            });
          },
        },
      },
    },
    plugins: [
      // Companies (tenants), their members and each member's role.
      organization({ creatorRole: "admin" }),
      // Signs access tokens as JWTs, which the /mcp endpoint checks without a database call.
      jwt({ disableSettingJwtHeader: true }),
      // Makes Better Auth the OAuth server for this MCP server, and publishes the
      // discovery documents Claude and ChatGPT read after their first 401.
      mcp({
        resource: mcpResource(baseURL),
        loginPage: "/login",
        consentPage: "/consent",
        // After signing in and before approving, the person picks which company this
        // connection is for. Someone with only one company skips the choice.
        postLogin: {
          page: "/select-company",
          shouldRedirect: async ({ session, user, isContinuation }) => {
            const companies = await companiesOf(database as D1Database, user.id);
            if (isContinuation) {
              // Back from /select-company. The browser sent this request, so it proves
              // nothing by itself: check the chosen company really is one of theirs.
              return !companies.includes(activeCompanyOf(session) ?? "");
            }
            return companies.length !== 1;
          },
          // The company is stored with the person's approval, and from there copied into
          // every access token for this connection. Refuse if there is no valid choice.
          consentReferenceId: async ({ session, user }) => {
            const companies = await companiesOf(database as D1Database, user.id);
            const active = activeCompanyOf(session);
            if (active && companies.includes(active)) return active;
            if (companies.length === 1) return companies[0];
            throw new Error("Choose one of your companies before approving access.");
          },
        },
        // The company goes INSIDE the signed token, so tools read it from a verified
        // token, never from anything the model types.
        customAccessTokenClaims: ({ referenceId }) => ({ org_id: referenceId }),
        // AI apps that publish a Client ID Metadata Document use that (cimd, below).
        // Older ones may still register themselves (Dynamic Client Registration), which
        // the 2026-07-28 spec deprecates but still allows. Either way, the person still
        // has to sign in and approve.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // Claude asks for every advertised scope at once; one refused scope fails the
        // whole connection, so a new client may ask for all of these.
        // Per-tool scopes. inventory:read for reading tools, inventory:write for changing ones.
        clientRegistrationDefaultScopes: ["openid", "profile", "email", "offline_access", "inventory:read", "inventory:write"],
        // Advertised in /.well-known/oauth-protected-resource as scopes_supported.
        scopes: ["openid", "profile", "email", "offline_access", "inventory:read", "inventory:write"],
        // Web apps (claude.ai, ChatGPT) return to an https address; apps on a person's own
        // computer (Claude Code, desktop tools) return to a local one. Infer which from the address.
        clientRegistrationDefaultApplicationType: "infer",
      }),
      cimd({ fetchClientMetadataResource, metadataProfile: "mcp-2026-07-28" }),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;

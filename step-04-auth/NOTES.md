# Step 04: Sign-in, companies and roles — my notes

**Live MCP URL:** https://learn-mcp-step-04.zeeshan080.workers.dev/mcp

**Project defence video:** _(link to add after recording)_

## What I built

The notes server from steps 2 and 3, now behind sign-in, with every person in a company (a tenant) with a role.

- **Sign-in with OAuth.** Better Auth 1.7.28 is the OAuth server, with its MCP plugin. Its data (users, sessions, companies, members, connected apps, signing keys) lives in Cloudflare D1 (`learn-mcp-auth`). People sign in with email and password.
- **A company for everyone.** Creating an account also creates "<name>'s company", with the new person as `admin` (organization plugin).
- **Choosing a company.** Someone in several companies picks one on `/select-company` when they connect an AI app. Someone in one company skips this.
- **Private notes.** Every note's KV key starts with `org:<orgId>:user:<userId>:note:`, and listing only reads that prefix. People see only their own notes, in the company they connected with.
- **An admin-only tool.** `list_company_members` shows the company's people and roles. A `member` gets "403 Forbidden: only company admins can list members…".

| Tool | Who can use it |
| --- | --- |
| `list_notes`, `get_note`, `create_note`, `delete_note` | Anyone signed in, on their own notes only |
| `list_company_members` | Company admins only |
| `note://{id}` resources and the `summarize_notes` prompt | Anyone signed in, on their own notes only |

It works in Claude (`claude.png`) and ChatGPT (`chatgpt.png`).

## How signing in works

1. The AI app calls `/mcp` with no token and gets **401**, with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`.
2. That document names our auth server (`/api/auth`), whose metadata lists the sign-in, token and registration addresses.
3. The app identifies itself. Both apps used a **Client ID Metadata Document**, which I checked in the live database: Claude's client ID is `https://claude.ai/oauth/mcp-oauth-client-metadata` and ChatGPT's is `https://chatgpt.com/oauth/client.json`. Dynamic Client Registration is still switched on as the fallback the spec allows, but neither app needed it.
4. The person signs in on `/login`, chooses a company on `/select-company` if they have several, and approves on `/consent`.
5. Better Auth gives the app an access token (a signed JWT) whose `sub` is the user, whose audience (`aud`) is this server's `/mcp`, and which carries the chosen company as `org_id`.
6. Every `/mcp` request is checked by `requireMcpAuth`: signature, issuer, audience and expiry. Then `src/tenant.ts` looks up the person's role in that company in the `member` table.

## One tool, end to end: `get_note`

1. Claude sends `tools/call` for `get_note` with `{ "id": "..." }` and the bearer token.
2. `src/index.ts`: `requireMcpAuth` verifies the token and passes its claims to `serveMcp`.
3. `src/tenant.ts`: `resolveIdentity` takes `sub` as the user and `org_id` as the company, then looks up the role in D1. No membership means **403**, before any tool runs.
4. The handler builds a fresh MCP server for this request with `createServer(identity)` (`src/server.ts`). The input schema checks that the ID is 13 lowercase letters or digits.
5. The tool reads `org:<orgId>:user:<userId>:note:<id>` from KV (`src/notes.ts`). The prefix comes only from the verified identity.
6. The model gets a short text answer plus `structuredContent`. A note belonging to someone else simply isn't found: "No note has the ID '...'. Use list_notes…".

## My tenant-isolation decision: the company comes only from the verified token

- **Where the company comes from:** the person chooses it while connecting, our auth server writes it into the signed access token as `org_id` (`customAccessTokenClaims` in `src/auth.ts`), and `requireMcpAuth` verifies the token. **No tool, resource or prompt takes a company or user ID as input**, so the model can't be talked into opening another company's notes.
- **What stops another company's data from coming back:** every KV key is built from that verified identity (`notesPrefix` in `src/tenant.ts`), and `list_notes` only lists that prefix. The role is looked up in the database on every request, so a removed person loses access on their next call, even with a token that hasn't expired.
- **Which tests prove it:** `test/tenant-isolation.test.ts`. A user in another company, and a colleague in the same company, can't list, read, delete or open each other's notes through tools or `note://` resources. A member gets 403 from the admin tool. A removed member's next call is refused. A token naming a company the person isn't in is refused.

I also ran the whole flow by hand on my computer (register an app, two people sign up, approve, get tokens, call tools), including adding Sara to Ali's company as a member and then removing her. Her same token was refused on the very next call.

## Changes I made to what was planned or proposed

- **Choosing the company from the member table.** The first version set the chosen company when the session was created, and expected new people to skip `/select-company`. In testing, a brand-new person with one company was still sent to choose. The company is now decided from the `member` table every time: one company is chosen automatically, several means asking, and a choice coming back from the page is re-checked as a real membership, because the browser sends that request and could fake it.
- **Better Auth starts on the first request, not at start-up.** Better Auth does some setup that Cloudflare doesn't allow outside a request, and logged an error at start-up. It is now built lazily on the first request.
- **Local apps can register.** Better Auth refused `http://localhost` return addresses until I set `clientRegistrationDefaultApplicationType: "infer"`, which apps on a person's own computer (such as Claude Code) need.
- **The Allow page shows where you'll be sent back to** (from the security review below).
- **No "notes changed" notification any more.** In step 3, creating or deleting a note told every listening app that the list had changed. With private notes, that would tell other people, even in other companies, that *someone* changed something. It returns in step 15 with the tenant attached.

## Security review

| Area | What I checked |
| --- | --- |
| Token validation | `requireMcpAuth` checks signature (against Better Auth's own keys), issuer, audience (must be this server's `/mcp`) and expiry. Better Auth's plain `/token` endpoint is disabled, so a session token can't be passed off as an access token |
| Redirect URIs | Only the app's registered return addresses are allowed. Because an app that registers itself can choose any name (even "Claude"), the Allow page also shows the address you'll be sent back to, such as `claude.ai` |
| Secrets | `BETTER_AUTH_SECRET` is set with `wrangler secret put` in production and kept in `.dev.vars` locally, which git ignores. I checked that no committed file contains it. `.dev.vars.example` has placeholders only |
| CORS | `/mcp` only accepts bearer tokens, never cookies, so open CORS there can't be used to act as a signed-in browser. Better Auth only accepts form posts whose Origin is our own address |
| Pages | Every name shown (people, companies, apps) is HTML-escaped. Pages send `X-Frame-Options: DENY` so other sites can't frame them, and `Cache-Control: no-store` |
| Guessing passwords | At most 5 sign-ins per minute and 5 sign-ups per hour per address, counted in D1 (not memory) |
| CIMD fetching | Only `https` addresses with real host names are fetched, and redirects are never followed |
| Preview addresses | Switched off (`preview_urls: false`), so the Worker answers at one address only |

**Known gap:** email addresses are **not verified**, because the server can't send email yet. Anyone can sign up with any address. Today that only gets them their own empty company, but it must be fixed before adding invitations by email.

## SSO and Enterprise-Managed Authorization (optional prompt 9, not built)

I skipped building SSO for now to keep time for the later steps. I have built SSO with Better Auth before (my own `auth-sso` project).

- **SSO** (`@better-auth/sso`) lets a person **sign in** with their company's identity provider (Okta, Microsoft Entra ID) over OIDC or SAML. It answers *who* the person is. Our server still decides which company and role they have, and the person still approves each AI app on our Allow page.
- **Enterprise-Managed Authorization** goes further. The company's identity provider decides **which employees may use our server**, and gives the AI app a signed pass (an **ID-JAG**). The app trades that pass with our auth server for an ordinary access token, so **nobody clicks an Allow page**: an IT admin decides once for the whole company.

To accept an ID-JAG, our auth server would need to:

1. Accept the token-exchange request carrying the ID-JAG.
2. Verify it against the identity provider's **published keys (JWKS)**, and check its **issuer** (a provider linked to one of our companies), **audience** (our auth server), and **expiry**.
3. Map its **subject** (and email, for existing accounts) to one of our users, and its provider to that user's **company**, then check membership as usual.
4. Issue **our own** access token for `/mcp`, with `org_id` set, never passing the identity provider's token on.

Better Auth 1.7.28 doesn't support ID-JAG yet. Its OAuth provider only knows the device grant among the extension grants. There is an unofficial community package (`better-auth-id-jag`), but the step says to build it only once Better Auth supports it.

## How to run, test and deploy

```bash
cd step-04-auth
npm install
cp .dev.vars.example .dev.vars   # then put a long random secret in it
npm run db:migrate:local         # creates Better Auth's tables in the local D1
npm run dev                      # http://localhost:8787/mcp
npm test                         # 23 tests in the Workers runtime
npm run typecheck                # wrangler types && tsc
```

First deploy (done once):

```bash
npx wrangler d1 create learn-mcp-auth            # then put its id in wrangler.jsonc
npm run db:migrate:remote
openssl rand -base64 32 | npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
```

After changing Better Auth plugins in `src/auth.ts`, run `npm run auth:schema` to regenerate `migrations/0001_better_auth.sql` (or add a new migration file), then apply it locally and remotely.

## Fix added on 30 November 2026 (found in step 10)

Better Auth is built on a server copy's first request and starts its setup in the background. If that first request was one that doesn't wait for it (a visit to `/`, `/login` or an unknown path), Cloudflare dropped the half-finished setup when the request ended, and every later request in that copy crashed with error 1101. `src/index.ts` now waits for the setup (`auth.$context`) on every request, and throws away a failed setup so the next request starts again. See step 10's NOTES.md for how it was found.

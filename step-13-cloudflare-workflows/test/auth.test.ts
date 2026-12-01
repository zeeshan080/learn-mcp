import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

/** Sends a request to the Worker exactly as it would arrive from the internet. */
function send(path: string, init?: RequestInit) {
  return exports.default.fetch(`http://localhost:8787${path}`, init);
}

describe("sign-in and discovery", () => {
  it("answers /mcp without a token with 401 and where to find the sign-in details", async () => {
    const response = await send("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(
      'resource_metadata="http://localhost:8787/.well-known/oauth-protected-resource/mcp"',
    );
  });

  it("refuses a made-up token", async () => {
    const response = await send("/mcp", {
      method: "POST",
      headers: { authorization: "Bearer not-a-real-token", "content-type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(401);
  });

  it("publishes the protected-resource document pointing at our auth server", async () => {
    const doc = (await (await send("/.well-known/oauth-protected-resource/mcp")).json()) as Record<string, unknown>;
    expect(doc.resource).toBe("http://localhost:8787/mcp");
    expect(doc.authorization_servers).toEqual(["http://localhost:8787/api/auth"]);
  });

  it("advertises Client ID Metadata Documents, with Dynamic Client Registration as the fallback", async () => {
    const doc = (await (await send("/.well-known/oauth-authorization-server/api/auth")).json()) as Record<string, unknown>;
    expect(doc.client_id_metadata_document_supported).toBe(true);
    expect(doc.registration_endpoint).toBe("http://localhost:8787/api/auth/oauth2/register");
    expect(doc.code_challenge_methods_supported).toEqual(["S256"]);
  });

  it("gives every new account its own company, with the new person as admin", async () => {
    const response = await send("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost:8787" },
      body: JSON.stringify({ name: "New Person", email: `new-${crypto.randomUUID()}@example.com`, password: "a-long-password" }),
    });
    expect(response.status).toBe(200);
    const { user } = (await response.json()) as { user: { id: string } };

    const membership = await env.AUTH_DB.prepare(
      "SELECT m.role AS role, o.name AS name FROM member m JOIN organization o ON o.id = m.organizationId WHERE m.userId = ?",
    )
      .bind(user.id)
      .all<{ role: string; name: string }>();
    expect(membership.results).toEqual([{ role: "admin", name: "New Person's company" }]);
  });

  it("serves the sign-in page, which can't be framed by another site", async () => {
    const response = await send("/login");
    expect(response.status).toBe(200);
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(await response.text()).toContain("Sign in");
  });
});

/** Step 17: the eval-only sign-in route (src/eval-token.ts). */
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import worker from "../src/index";

const BASE = "http://localhost:8787";
const askToken = (secret: string | null, method = "POST", body?: unknown) =>
  worker.fetch(new Request(`${BASE}/internal/eval-token`, { method, headers: secret ? { authorization: `Bearer ${secret}` } : {}, body: body === undefined ? undefined : JSON.stringify(body) }));
const claimsOf = (token: string) => JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));

describe("the eval token route", () => {
  it("answers 404 (as if it didn't exist) without the right secret, or to GET", async () => {
    expect((await askToken(null)).status).toBe(404);
    expect((await askToken("wrong-secret-of-a-reasonable-length-0123456789")).status).toBe(404);
    expect((await askToken(env.EVAL_TOKEN_SECRET, "GET")).status).toBe(404);
  });

  it("with the secret, mints a 10-minute token for the eval user in the eval company only, which the real guard accepts", async () => {
    const response = await askToken(env.EVAL_TOKEN_SECRET);
    expect(response.status).toBe(200);
    const { token, expires_at } = (await response.json()) as { token: string; expires_at: string };
    const claims = JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
    expect(claims).toMatchObject({ sub: "eval-user", org_id: "eval-co", azp: "stockroom-evals", scope: "inventory:read inventory:write", aud: `${BASE}/mcp` });
    const minutes = (Date.parse(expires_at) - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(9);
    expect(minutes).toBeLessThanOrEqual(10);

    const mcp = await worker.fetch(
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: { host: "localhost:8787", authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "list_my_companies" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_my_companies", arguments: {}, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "evals", version: "1" } } } }),
      }),
    );
    expect(mcp.status).toBe(200);
    const body = await mcp.text();
    expect(body).toContain("Eval company");
    expect(body).not.toMatch(/test-a|test-b|test-w/); // only the eval company
  });

  // Step 18
  it("mints for eval company B only when asked, and refuses any other company", async () => {
    const b = await askToken(env.EVAL_TOKEN_SECRET, "POST", { company: "b" });
    expect(b.status).toBe(200);
    expect(claimsOf(((await b.json()) as { token: string }).token)).toMatchObject({ sub: "eval-user-b", org_id: "eval-co-b" });
    for (const company of ["c", "eval-co", "test-a", 1]) {
      expect((await askToken(env.EVAL_TOKEN_SECRET, "POST", { company })).status).toBe(400);
    }
  });

  it("is switched off in production even with the right secret", async () => {
    const vars = env as unknown as { ENVIRONMENT: string };
    const before = vars.ENVIRONMENT;
    vars.ENVIRONMENT = "production";
    try {
      expect((await askToken(env.EVAL_TOKEN_SECRET)).status).toBe(404);
    } finally {
      vars.ENVIRONMENT = before;
    }
    expect((await askToken(env.EVAL_TOKEN_SECRET)).status).toBe(200);
  });
});

import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

/**
 * Sends one MCP tools/call request to the Worker, the way Claude or ChatGPT would.
 * Since the 2026-07-28 spec there is no handshake: every request carries its own
 * protocol version and client details in `_meta`, and names its method in headers.
 */
async function callTool(id: number, name: string, args: Record<string, unknown>) {
  const response = await exports.default.fetch("http://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
        },
      },
    }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as {
    id: number;
    result: { isError?: boolean; structuredContent?: { greeting?: string } };
  };
}

describe("the server keeps no state between requests", () => {
  it("answers 20 greet calls sent at the same moment, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Customer ${i + 1}`);

    // Fire all 20 requests at once, so they overlap inside the same Worker.
    const replies = await Promise.all(names.map((name, i) => callTool(i + 1, "greet", { name })));

    replies.forEach((reply, i) => {
      expect(reply.id).toBe(i + 1);
      expect(reply.result.isError).toBeFalsy();
      expect(reply.result.structuredContent?.greeting).toBe(`Hello, ${names[i]}! Welcome to Stockroom.`);
    });
  });

  it("rejects a bad timezone with a clear, recoverable error", async () => {
    const reply = await callTool(99, "get_time", { timezone: "Mars/Base" });
    expect(reply.result.isError).toBe(true);
  });
});

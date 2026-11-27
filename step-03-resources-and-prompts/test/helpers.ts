import { exports } from "cloudflare:workers";
import { expect } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";
let nextId = 1;

export interface RpcReply {
  id: number;
  result?: any; // any: these tests read many different result shapes
  error?: { code: number; message: string };
}

/**
 * Sends one MCP request to the Worker, the way Claude or ChatGPT would.
 * Since the 2026-07-28 spec there is no handshake: every request carries its own
 * protocol version and client details in `_meta`, and names its method (and, for
 * tools, prompts and resources, the target) in headers.
 */
export async function rpc(method: string, params: Record<string, unknown> = {}, target?: string): Promise<RpcReply> {
  const id = nextId++;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": PROTOCOL_VERSION,
    "mcp-method": method,
  };
  if (target) headers["mcp-name"] = target;
  const response = await exports.default.fetch("http://example.com/mcp", {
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
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
        },
      },
    }),
  });
  const reply = (await response.json()) as RpcReply;
  expect(reply.id).toBe(id);
  return reply;
}

/** Calls one tool and returns its result. */
export async function callTool(name: string, args: Record<string, unknown>) {
  const reply = await rpc("tools/call", { name, arguments: args }, name);
  expect(reply.error).toBeUndefined();
  return reply.result as {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: any; // any: each tool returns a different shape
  };
}

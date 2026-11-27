import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

interface ToolReply {
  id: number;
  result: {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: Record<string, any>; // any: these tests read several different result shapes
  };
}

let nextId = 1;

/**
 * Sends one MCP tools/call request to the Worker, the way Claude or ChatGPT would.
 * Since the 2026-07-28 spec there is no handshake: every request carries its own
 * protocol version and client details in `_meta`, and names its method in headers.
 */
async function callTool(name: string, args: Record<string, unknown>): Promise<ToolReply> {
  const id = nextId++;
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
  const reply = (await response.json()) as ToolReply;
  expect(reply.id).toBe(id);
  return reply;
}

describe("notes tools", () => {
  it("create, read, list and delete a note", async () => {
    const created = await callTool("create_note", {
      account: "Karachi Foods",
      kind: "call",
      text: "Called Ali, wants a price list by Friday.",
    });
    expect(created.result.isError).toBeFalsy();
    const id = created.result.structuredContent?.note.id as string;
    expect(id).toMatch(/^[0-9a-z]{13}$/);

    const read = await callTool("get_note", { id });
    expect(read.result.structuredContent?.note.text).toBe("Called Ali, wants a price list by Friday.");

    // Account filter is not case-sensitive.
    const listed = await callTool("list_notes", { account: "karachi foods" });
    expect(listed.result.structuredContent?.notes.map((n: { id: string }) => n.id)).toContain(id);

    const deleted = await callTool("delete_note", { id });
    expect(deleted.result.structuredContent).toEqual({ deleted: true, id });

    const gone = await callTool("get_note", { id });
    expect(gone.result.isError).toBe(true);
    expect(gone.result.content[0]?.text).toContain("list_notes");
  });

  it("lists newest first and filters by kind", async () => {
    const first = await callTool("create_note", { account: "Lahore Traders", kind: "email", text: "Sent the catalogue." });
    const second = await callTool("create_note", { account: "Lahore Traders", kind: "visit", text: "Visited the shop." });
    const all = await callTool("list_notes", { account: "Lahore Traders" });
    const ids = all.result.structuredContent?.notes.map((n: { id: string }) => n.id);
    expect(ids).toEqual([second.result.structuredContent?.note.id, first.result.structuredContent?.note.id]);

    const visits = await callTool("list_notes", { account: "Lahore Traders", kind: "visit" });
    expect(visits.result.structuredContent?.matched).toBe(1);
  });

  it("returns clear, recoverable errors for bad input", async () => {
    const badKind = await callTool("create_note", { account: "Karachi Foods", kind: "fax", text: "Hello" });
    expect(badKind.result.isError).toBe(true);

    const emptyText = await callTool("create_note", { account: "Karachi Foods", kind: "call", text: "   " });
    expect(emptyText.result.isError).toBe(true);

    const badId = await callTool("get_note", { id: "not-an-id" });
    expect(badId.result.isError).toBe(true);
    expect(badId.result.content[0]?.text).toContain("13 lowercase letters or digits");

    const missing = await callTool("delete_note", { id: "0000000000000" });
    expect(missing.result.isError).toBe(true);
    expect(missing.result.content[0]?.text).toContain("nothing was deleted");
  });

  it("keeps no state in memory: 20 notes saved at the same moment each come back intact", async () => {
    const texts = Array.from({ length: 20 }, (_, i) => `Note number ${i + 1}`);
    const created = await Promise.all(texts.map((text) => callTool("create_note", { account: "Busy Account", kind: "other", text })));
    const ids = created.map((c) => c.result.structuredContent?.note.id as string);
    expect(new Set(ids).size).toBe(20);

    const read = await Promise.all(ids.map((id) => callTool("get_note", { id })));
    read.forEach((r, i) => expect(r.result.structuredContent?.note.text).toBe(texts[i]));
  });
});

/**
 * ⚠️ A DELIBERATELY BAD tool, kept only to compare with the real create_note in server.ts.
 * It is NOT registered on the server. See design-comparison.md for what is wrong with it.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

export function registerBadNotesTool(server: McpServer): void {
  server.registerTool(
    // 1. Vague name: "notes" could mean list, read, save or delete.
    "notes",
    {
      // 2. No description, so the model has to guess what it does and when to use it.
      // 3. Loose schema: one free-text "data" field with no limits, no structure, no hints.
      inputSchema: z.object({ data: z.string() }),
      // 4. No annotations, so hosts must assume the worst: it might delete things.
    },
    async ({ data }) => {
      // 5. Doubles as "save" AND "delete", depending on what the text happens to start with.
      if (data.startsWith("delete ")) {
        await env.NOTES.delete(`note:${data.slice(7)}`);
      } else {
        await env.NOTES.put(`note:${Date.now()}`, data);
      }
      // 6. Says "ok" and nothing else: no ID, so the model can't refer to what it saved.
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}

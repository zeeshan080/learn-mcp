import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/** Times are shown in Pakistan time (where I work) unless the caller asks for another timezone. */
export const DEFAULT_TIMEZONE = "Asia/Karachi";

/** True if the runtime knows this IANA timezone name (e.g. "Europe/London"). */
function isKnownTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Builds a brand-new MCP server with its tools.
 *
 * This is the factory that createMcpHandler calls once for EVERY request (see index.ts).
 * Because each request gets its own server, nothing from one caller can leak into the
 * next one, and any copy of the Worker can answer any request.
 */
export function createServer(): McpServer {
  const server = new McpServer({ name: "stockroom-hello", version: "0.1.0" });

  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Say hello to a person by name. Use this when the user asks you to greet, welcome or say hello to someone.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1, "A name is required.")
          .max(100, "Names can be at most 100 characters.")
          .describe("The name of the person to greet, for example 'Ayesha'."),
      }),
      outputSchema: z.object({ greeting: z.string() }),
      // Read-only and harmless: it changes nothing and talks to no outside system.
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Get the current date and time. Defaults to Pakistan time (Asia/Karachi). Pass an IANA timezone, such as 'Europe/London' or 'America/New_York', to get the time somewhere else.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .max(64)
          .refine(isKnownTimezone, {
            message: "Unknown timezone. Use an IANA name such as 'Asia/Karachi', 'Europe/London' or 'UTC'.",
          })
          .optional()
          .describe("Optional IANA timezone name. Leave it out for Pakistan time (Asia/Karachi)."),
      }),
      outputSchema: z.object({
        timezone: z.string(),
        localTime: z.string(),
        utcTime: z.string(),
      }),
      // Read-only, but the answer changes every time it is called, so it is not idempotent.
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ timezone }) => {
      const zone = timezone ?? DEFAULT_TIMEZONE;
      const now = new Date();
      const localTime = new Intl.DateTimeFormat("en-GB", {
        timeZone: zone,
        dateStyle: "full",
        timeStyle: "long",
      }).format(now);
      const result = { timezone: zone, localTime, utcTime: now.toISOString() };
      return {
        content: [{ type: "text", text: `It is ${localTime} in ${zone}.` }],
        structuredContent: result,
      };
    },
  );

  return server;
}

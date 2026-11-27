import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Prompts are ready-made requests that the PERSON picks, usually from a "/" or "+" menu.
 * The handler only builds the message; it does nothing itself and reads no data.
 * The model then does the work with the notes tools and resources.
 */
export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize this week's notes",
      description: "Ask for a summary of the last 7 days of account notes, for one customer account or for all of them.",
      // Prompt arguments are always strings in MCP.
      argsSchema: z.object({
        account: z
          .string()
          .trim()
          .max(100)
          .optional()
          .describe("A customer account, e.g. 'Karachi Foods'. Leave empty to summarize every account."),
      }),
    },
    ({ account }) => {
      const scope = account ? `for the account "${account}"` : "for all accounts";
      const listCall = account ? `list_notes with account "${account}"` : "list_notes";
      return {
        description: `Summary of this week's notes ${scope}`,
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                `Summarize the account notes from the last 7 days ${scope}.`,
                "",
                `1. Use ${listCall} to find the notes, and keep only those whose createdAt falls in the last 7 days.`,
                "2. Use get_note (or read the note:// resource) for any note whose preview is cut short.",
                "3. Group the summary by account. For each account, give one or two lines on what happened.",
                "4. End with a list of follow-ups that people promised, with any due dates mentioned.",
                "",
                "If there are no notes from the last 7 days, say so plainly instead of summarizing older notes.",
              ].join("\n"),
            },
          },
        ],
      };
    },
  );
}

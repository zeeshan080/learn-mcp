import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { createNote, deleteNote, getNote, listNotes, NOTE_ID_PATTERN, NOTE_KINDS } from "./notes";
import { registerPrompts } from "./prompts";
import { registerNoteResources } from "./resources";
import { notesPrefix, type Identity } from "./tenant";

// ---- Shared pieces of the schemas, so every tool describes them the same way ----

const noteId = z
  .string()
  .trim()
  .regex(NOTE_ID_PATTERN, "A note ID is 13 lowercase letters or digits, as returned by list_notes or create_note.")
  .describe("The note's ID, as returned by list_notes or create_note, e.g. '2wq8m0zk1a7bc'.");

const account = z
  .string()
  .trim()
  .min(1, "An account name is required.")
  .max(100, "Account names can be at most 100 characters.");

const kind = z.enum(NOTE_KINDS);

const noteShape = z.object({
  id: z.string(),
  account: z.string(),
  kind,
  text: z.string(),
  createdAt: z.string().describe("When the note was saved, in ISO 8601 (UTC)."),
});

const summaryShape = z.object({
  id: z.string(),
  account: z.string(),
  kind,
  createdAt: z.string(),
  preview: z.string().describe("The first 80 characters of the note."),
});

// ---- Small helpers for the two kinds of reply ----

/** A successful reply: a short sentence for people, plus typed data for the model and apps. */
function ok<T extends Record<string, unknown>>(summary: string, data: T) {
  return { content: [{ type: "text" as const, text: summary }], structuredContent: data };
}

/**
 * A problem the model can fix itself. It is returned (isError: true), not thrown, so the
 * model reads the message and can try again differently instead of the call just failing.
 */
function problem(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

/** Runs a tool body, turning an unexpected storage failure into a clear, retryable error. */
async function guard<T>(body: () => Promise<T>) {
  try {
    return await body();
  } catch (error) {
    console.error("notes tool failed", error);
    return problem("The notes store is not answering right now. Wait a moment and try again.");
  }
}

/**
 * Builds a brand-new MCP server for ONE request, for the person and company in `identity`
 * (resolved from the verified token in index.ts). Every tool below works only inside that
 * person's own notes prefix, and no tool takes a user or company ID as input.
 *
 * This is why the server is created per request: it is built knowing who is asking.
 * A single shared server would have to be told who is calling some other way, and one
 * mistake there would hand one company's notes to another.
 */
export function createServer(identity: Identity): McpServer {
  const server = new McpServer({ name: "stockroom-notes", version: "0.4.0" });
  const prefix = notesPrefix(identity);

  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "List saved account notes, newest first, as short previews with their IDs. Filter by customer account and/or kind of contact. Use get_note to read one note in full.",
      inputSchema: z.object({
        account: account
          .optional()
          .describe("Only notes for this customer account, e.g. 'Karachi Foods'. Not case-sensitive. Leave out for all accounts."),
        kind: kind.optional().describe("Only notes of this kind of contact. Leave out for every kind."),
        limit: z.number().int().min(1).max(50).default(20).describe("How many notes to return, 1 to 50. Defaults to 20."),
      }),
      outputSchema: z.object({
        notes: z.array(summaryShape),
        matched: z.number().int().describe("How many notes matched the filters in total."),
        searchLimitReached: z.boolean().describe("True if only the newest 1,000 notes were searched."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) =>
      guard(async () => {
        const result = await listNotes(env.NOTES, prefix, args);
        if (result.matched === 0) {
          return ok("No notes match. Try without filters, or create one with create_note.", result);
        }
        const shown = result.notes.length;
        const lines = result.notes.map((n) => `- ${n.id} | ${n.account} | ${n.kind} | ${n.createdAt.slice(0, 10)} | ${n.preview}`);
        const more = result.matched > shown ? ` Showing the newest ${shown} of ${result.matched}; filter by account or kind, or raise limit, to see others.` : "";
        const capped = result.searchLimitReached ? " Only the newest 1,000 notes were searched." : "";
        return ok(`${shown} note(s):\n${lines.join("\n")}\n${more}${capped}`.trim(), result);
      }),
  );

  server.registerTool(
    "get_note",
    {
      title: "Read one note",
      description:
        "Read one account note in full by its ID. If you don't have the ID, find it first with list_notes.",
      inputSchema: z.object({ id: noteId }),
      outputSchema: z.object({ note: noteShape }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) =>
      guard(async () => {
        const note = await getNote(env.NOTES, prefix, id);
        if (!note) return problem(`No note has the ID '${id}'. Use list_notes to see the IDs of saved notes.`);
        return ok(`${note.account} (${note.kind}, ${note.createdAt}): ${note.text}`, { note });
      }),
  );

  server.registerTool(
    "create_note",
    {
      title: "Save a note",
      description:
        "Save a new note about a contact with a customer account, such as a call, meeting, email or visit. Returns the new note's ID. Each call saves a new note, even if the text is the same.",
      inputSchema: z.object({
        account: account.describe("The customer account the note is about, e.g. 'Karachi Foods'."),
        kind: kind.describe("What kind of contact this was. Use 'other' if none of the others fit."),
        text: z
          .string()
          .trim()
          .min(1, "The note text is required.")
          .max(2000, "A note can be at most 2,000 characters.")
          .describe("The note itself, e.g. 'Called Ali, wants a price list by Friday.' Up to 2,000 characters."),
      }),
      outputSchema: z.object({ note: noteShape }),
      // Not idempotent: calling it twice saves two notes.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args) =>
      guard(async () => {
        const note = await createNote(env.NOTES, prefix, args);
        return ok(`Saved note ${note.id} for ${note.account}.`, { note });
      }),
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete one account note by its ID. This cannot be undone. Find the ID with list_notes first.",
      inputSchema: z.object({ id: noteId }),
      outputSchema: z.object({ deleted: z.literal(true), id: z.string() }),
      // Destructive: hosts ask the user before running it. Idempotent: deleting twice
      // leaves things the same as deleting once.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) =>
      guard(async () => {
        const existed = await deleteNote(env.NOTES, prefix, id);
        if (!existed) return problem(`No note has the ID '${id}', so nothing was deleted. Use list_notes to see the IDs of saved notes.`);
        return ok(`Deleted note ${id}.`, { deleted: true as const, id });
      }),
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in your company with their role (admin or member) and when they joined. Only company admins can use this.",
      outputSchema: z.object({
        members: z.array(
          z.object({ name: z.string(), email: z.string(), role: z.string(), joinedAt: z.string() }),
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () =>
      guard(async () => {
        // The role was looked up in the database for this request (tenant.ts), not taken from the token.
        if (identity.role !== "admin") {
          return problem(
            `403 Forbidden: only company admins can list members, and your role in this company is '${identity.role}'. Ask an admin of your company if you need this list.`,
          );
        }
        const { results } = await env.AUTH_DB.prepare(
          `SELECT u.name AS name, u.email AS email, m.role AS role, m.createdAt AS joinedAt
             FROM member m JOIN user u ON u.id = m.userId
            WHERE m.organizationId = ?
            ORDER BY m.createdAt
            LIMIT 100`,
        )
          .bind(identity.orgId)
          .all<{ name: string; email: string; role: string; joinedAt: string | number }>();
        const members = results.map((m) => ({ ...m, joinedAt: new Date(m.joinedAt).toISOString() }));
        const lines = members.map((m) => `- ${m.name} <${m.email}>: ${m.role}`);
        return ok(`${members.length} member(s) in your company:\n${lines.join("\n")}`, { members });
      }),
  );

  registerNoteResources(server, identity);
  registerPrompts(server);

  return server;
}

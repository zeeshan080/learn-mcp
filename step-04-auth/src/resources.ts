import { McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { getNote, listNotes, NOTE_ID_PATTERN, type Note } from "./notes";
import { notesPrefix, type Identity } from "./tenant";

/** How many notes resources/list offers. The newest ones; older notes stay reachable through list_notes. */
const RESOURCE_LIST_LIMIT = 100;

export function noteUri(id: string): string {
  return `note://${id}`;
}

/** The note as plain text: what a person or the model sees when the note is attached to a chat. */
function noteAsText(note: Note): string {
  return [
    `Account: ${note.account}`,
    `Kind: ${note.kind}`,
    `Saved: ${note.createdAt}`,
    `Note ID: ${note.id}`,
    "",
    note.text,
  ].join("\n");
}

/**
 * Publishes every note as a resource at note://{id}.
 *
 * A resource is data with an address that the APP (or the person) chooses to attach to a
 * conversation, like attaching a file. A tool is different: the MODEL decides to call it.
 *
 * Only the caller's own notes are listed or readable: note://{id} for someone else's
 * note answers "not found", exactly as if it didn't exist.
 */
export function registerNoteResources(server: McpServer, identity: Identity): void {
  const prefix = notesPrefix(identity);
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      // resources/list: the newest notes, so the app can show them in its "attach" menu.
      list: async () => {
        const { notes } = await listNotes(env.NOTES, prefix, { limit: RESOURCE_LIST_LIMIT });
        return {
          resources: notes.map((n) => {
            const label = `${n.account} – ${n.kind} – ${n.createdAt.slice(0, 10)}`;
            // A title on each note, so apps that show titles don't fall back to the
            // template's generic "Account note" for every entry.
            return { uri: noteUri(n.id), name: label, title: label, description: n.preview, mimeType: "text/plain" };
          }),
        };
      },
    }),
    {
      title: "Account note",
      description: "One saved account note: the customer account, kind of contact, date and the note itself.",
      mimeType: "text/plain",
    },
    // resources/read: the full note for one address.
    async (uri, variables) => {
      const id = String(variables.id ?? "");
      // Check the ID's shape before touching storage, as the tools do.
      const note = NOTE_ID_PATTERN.test(id) ? await getNote(env.NOTES, prefix, id) : null;
      if (!note) {
        throw new ResourceNotFoundError(uri.href, `No note at ${uri.href}. List note resources, or use list_notes, to see the notes that exist.`);
      }
      return { contents: [{ uri: uri.href, mimeType: "text/plain", text: noteAsText(note) }] };
    },
  );
}

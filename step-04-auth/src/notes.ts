/**
 * Storage for account notes, in Workers KV.
 *
 * Why KV and not a variable in memory: Cloudflare runs many copies of this Worker and
 * starts and stops them whenever it likes. A note kept in one copy's memory would be
 * missing from the others and gone when that copy stops. KV is shared by every copy.
 *
 * Each note is one KV entry, under the owner's own prefix (see notesPrefix in tenant.ts):
 *   key       org:<orgId>:user:<userId>:note:<id>
 *   value     the whole note as JSON
 *   metadata  a small summary, so list_notes can filter without reading every note
 */

export const NOTE_KINDS = ["call", "meeting", "email", "visit", "other"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

export interface Note {
  id: string;
  account: string;
  kind: NoteKind;
  text: string;
  createdAt: string;
}

/** What list_notes shows for each note: enough to choose one, without the full text. */
export interface NoteSummary {
  id: string;
  account: string;
  kind: NoteKind;
  createdAt: string;
  preview: string;
}

/** IDs are 13 lowercase letters or digits, e.g. "2wq8m0zk1a7bc". */
export const NOTE_ID_PATTERN = /^[0-9a-z]{13}$/;

const PREVIEW_LENGTH = 80;
/** KV returns at most 1,000 keys per list call; we search that many and say so if there are more. */
const MAX_SCAN = 1000;

/**
 * Makes an ID that sorts newest first.
 * KV lists keys in alphabetical order, so the first 9 characters count DOWN as time
 * goes on (a far-future moment minus now, in base 36). The last 4 are random, so two
 * notes made in the same millisecond still get different IDs.
 */
function newNoteId(): string {
  const FAR_FUTURE_MS = 10 ** 13; // the year 2286
  const countdown = (FAR_FUTURE_MS - Date.now()).toString(36).padStart(9, "0");
  const random = Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => (b % 36).toString(36)).join("");
  return countdown + random;
}

function summarize(note: Note): NoteSummary {
  const preview = note.text.length > PREVIEW_LENGTH ? `${note.text.slice(0, PREVIEW_LENGTH - 1)}…` : note.text;
  return { id: note.id, account: note.account, kind: note.kind, createdAt: note.createdAt, preview };
}

export async function createNote(kv: KVNamespace, prefix: string, input: { account: string; kind: NoteKind; text: string }): Promise<Note> {
  const note: Note = { id: newNoteId(), ...input, createdAt: new Date().toISOString() };
  await kv.put(prefix + note.id, JSON.stringify(note), { metadata: summarize(note) });
  return note;
}

export async function getNote(kv: KVNamespace, prefix: string, id: string): Promise<Note | null> {
  return kv.get<Note>(prefix + id, "json");
}

/** Returns true if the note existed and was deleted, false if there was no such note. */
export async function deleteNote(kv: KVNamespace, prefix: string, id: string): Promise<boolean> {
  const key = prefix + id;
  if ((await kv.get(key)) === null) return false;
  await kv.delete(key);
  return true;
}

// A type (not an interface) so it can be returned as structuredContent, which must be a plain object.
export type ListResult = {
  notes: NoteSummary[];
  /** How many notes matched the filters (among those searched). */
  matched: number;
  /** True if there were more than MAX_SCAN notes, so the oldest ones weren't searched. */
  searchLimitReached: boolean;
};

export async function listNotes(
  kv: KVNamespace,
  prefix: string,
  filters: { account?: string; kind?: NoteKind; limit: number },
): Promise<ListResult> {
  // Only keys under this person's prefix are listed, so other people's notes never come back.
  const page = await kv.list<NoteSummary>({ prefix, limit: MAX_SCAN });
  const wantedAccount = filters.account?.toLowerCase();
  const matches = page.keys
    .map((key) => key.metadata)
    .filter((summary): summary is NoteSummary => summary !== undefined)
    .filter((s) => (wantedAccount ? s.account.toLowerCase() === wantedAccount : true))
    .filter((s) => (filters.kind ? s.kind === filters.kind : true));
  return {
    notes: matches.slice(0, filters.limit),
    matched: matches.length,
    searchLimitReached: !page.list_complete,
  };
}

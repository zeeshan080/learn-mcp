import { describe, expect, it } from "vitest";
import { callTool } from "./helpers";

describe("notes tools", () => {
  it("create, read, list and delete a note", async () => {
    const created = await callTool("create_note", {
      account: "Karachi Foods",
      kind: "call",
      text: "Called Ali, wants a price list by Friday.",
    });
    expect(created.isError).toBeFalsy();
    const id = created.structuredContent.note.id as string;
    expect(id).toMatch(/^[0-9a-z]{13}$/);

    const read = await callTool("get_note", { id });
    expect(read.structuredContent.note.text).toBe("Called Ali, wants a price list by Friday.");

    // Account filter is not case-sensitive.
    const listed = await callTool("list_notes", { account: "karachi foods" });
    expect(listed.structuredContent.notes.map((n: { id: string }) => n.id)).toContain(id);

    const deleted = await callTool("delete_note", { id });
    expect(deleted.structuredContent).toEqual({ deleted: true, id });

    const gone = await callTool("get_note", { id });
    expect(gone.isError).toBe(true);
    expect(gone.content[0]?.text).toContain("list_notes");
  });

  it("lists newest first and filters by kind", async () => {
    const first = await callTool("create_note", { account: "Lahore Traders", kind: "email", text: "Sent the catalogue." });
    const second = await callTool("create_note", { account: "Lahore Traders", kind: "visit", text: "Visited the shop." });
    const all = await callTool("list_notes", { account: "Lahore Traders" });
    const ids = all.structuredContent.notes.map((n: { id: string }) => n.id);
    expect(ids).toEqual([second.structuredContent.note.id, first.structuredContent.note.id]);

    const visits = await callTool("list_notes", { account: "Lahore Traders", kind: "visit" });
    expect(visits.structuredContent.matched).toBe(1);
  });

  it("returns clear, recoverable errors for bad input", async () => {
    const badKind = await callTool("create_note", { account: "Karachi Foods", kind: "fax", text: "Hello" });
    expect(badKind.isError).toBe(true);

    const emptyText = await callTool("create_note", { account: "Karachi Foods", kind: "call", text: "   " });
    expect(emptyText.isError).toBe(true);

    const badId = await callTool("get_note", { id: "not-an-id" });
    expect(badId.isError).toBe(true);
    expect(badId.content[0]?.text).toContain("13 lowercase letters or digits");

    const missing = await callTool("delete_note", { id: "0000000000000" });
    expect(missing.isError).toBe(true);
    expect(missing.content[0]?.text).toContain("nothing was deleted");
  });

  it("keeps no state in memory: 20 notes saved at the same moment each come back intact", async () => {
    const texts = Array.from({ length: 20 }, (_, i) => `Note number ${i + 1}`);
    const created = await Promise.all(texts.map((text) => callTool("create_note", { account: "Busy Account", kind: "other", text })));
    const ids = created.map((c) => c.structuredContent.note.id as string);
    expect(new Set(ids).size).toBe(20);

    const read = await Promise.all(ids.map((id) => callTool("get_note", { id })));
    read.forEach((r, i) => expect(r.structuredContent.note.text).toBe(texts[i]));
  });
});

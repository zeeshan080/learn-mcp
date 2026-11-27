import { describe, expect, it } from "vitest";
import { callTool, rpc } from "./helpers";

describe("notes as resources", () => {
  it("lists each note as a note:// resource and reads its text", async () => {
    const created = await callTool("create_note", { account: "Karachi Foods", kind: "meeting", text: "Agreed a 5% discount on rice." });
    const id = created.structuredContent.note.id as string;
    const uri = `note://${id}`;

    const listed = await rpc("resources/list");
    expect(listed.error).toBeUndefined();
    const entry = listed.result.resources.find((r: { uri: string }) => r.uri === uri);
    expect(entry).toBeDefined();
    expect(entry.name).toContain("Karachi Foods");
    expect(entry.title).toBe(entry.name);

    const read = await rpc("resources/read", { uri }, uri);
    expect(read.error).toBeUndefined();
    const content = read.result.contents[0];
    expect(content.uri).toBe(uri);
    expect(content.mimeType).toBe("text/plain");
    expect(content.text).toContain("Account: Karachi Foods");
    expect(content.text).toContain("Agreed a 5% discount on rice.");
  });

  it("offers the note://{id} template", async () => {
    const templates = await rpc("resources/templates/list");
    expect(templates.result.resourceTemplates.map((t: { uriTemplate: string }) => t.uriTemplate)).toContain("note://{id}");
  });

  it("answers a clear 'not found' error for a note that doesn't exist", async () => {
    const missing = await rpc("resources/read", { uri: "note://0000000000000" }, "note://0000000000000");
    expect(missing.error?.message).toContain("No note at note://0000000000000");

    const malformed = await rpc("resources/read", { uri: "note://not-an-id" }, "note://not-an-id");
    expect(malformed.error?.message).toContain("No note at note://not-an-id");
  });
});

describe("summarize_notes prompt", () => {
  it("is listed with an optional account argument", async () => {
    const listed = await rpc("prompts/list");
    const prompt = listed.result.prompts.find((p: { name: string }) => p.name === "summarize_notes");
    expect(prompt).toBeDefined();
    expect(prompt.arguments).toEqual([expect.objectContaining({ name: "account", required: false })]);
  });

  it("builds a request for one account, pointing the model at the notes tools", async () => {
    const reply = await rpc("prompts/get", { name: "summarize_notes", arguments: { account: "Karachi Foods" } }, "summarize_notes");
    expect(reply.error).toBeUndefined();
    const text = reply.result.messages[0].content.text as string;
    expect(text).toContain('for the account "Karachi Foods"');
    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");
  });

  it("covers all accounts when no account is given", async () => {
    const reply = await rpc("prompts/get", { name: "summarize_notes", arguments: {} }, "summarize_notes");
    expect(reply.result.messages[0].content.text).toContain("for all accounts");
  });
});

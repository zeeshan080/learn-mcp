import { describe, expect, it } from "vitest";
import { addUser, callTool, removeFromCompany, rpc } from "./helpers";

/**
 * The step's most important promise: one person can never reach another person's notes,
 * and one company can never reach another company's. Every test here acts as a
 * specific person, exactly as a verified token for them would.
 */
describe("tenant isolation", () => {
  it("one user can't list, read, delete or open another user's note (different companies)", async () => {
    const ali = await addUser("Ali", "org-karachi", "admin");
    const sara = await addUser("Sara", "org-lahore", "admin");

    const created = await callTool("create_note", { account: "Karachi Foods", kind: "call", text: "Ali's private note" }, ali);
    const id = created.structuredContent.note.id as string;

    const list = await callTool("list_notes", {}, sara);
    expect(list.structuredContent.notes.map((n: { id: string }) => n.id)).not.toContain(id);

    expect((await callTool("get_note", { id }, sara)).isError).toBe(true);
    expect((await callTool("delete_note", { id }, sara)).isError).toBe(true);

    const resource = await rpc("resources/read", { uri: `note://${id}` }, `note://${id}`, sara);
    expect(resource.error?.message).toContain("No note at");

    const resources = await rpc("resources/list", {}, undefined, sara);
    expect(resources.result.resources.map((r: { uri: string }) => r.uri)).not.toContain(`note://${id}`);

    // Ali's note survived Sara's delete attempt.
    expect((await callTool("get_note", { id }, ali)).structuredContent.note.text).toBe("Ali's private note");
  });

  it("notes stay private between two people in the SAME company", async () => {
    const owner = await addUser("Owner", "org-shared", "admin");
    const colleague = await addUser("Colleague", "org-shared", "member");

    const created = await callTool("create_note", { account: "Acme", kind: "email", text: "Owner only" }, owner);
    const id = created.structuredContent.note.id as string;

    expect((await callTool("get_note", { id }, colleague)).isError).toBe(true);
    expect((await callTool("list_notes", {}, colleague)).structuredContent.matched).toBe(0);
  });

  it("the same person keeps separate notes in each of their companies", async () => {
    const zee = await addUser("Zee", "org-one", "admin");
    const zeeInOtherCompany = { userId: zee.userId, orgId: "org-two" };
    await addUser("Placeholder", "org-two", "member"); // creates org-two
    const { env } = await import("cloudflare:workers");
    await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, 'org-two', ?, 'member', ?)")
      .bind(crypto.randomUUID(), zee.userId, Date.now())
      .run();

    const created = await callTool("create_note", { account: "Acme", kind: "visit", text: "In company one" }, zee);
    const id = created.structuredContent.note.id as string;
    expect((await callTool("get_note", { id }, zeeInOtherCompany)).isError).toBe(true);
  });
});

describe("roles", () => {
  it("an admin can list their company's members, and only their company's", async () => {
    const admin = await addUser("Admin", "org-roles", "admin");
    await addUser("Member", "org-roles", "member");
    await addUser("Outsider", "org-elsewhere", "admin");

    const result = await callTool("list_company_members", {}, admin);
    expect(result.isError).toBeFalsy();
    const names = result.structuredContent.members.map((m: { name: string }) => m.name);
    expect(names).toEqual(["Admin", "Member"]);
  });

  it("a member gets a clear 403-style error from the admin-only tool", async () => {
    const member = await addUser("Plain", "org-roles-2", "member");
    const result = await callTool("list_company_members", {}, member);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("403 Forbidden");
    expect(result.content[0]?.text).toContain("'member'");
  });

  it("a removed person is refused on their next call, even with the same token", async () => {
    const leaver = await addUser("Leaver", "org-roles-3", "member");
    expect((await callTool("list_notes", {}, leaver)).isError).toBeFalsy();

    await removeFromCompany(leaver);
    const reply = await rpc("tools/call", { name: "list_notes", arguments: {} }, "list_notes", leaver);
    expect(reply.status).toBe(403);
  });

  it("a token for a company the person was never in is refused", async () => {
    const someone = await addUser("Someone", "org-mine", "admin");
    await addUser("Stranger", "org-theirs", "admin");
    const reply = await rpc("tools/list", {}, undefined, { userId: someone.userId, orgId: "org-theirs" });
    expect(reply.status).toBe(403);
  });
});

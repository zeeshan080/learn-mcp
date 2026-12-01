import { describe, expect, it } from "vitest";
import { addUser, callTool, removeFromCompany, rpc } from "./helpers";

/** Roles and membership, checked on every request from the auth database (src/tenant.ts). */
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
    const leaver = await addUser("Leaver", "test-a", "member");
    expect((await callTool("describe_schema", {}, leaver)).isError).toBeFalsy();

    await removeFromCompany(leaver);
    const reply = await rpc("tools/call", { name: "answer_business_question", arguments: { question: "top_products" } }, "answer_business_question", leaver);
    expect(reply.status).toBe(403);
  });

  it("a token for a company the person was never in is refused", async () => {
    const someone = await addUser("Someone", "org-mine", "admin");
    await addUser("Stranger", "test-a", "admin");
    const reply = await rpc("tools/list", {}, undefined, { userId: someone.userId, orgId: "test-a" });
    expect(reply.status).toBe(403);
  });
});

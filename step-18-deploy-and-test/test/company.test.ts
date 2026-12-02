import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { addUser, callTool, emailOf, rpc } from "./helpers";

describe("company tools", () => {
  it("list_my_companies shows every company I'm in and marks this connection's", async () => {
    const me = await addUser("Multi", "org-co-1", "admin");
    await env.AUTH_DB.prepare("INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES ('org-co-2', 'Second Co', 'org-co-2', 0)").run();
    await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, 'org-co-2', ?, 'member', 0)")
      .bind(crypto.randomUUID(), me.userId)
      .run();

    const result = await callTool("list_my_companies", {}, me);
    expect(result.structuredContent.companies).toEqual([
      { name: "org-co-1 company", role: "admin", tier: "shared", current: true },
      { name: "Second Co", role: "member", tier: "shared", current: false },
    ]);
    expect(result.content[0]?.text).toContain("reconnect");
  });

  it("settings start at the defaults, an admin changes them, and the cache is cleared", async () => {
    const admin = await addUser("Boss", "test-w", "admin");
    const before = await callTool("get_company_settings", {}, admin);
    expect(before.structuredContent).toMatchObject({ currency: "PKR", fiscal_year_start: 7 });

    const cachedKey = `org:test-w:settings`;
    expect(await env.SETTINGS_CACHE.get(cachedKey)).not.toBeNull(); // the read filled the cache

    const updated = await callTool("update_company_settings", { currency: "USD", sales_threshold: 50000 }, admin);
    expect(updated.structuredContent).toEqual({ currency: "USD", fiscal_year_start: 7, sales_threshold: 50000 });
    expect(await env.SETTINGS_CACHE.get(cachedKey)).toBeNull(); // cleared on update

    const after = await callTool("get_company_settings", {}, admin);
    expect(after.structuredContent).toMatchObject({ currency: "USD", sales_threshold: 50000, source: "database" });
  });

  it("a member can read settings but gets a 403 changing them", async () => {
    const member = await addUser("Clerk", "test-b", "member");
    expect((await callTool("get_company_settings", {}, member)).isError).toBeFalsy();
    const result = await callTool("update_company_settings", { currency: "EUR" }, member);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("403 Forbidden");
  });

  it("an admin adds an existing account; an unknown email is refused with what to do", async () => {
    const admin = await addUser("Inviter", "org-co-3", "admin");
    const newcomer = await addUser("Newcomer", "org-co-elsewhere", "admin");

    const added = await callTool("invite_member", { email: emailOf(newcomer), role: "member" }, admin);
    expect(added.isError).toBeFalsy();
    const members = await callTool("list_company_members", {}, admin);
    expect(members.structuredContent.members.map((m: { name: string }) => m.name)).toContain("Newcomer");

    const again = await callTool("invite_member", { email: emailOf(newcomer) }, admin);
    expect(again.content[0]?.text).toContain("already in this company");

    const unknown = await callTool("invite_member", { email: "nobody-yet@example.com" }, admin);
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0]?.text).toContain("create one");
  });

  it("an admin removes a member, who is refused on their next call", async () => {
    const admin = await addUser("Remover", "org-co-4", "admin");
    const leaver = await addUser("Leaving", "org-co-4", "member");
    expect((await callTool("get_company_settings", {}, leaver)).isError).toBeFalsy();

    const removed = await callTool("remove_member", { email: emailOf(leaver) }, admin);
    expect(removed.structuredContent).toEqual({ email: emailOf(leaver), removed: true });
    expect((await rpc("tools/call", { name: "get_company_settings", arguments: {} }, "get_company_settings", leaver)).status).toBe(403);
  });

  it("won't remove yourself or someone from another company", async () => {
    const admin = await addUser("Solo", "org-co-5", "admin");
    const outsider = await addUser("Outsider", "org-co-6", "member");
    expect((await callTool("remove_member", { email: emailOf(admin) }, admin)).content[0]?.text).toContain("can't remove yourself");
    // Same answer as for an email with no account at all: the tool can't be used to discover accounts.
    expect((await callTool("remove_member", { email: emailOf(outsider) }, admin)).content[0]?.text).toBe(`${emailOf(outsider)} isn't a member of this company.`);
    expect((await callTool("remove_member", { email: "ghost@example.com" }, admin)).content[0]?.text).toBe("ghost@example.com isn't a member of this company.");
  });
});

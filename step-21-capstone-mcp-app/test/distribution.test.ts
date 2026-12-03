/**
 * Step 20: what Claude's and ChatGPT's directory reviews check on every tool (DISTRIBUTION.md):
 * a title, the annotations that say whether it only reads or changes something, a name of at
 * most 64 characters, and a description. Checked here so a new tool can't miss one.
 */
import { describe, expect, it } from "vitest";
import { addUser, rpc } from "./helpers";

describe("every tool is ready for directory review", () => {
  it("has a title, read/write annotations, a short snake_case name and a description", async () => {
    const { result } = await rpc("tools/list", {}, undefined, await addUser("Reviewer", "test-a", "admin"));
    expect(result.tools.length).toBeGreaterThanOrEqual(27);
    for (const tool of result.tools as { name: string; title?: string; description?: string; annotations?: Record<string, unknown> }[]) {
      expect(tool.name, tool.name).toMatch(/^[a-z][a-z0-9_]{1,63}$/);
      expect(tool.title, `${tool.name} title`).toBeTruthy();
      expect((tool.description ?? "").length, `${tool.name} description`).toBeGreaterThan(40);
      expect(typeof tool.annotations?.readOnlyHint, `${tool.name} readOnlyHint`).toBe("boolean");
      if (tool.annotations?.readOnlyHint === false) expect(typeof tool.annotations?.destructiveHint, `${tool.name} destructiveHint`).toBe("boolean");
    }
  });
});

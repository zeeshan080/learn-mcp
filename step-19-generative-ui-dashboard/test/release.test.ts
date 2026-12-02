/** Step 18: /health, which release checks and rollbacks use to see which version is serving. */
import { describe, expect, it } from "vitest";
import worker from "../src/index";

describe("/health", () => {
  it("names the environment and the Worker version, with no data and no caching", async () => {
    const response = await worker.fetch(new Request("http://localhost:8787/health"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as { ok: boolean; environment: string; version: { id: unknown } };
    expect(body).toMatchObject({ ok: true, environment: "local" });
    expect(typeof body.version.id).toBe("string");
    expect(Object.keys(body).sort()).toEqual(["environment", "ok", "version"]);
  });
});

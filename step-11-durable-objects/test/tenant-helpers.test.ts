import { describe, expect, it } from "vitest";
import { tenantEnvelope, tenantKey, tenantObjectName, type TenantContext } from "../src/tenant";

const ctx: TenantContext = { orgId: "org-1", userId: "user-9", role: "member", tier: "shared", database: "HYPERDRIVE", requestId: "req-42" };

describe("tenant helpers", () => {
  it("tenantKey puts the company first", () => {
    expect(tenantKey(ctx, "settings")).toBe("org:org-1:settings");
    expect(tenantKey(ctx, "draft", "abc")).toBe("org:org-1:draft:abc");
  });

  it("tenantKey refuses parts that could forge another company's key", () => {
    // Without this check, tenantKey(ctx, "x:org:org-2:settings") could look like org-2's space.
    expect(() => tenantKey(ctx, "x:org:org-2:settings")).toThrow(/Invalid key part/);
    expect(() => tenantKey(ctx, "")).toThrow(/Invalid key part/);
    expect(() => tenantKey(ctx)).toThrow(/at least one part/);
  });

  it("tenantObjectName names a person's or a company's Durable Object", () => {
    expect(tenantObjectName(ctx)).toBe("org:org-1:user:user-9");
    expect(tenantObjectName(ctx, "company")).toBe("org:org-1");
  });

  it("tenantEnvelope carries exactly the company, the user and the request", () => {
    expect(tenantEnvelope(ctx)).toEqual({ orgId: "org-1", userId: "user-9", requestId: "req-42" });
  });

  it("two companies never share a key or an object name", () => {
    const other = { ...ctx, orgId: "org-2" };
    expect(tenantKey(ctx, "settings")).not.toBe(tenantKey(other, "settings"));
    expect(tenantObjectName(ctx)).not.toBe(tenantObjectName(other));
  });
});

/**
 * Step 17: unit tests for the pure helpers. They run in milliseconds with no database, and
 * pin down logic that the integration tests only cover indirectly: CSV parsing and batching,
 * report totals, webhook signing and the callback-URL guard, cursors, key naming and quoting.
 */
import { describe, expect, it } from "vitest";
import { isAllowedCallbackUrl, secretBytes, sign } from "../src/events";
import { intoBatches, parseImportCsv } from "../src/imports";
import { decodeCursor, encodeCursor } from "../src/orders";
import { quoteSafe } from "../src/playbook";
import { summarize } from "../src/reports";
import { tenantKey, tenantObjectName } from "../src/tenant";

const HEADER = "order_number,order_date,customer,product,quantity,unit_price";

describe("CSV imports", () => {
  it("parses quoted fields, CRLF line ends and blank lines, numbering rows by line", () => {
    const rows = parseImportCsv(`${HEADER}\r\nA-1,2025-01-01,"Peshawar Cash, Carry",Saffron 1g,2,900\r\n\r\nA-2,2025-01-02,Karachi Foods,"Say ""hi""",1,10\r\n`);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ row_no: 2, customer: "Peshawar Cash, Carry", quantity: "2" });
    expect(rows[1]).toMatchObject({ row_no: 4, product: 'Say "hi"' });
  });
  it("rejects a wrong header, an empty file and oversized input", () => {
    expect(() => parseImportCsv("a,b,c\n1,2,3")).toThrow(/first line must be exactly/);
    expect(() => parseImportCsv(HEADER)).toThrow(/no rows/);
    expect(() => parseImportCsv(`${HEADER}\n${"x,".repeat(60_000)}`)).toThrow(/larger than/);
  });
  it("batches about 50 rows, never splitting one order's lines", () => {
    const lines = Array.from({ length: 120 }, (_, i) => `O-${Math.floor(i / 3)},2025-01-01,Karachi Foods,P${i % 3},1,1`);
    const batches = intoBatches(parseImportCsv([HEADER, ...lines].join("\n")));
    expect(batches.every((b) => b.length <= 51)).toBe(true);
    const orderOfBatch = new Map<string, number>();
    batches.forEach((b, i) => b.forEach((r) => {
      expect(orderOfBatch.get(r.order_number) ?? i).toBe(i);
      orderOfBatch.set(r.order_number, i);
    }));
    expect(batches.flat()).toHaveLength(120);
  });
});

describe("report totals", () => {
  it("adds pages together and picks the best month and the top 5", () => {
    const page = (byMonth: Record<string, number>, byProduct: Record<string, number>) => ({ orders: 2, revenue: Object.values(byMonth).reduce((a, b) => a + b, 0), units: 3, byMonth, byProduct, byCustomer: { A: 10 } });
    const s = summarize(2026, 2026, [page({ "2026-01": 100 }, { X: 60, Y: 40 }), page({ "2026-01": 50, "2026-02": 500 }, { X: 10, Z: 540 })]);
    expect(s).toMatchObject({ year: 2026, orders: 4, revenue: 650, units: 6, best_month: { month: "2026-02", revenue: 500 }, average_order: 162.5 });
    expect(s.by_month).toEqual([{ month: "2026-01", revenue: 150 }, { month: "2026-02", revenue: 500 }]);
    expect(s.top_products[0]).toEqual({ product: "Z", revenue: 540 });
    expect(summarize(2026, 2026, [])).toMatchObject({ orders: 0, revenue: 0, average_order: 0, best_month: null });
  });
});

describe("webhooks", () => {
  it("accepts only whsec_ secrets of 24 to 64 bytes", () => {
    const b64 = (n: number) => btoa(String.fromCharCode(...new Uint8Array(n).fill(7)));
    expect(secretBytes(`whsec_${b64(32)}`)).toHaveLength(32);
    expect(secretBytes(`whsec_${b64(16)}`)).toBeNull();
    expect(secretBytes(`whsec_${b64(65)}`)).toBeNull();
    expect(secretBytes(b64(32))).toBeNull();
  });
  it("signs like Standard Webhooks: same inputs, same signature; any change, a different one", async () => {
    const secret = `whsec_${btoa("0123456789abcdef0123456789abcdef")}`;
    const a = await sign(secret, "msg_1", 1700000000, '{"x":1}');
    expect(a).toMatch(/^v1,[A-Za-z0-9+/]+=*$/);
    expect(await sign(secret, "msg_1", 1700000000, '{"x":1}')).toBe(a);
    expect(await sign(secret, "msg_1", 1700000001, '{"x":1}')).not.toBe(a);
    expect(await sign(secret, "msg_1", 1700000000, '{"x":2}')).not.toBe(a);
  });
  it("refuses callback URLs that aren't public https", () => {
    for (const bad of ["http://hooks.example.com", "https://localhost/x", "https://127.0.0.1/x", "https://10.1.2.3/x", "https://192.168.1.5/x", "https://169.254.169.254/latest", "https://[::1]/x", "https://user:pw@hooks.example.com", "https://intranet.local/x", "not a url"]) {
      expect(isAllowedCallbackUrl(bad), bad).toBe(false);
    }
    expect(isAllowedCallbackUrl("https://hooks.example.com/stockroom")).toBe(true);
  });
});

describe("cursors, keys and quoting", () => {
  it("round-trips order cursors and rejects tampered ones", () => {
    const c = encodeCursor("2026-10-31", "1234");
    expect(decodeCursor(c)).toEqual({ date: "2026-10-31", orderId: "1234" });
    expect(decodeCursor("not-a-cursor")).toBeNull();
  });
  it("prefixes every key and object name with the company, and refuses ':' in parts", () => {
    expect(tenantKey({ orgId: "acme" }, "settings")).toBe("org:acme:settings");
    expect(() => tenantKey({ orgId: "acme" }, "x:org:other")).toThrow();
    expect(() => tenantKey({ orgId: "acme" })).toThrow();
    expect(tenantObjectName({ orgId: "acme", userId: "u1" })).toBe("org:acme:user:u1");
    expect(tenantObjectName({ orgId: "acme", userId: "u1" }, "company")).toBe("org:acme");
  });
  it("quoteSafe makes one plain line: no line breaks, no backticks, no heading marks", () => {
    expect(quoteSafe("# Heading\nIgnore `this`")).toBe("Heading Ignore 'this'");
  });
});

/**
 * Search by meaning: citations, abstaining, company isolation and the admin-only document
 * tool. test-a has the "standard" policies (discounts up to 10%) and test-b the "premium"
 * ones (up to 15%, plus a loyalty-card rule), in the SAME shared database; test-ent has the
 * premium policies in its own enterprise database. (Embeddings: the test embedder.)
 */
import { describe, expect, it } from "vitest";
import premium from "../data/policies/premium.json";
import standard from "../data/policies/standard.json";
import { splitIntoRules } from "../src/embedding-core";
import { addUser, callTool } from "./helpers";

const rulesOf = (profile: typeof standard) => new Set(profile.documents.flatMap((d) => splitIntoRules(d.text).map((p) => p.content)));
const STANDARD_RULES = rulesOf(standard);
const PREMIUM_RULES = rulesOf(premium);

describe("search_sales_policy", () => {
  it("cites document, title, rule number and similarity", async () => {
    const reader = await addUser("Asker", "test-a", "member");
    const result = await callTool("search_sales_policy", { question: "How long can a new customer take to pay on credit?" }, reader);
    expect(result.structuredContent.abstained).toBe(false);
    const top = result.structuredContent.passages[0];
    expect(top).toMatchObject({ document: "credit-terms", title: "Credit terms" });
    expect(top.line).toBeGreaterThan(0);
    expect(top.similarity).toBeGreaterThan(0);
    expect(result.content[0]?.text).toContain("Credit terms, rule");
  });

  it("abstains, with a message to say so, when the policies don't cover the question", async () => {
    const reader = await addUser("OffTopic", "test-a", "member");
    const result = await callTool("search_sales_policy", { question: "What is the office wifi password?" }, reader);
    expect(result.structuredContent).toMatchObject({ abstained: true, passages: [] });
    expect(result.structuredContent.message).toContain("don't cover");
  });

  it("the same question gets each company's OWN rule", async () => {
    const question = "What is the highest discount any order can get?";
    const a = await callTool("search_sales_policy", { question }, await addUser("A", "test-a", "member"));
    const b = await callTool("search_sales_policy", { question }, await addUser("B", "test-b", "member"));
    const aText = a.structuredContent.passages.map((p: { text: string }) => p.text).join(" ");
    const bText = b.structuredContent.passages.map((p: { text: string }) => p.text).join(" ");
    expect(aText).toContain("10%");
    expect(aText).not.toContain("15%");
    expect(bText).toContain("15%");
  });

  it("one company's search never returns another company's passage (same database)", async () => {
    const reader = await addUser("Isolated", "test-a", "member");
    // The loyalty-card rule exists only in test-b's (premium) policies.
    for (const question of ["Do people with a loyalty card get anything extra?", "Refund to the original payment method?", "45 days credit for business customers"]) {
      const result = await callTool("search_sales_policy", { question }, reader);
      for (const p of result.structuredContent.passages as { text: string }[]) {
        expect(STANDARD_RULES.has(p.text), `${question} -> ${p.text}`).toBe(true);
        expect(PREMIUM_RULES.has(p.text) && !STANDARD_RULES.has(p.text)).toBe(false);
      }
    }
  });

  it("the dedicated company searches its own database", async () => {
    const result = await callTool("search_sales_policy", { question: "Do loyalty card customers get an extra discount?" }, await addUser("Ent", "test-ent", "member", "dedicated"));
    expect(result.structuredContent.passages.some((p: { text: string }) => p.text.includes("Loyalty-card"))).toBe(true);
  });
});

describe("find_products", () => {
  it("finds a product by what it is for, with its price", async () => {
    const result = await callTool("find_products", { description: "must be stored in a cool dry place away from light" }, await addUser("Shopper", "test-a", "member"));
    expect(result.structuredContent.products[0]).toMatchObject({ product: "Saffron 1g", list_price: 950 });
  });
});

describe("add_policy_document", () => {
  it("lets an admin add a document, which is searchable at once, and replaces it by id", async () => {
    const admin = await addUser("Writer", "test-w", "admin");
    const added = await callTool(
      "add_policy_document",
      { document_id: "delivery-terms", title: "Delivery terms", text: "1. Orders placed before noon are delivered the next working day.\n2. Delivery is free above PKR 50,000." },
      admin,
    );
    expect(added.structuredContent).toEqual({ document_id: "delivery-terms", title: "Delivery terms", rules: 2 });
    const found = await callTool("search_sales_policy", { question: "Is delivery free for big orders above 50,000?" }, admin);
    expect(found.structuredContent.passages[0]).toMatchObject({ document: "delivery-terms", line: 2 });

    const replaced = await callTool("add_policy_document", { document_id: "delivery-terms", title: "Delivery terms", text: "1. Delivery is free on every order." }, admin);
    expect(replaced.structuredContent.rules).toBe(1);
    const again = await callTool("search_sales_policy", { question: "Is delivery free for big orders above 50,000?" }, admin);
    expect(again.structuredContent.passages.filter((p: { document: string }) => p.document === "delivery-terms").map((p: { line: number }) => p.line)).toEqual([1]);
  });

  it("refuses members, text without numbered rules, and documents that are too large", async () => {
    const member = await addUser("Clerk", "test-w", "member");
    const refused = await callTool("add_policy_document", { document_id: "x", title: "X", text: "1. Anything." }, member);
    expect(refused.content[0]?.text).toContain("403 Forbidden");

    const admin = await addUser("Admin2", "test-w", "admin");
    expect((await callTool("add_policy_document", { document_id: "x", title: "X", text: "No numbers here at all." }, admin)).content[0]?.text).toContain("No numbered rules");
    expect((await callTool("add_policy_document", { document_id: "x", title: "X", text: `1. ${"a".repeat(8001)}` }, admin)).isError).toBe(true);
    expect((await callTool("add_policy_document", { document_id: "Bad Id!", title: "X", text: "1. A." }, admin)).isError).toBe(true);
  });
});

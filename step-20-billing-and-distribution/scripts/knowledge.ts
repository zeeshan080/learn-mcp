/**
 * Loads a company's policy documents (data/policies/<profile>.json) and product descriptions
 * (data/product-descriptions.json), with embeddings, as the database OWNER. Used by
 * `npm run embed` (real model) and by the tests' setup (test embedder).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";
import { splitIntoRules } from "../src/embedding-core.ts";
import { replaceDocument } from "../src/policies.ts";

export type Embedder = (texts: string[]) => Promise<number[][]>;

const dataDir = join(import.meta.dirname, "..", "data");

export function readPolicies(profile: string): { id: string; title: string; text: string }[] {
  if (!/^[a-z-]+$/.test(profile)) throw new Error(`Unknown profile: ${profile}`);
  return JSON.parse(readFileSync(join(dataDir, "policies", `${profile}.json`), "utf8")).documents;
}

export async function loadKnowledge(client: pg.Client, orgId: string, profile: string, embed: Embedder): Promise<{ passages: number; products: number }> {
  let passageCount = 0;
  for (const doc of readPolicies(profile)) {
    const passages = splitIntoRules(doc.text);
    const vectors = await embed(passages.map((p) => p.content));
    await replaceDocument(client, orgId, { id: doc.id, title: doc.title, passages, vectors });
    passageCount += passages.length;
  }

  const descriptions: Record<string, string> = JSON.parse(readFileSync(join(dataDir, "product-descriptions.json"), "utf8"));
  const names = Object.keys(descriptions);
  const vectors = await embed(names.map((n) => `${n}: ${descriptions[n]}`));
  let productCount = 0;
  for (const [i, name] of names.entries()) {
    const result = await client.query(
      "UPDATE products SET description = $3, description_embedding = $4::vector WHERE org_id = $1 AND name = $2",
      [orgId, name, descriptions[name], `[${vectors[i]!.join(",")}]`],
    );
    productCount += result.rowCount ?? 0;
  }
  return { passages: passageCount, products: productCount };
}

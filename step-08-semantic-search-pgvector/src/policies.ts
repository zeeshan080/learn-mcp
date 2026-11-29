/**
 * Search by meaning, over a company's policy passages and product descriptions.
 *
 * Every function receives `db` from forTenant() (the Worker) or the owner connection (the
 * scripts), so it never decides which company it serves: row-level security limits the
 * Worker to the caller's company, and the queries also say org_id = $1 (two locks).
 * Vectors travel as parameters in pgvector's text form and are cast with ::vector.
 */
import type pg from "pg";
// ".ts" ending: this file is also run by the Node scripts, which need it (Wrangler accepts it too).
import { toPgVector, type Passage } from "./embedding-core.ts";

export interface PassageMatch {
  document: string;
  title: string;
  line: number;
  text: string;
  similarity: number;
}

/** The nearest passages by cosine distance (<=>). Similarity = 1 - distance, higher is closer. */
export async function nearestPassages(db: pg.Client, orgId: string, vector: number[], limit = 3): Promise<PassageMatch[]> {
  const { rows } = await db.query<PassageMatch>(
    `SELECT p.document_id AS document, d.title, p.line, p.content AS text,
            round((1 - (p.embedding <=> $2::vector))::numeric, 4)::float8 AS similarity
       FROM policy_passages p
       JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
      WHERE p.org_id = $1
      ORDER BY p.embedding <=> $2::vector
      LIMIT $3`,
    [orgId, toPgVector(vector), limit],
  );
  return rows;
}

export interface ProductMatch {
  product: string;
  description: string;
  list_price: number;
  similarity: number;
}

export async function nearestProducts(db: pg.Client, orgId: string, vector: number[], limit = 5): Promise<ProductMatch[]> {
  const { rows } = await db.query<ProductMatch>(
    `SELECT name AS product, description, list_price::float8 AS list_price,
            round((1 - (description_embedding <=> $2::vector))::numeric, 4)::float8 AS similarity
       FROM products
      WHERE org_id = $1 AND description_embedding IS NOT NULL
      ORDER BY description_embedding <=> $2::vector
      LIMIT $3`,
    [orgId, toPgVector(vector), limit],
  );
  return rows;
}

/**
 * Replaces one policy document (its title and all its passages) for a company. The caller
 * runs it inside one transaction, so a failure halfway leaves the old version in place.
 */
export async function replaceDocument(
  db: pg.Client,
  orgId: string,
  document: { id: string; title: string; passages: Passage[]; vectors: number[][] },
): Promise<void> {
  await db.query(
    `INSERT INTO policy_documents (org_id, document_id, title, updated_at) VALUES ($1, $2, $3, now())
     ON CONFLICT (org_id, document_id) DO UPDATE SET title = EXCLUDED.title, updated_at = now()`,
    [orgId, document.id, document.title],
  );
  await db.query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2", [orgId, document.id]);
  for (const [i, passage] of document.passages.entries()) {
    await db.query(
      "INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, $2, $3, $4, $5::vector)",
      [orgId, document.id, passage.line, passage.content, toPgVector(document.vectors[i]!)],
    );
  }
}

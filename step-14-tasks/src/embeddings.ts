/**
 * embed(): text in, 1,024-number embeddings out, inside the Worker.
 *
 * Production uses bge-m3 on Workers AI through the AI binding. Tests set EMBEDDER to
 * "test-hash" to use the deterministic test embedder instead, so they need no network.
 */
import { env } from "cloudflare:workers";
import { checkVectors, testEmbed, type EmbedderName } from "./embedding-core";

export function embedderName(): EmbedderName {
  // String(): wrangler types sees only the production value; tests set "test-hash".
  return String(env.EMBEDDER) === "test-hash" ? "test-hash" : "bge-m3";
}

export async function embed(texts: string[]): Promise<number[][]> {
  if (embedderName() === "test-hash") return testEmbed(texts);
  const result = await env.AI.run("@cf/baai/bge-m3", { text: texts });
  // Fails loudly unless every text got exactly 1,024 numbers.
  return checkVectors((result as { data?: unknown }).data, texts.length);
}

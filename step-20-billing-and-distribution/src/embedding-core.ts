/**
 * Embedding basics shared by the Worker and the Node scripts (no Cloudflare imports here).
 *
 * An embedding is a list of 1,024 numbers that captures what a text means. Texts with
 * similar meanings get lists that point in similar directions. The SAME model must embed
 * both the question and the passages: each model has its own "number language", and
 * comparing numbers from two models is like comparing rupees with dollars unconverted.
 */

export const EMBEDDING_DIMENSIONS = 1024;

/** The two embedders: the real model, and a deterministic one for tests and CI. */
export type EmbedderName = "bge-m3" | "test-hash";

/**
 * The minimum similarity (1 - cosine distance) for a passage to count as an answer.
 * Below it, search abstains. Each embedder spreads similarities differently, so each has
 * its own threshold, chosen with evals/retrieval.json (see NOTES.md).
 */
export const THRESHOLDS: Record<EmbedderName, number> = {
  "bge-m3": 0.5,
  "test-hash": 0.25,
};

/** Fails loudly unless there is one vector per text and every vector has 1,024 finite numbers. */
export function checkVectors(vectors: unknown, expected: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expected) {
    throw new Error(`Embedding failed: expected ${expected} vector(s), got ${Array.isArray(vectors) ? vectors.length : typeof vectors}.`);
  }
  for (const [i, v] of vectors.entries()) {
    if (!Array.isArray(v) || v.length !== EMBEDDING_DIMENSIONS || !v.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error(`Embedding failed: vector ${i} does not have ${EMBEDDING_DIMENSIONS} numbers.`);
    }
  }
  return vectors as number[][];
}

/** pgvector's text form: "[0.1,0.2,...]". Passed as a query parameter and cast with ::vector. */
export function toPgVector(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

// ---- The test embedder ----------------------------------------------------------------

const STOP_WORDS = new Set(["a", "an", "the", "and", "or", "of", "to", "in", "on", "for", "is", "are", "be", "can", "may", "i", "we", "our", "it", "with", "by", "at", "do", "does", "what", "how", "any"]);

function hash(text: string): number {
  // FNV-1a: a tiny, fast, deterministic string hash.
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/**
 * A deterministic stand-in for the real model, so unit tests and CI need no network and
 * always get the same numbers. It "hashes" each word (and its first five letters, so
 * "discount" and "discounts" overlap) into one of the 1,024 slots, then normalizes. Texts
 * that share words point the same way. It knows nothing about meaning, which is exactly
 * why the measured run uses the real model.
 */
export function testEmbed(texts: string[]): number[][] {
  return texts.map((text) => {
    const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
    const words = text.toLowerCase().match(/[a-z0-9%]+/g) ?? [];
    for (const word of words) {
      if (STOP_WORDS.has(word)) continue;
      vector[hash(word) % EMBEDDING_DIMENSIONS]! += 1;
      if (word.length > 5) vector[hash(word.slice(0, 5)) % EMBEDDING_DIMENSIONS]! += 0.5;
    }
    const length = Math.hypot(...vector) || 1;
    return vector.map((n) => n / length);
  });
}

// ---- Splitting documents into passages --------------------------------------------------

export interface Passage {
  line: number;
  content: string;
}

/**
 * One passage per rule. A document is a list of numbered rules ("1. ...", "2. ..."); text
 * before the first number is ignored, and a rule may run over several lines. The rule's own
 * number becomes its line, which answers cite ("Discounts, rule 2").
 */
export function splitIntoRules(text: string): Passage[] {
  const passages: Passage[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const numbered = line.match(/^(\d{1,3})[.)]\s+(.+)$/);
    if (numbered) passages.push({ line: Number(numbered[1]), content: numbered[2]! });
    else if (line && passages.length) passages.at(-1)!.content += ` ${line}`;
  }
  const seen = new Set<number>();
  for (const p of passages) {
    if (seen.has(p.line)) throw new Error(`Rule ${p.line} appears twice.`);
    seen.add(p.line);
  }
  return passages;
}

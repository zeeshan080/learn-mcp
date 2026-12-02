/**
 * The measured run: evals/retrieval.json with the REAL model (bge-m3), against the shared
 * dev database. It loads each profile's policies into an eval company, asks every question
 * through the same search query the tool uses, prints the score at several thresholds so
 * one can be chosen, and writes evals/results-bge-m3.json.
 *
 *   npm run eval:retrieval
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { THRESHOLDS } from "../src/embedding-core.ts";
import { nearestPassages } from "../src/policies.ts";
import { embedWithBgeM3 } from "./ai-rest.ts";
import { ownerDatabaseUrl } from "./env.ts";
import { loadKnowledge } from "./knowledge.ts";
import { score, type EvalAnswer, type EvalQuestion } from "./retrieval-score.ts";

const root = join(import.meta.dirname, "..");
const { questions } = JSON.parse(readFileSync(join(root, "evals", "retrieval.json"), "utf8")) as { questions: EvalQuestion[] };
const companyFor = (profile: string) => `eval-${profile}`;

const client = new pg.Client({ connectionString: ownerDatabaseUrl() });
await client.connect();
const answers = new Map<string, EvalAnswer>();
try {
  for (const profile of ["standard", "premium"]) {
    await client.query("BEGIN");
    await loadKnowledge(client, companyFor(profile), profile, embedWithBgeM3);
    await client.query("COMMIT");
  }
  const vectors = await embedWithBgeM3(questions.map((q) => q.question));
  for (const [i, q] of questions.entries()) {
    const top = await nearestPassages(client, companyFor(q.profile), vectors[i]!, 3);
    answers.set(q.id, { top });
  }
} finally {
  await client.end();
}

console.log("Threshold sweep (found-in-top-3 of answerable / correct abstentions of off-topic):");
for (const t of [0.4, 0.45, 0.5, 0.55, 0.6, 0.65]) {
  const s = score(questions, answers, t);
  console.log(`  ${t.toFixed(2)}: found ${s.foundInTop3}/${s.answerable}, abstained ${s.correctAbstentions}/${s.offTopic}`);
}
const chosen = THRESHOLDS["bge-m3"];
const result = score(questions, answers, chosen);
console.log(`\nAt the chosen threshold ${chosen}: found ${result.foundInTop3}/${result.answerable}, abstained ${result.correctAbstentions}/${result.offTopic}`);
for (const d of result.details) console.log(`  ${d.ok ? "✓" : "✗"} ${d.id} best ${d.best.toFixed(3)}  ${d.note}`);
writeFileSync(join(root, "evals", "results-bge-m3.json"), JSON.stringify({ embedder: "bge-m3", threshold: chosen, ...result }, null, 2) + "\n");

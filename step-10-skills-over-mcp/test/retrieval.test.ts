/**
 * The question set (evals/retrieval.json) in CI, with the deterministic test embedder:
 * no network, the same numbers every run. It goes through the real tool, as the real
 * companies would, and FAILS if found-in-top-3 or correct abstentions drop below the
 * baseline recorded in evals/baseline-test-hash.json.
 *
 * The test embedder only matches shared words, so its scores are lower than bge-m3's
 * (NOTES.md has both). What CI guards is that a change never makes retrieval worse.
 */
import { describe, expect, it } from "vitest";
import baseline from "../evals/baseline-test-hash.json";
import questionSet from "../evals/retrieval.json";
import { score, type EvalAnswer, type EvalQuestion } from "../scripts/retrieval-score";
import { THRESHOLDS } from "../src/embedding-core";
import { addUser, callTool } from "./helpers";

const questions = questionSet.questions as EvalQuestion[];

describe("retrieval question set (test embedder)", () => {
  it("does not drop below the recorded baseline", async () => {
    const users = {
      standard: await addUser("Eval Standard", "test-a", "member"),
      premium: await addUser("Eval Premium", "test-b", "member"),
    };
    const answers = new Map<string, EvalAnswer>();
    for (const q of questions) {
      const result = await callTool("search_sales_policy", { question: q.question }, users[q.profile]);
      expect(result.isError, q.id).toBeFalsy();
      answers.set(q.id, { top: result.structuredContent.passages });
    }
    // The tool already removed passages below the threshold, so score at the same threshold.
    const result = score(questions, answers, THRESHOLDS["test-hash"]);
    console.log(`test-hash: found ${result.foundInTop3}/${result.answerable}, abstained ${result.correctAbstentions}/${result.offTopic}`);
    for (const d of result.details.filter((x) => !x.ok)) console.log(`  ✗ ${d.id}: ${d.note}`);
    expect(result.foundInTop3).toBeGreaterThanOrEqual(baseline.foundInTop3);
    expect(result.correctAbstentions).toBeGreaterThanOrEqual(baseline.correctAbstentions);
  });
});

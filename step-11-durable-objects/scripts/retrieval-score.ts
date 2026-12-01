/**
 * Scores one run of the question set. Shared by the measured run (scripts/eval-retrieval.ts,
 * real model) and the CI test (test/retrieval.test.ts, test embedder).
 */
export interface EvalQuestion {
  id: string;
  profile: "standard" | "premium";
  question: string;
  expect: { document: string; line: number } | "abstain";
}

export interface EvalAnswer {
  /** The top three passages, best first, before the threshold is applied. */
  top: { document: string; line: number; similarity: number }[];
}

export interface EvalScore {
  /** Answerable questions whose expected rule is in the top three AND above the threshold. */
  foundInTop3: number;
  answerable: number;
  /** Off-topic questions where every passage fell below the threshold. */
  correctAbstentions: number;
  offTopic: number;
  details: { id: string; ok: boolean; best: number; note: string }[];
}

export function score(questions: EvalQuestion[], answers: Map<string, EvalAnswer>, threshold: number): EvalScore {
  const result: EvalScore = { foundInTop3: 0, answerable: 0, correctAbstentions: 0, offTopic: 0, details: [] };
  for (const q of questions) {
    const top = answers.get(q.id)?.top ?? [];
    const kept = top.filter((p) => p.similarity >= threshold);
    const best = top[0]?.similarity ?? 0;
    if (q.expect === "abstain") {
      result.offTopic++;
      const ok = kept.length === 0;
      if (ok) result.correctAbstentions++;
      result.details.push({ id: q.id, ok, best, note: ok ? "abstained" : `answered with ${kept[0]!.document} ${kept[0]!.line}` });
    } else {
      const expected = q.expect;
      result.answerable++;
      const ok = kept.some((p) => p.document === expected.document && p.line === expected.line);
      if (ok) result.foundInTop3++;
      result.details.push({ id: q.id, ok, best, note: ok ? "found" : `wanted ${expected.document} ${expected.line}, got ${top.map((p) => `${p.document} ${p.line} (${p.similarity})`).join(", ")}` });
    }
  }
  return result;
}

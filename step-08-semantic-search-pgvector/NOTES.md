# Step 08: Search by meaning with pgvector — my notes

**Live MCP URL:** https://learn-mcp-step-08.zeeshan080.workers.dev/mcp

**Project defence video:** _(link to add after recording)_

**Done when:** _(write in your own words, e.g. "Each company gets answers from its own policies, citing document and rule, and an honest 'not covered' otherwise, with a question set that fails the build if retrieval gets worse.")_

## What I built

The step 7 multi-tenant server, now answering from each company's own documents by **meaning**:

| Tool | What it does |
| --- | --- |
| `search_sales_policy` (read-only) | Embeds the question and returns up to 3 rules from the **caller's company only**, each with document, title, rule number and similarity, or `abstained: true` with a message to say the policies don't cover it |
| `find_products` (read-only) | Finds products by what they are or are for ("has to be kept cool and dry" → Saffron 1g) |
| `add_policy_document` (admin) | Splits a document into one passage per numbered rule, embeds them, and **replaces** that document for the company in one transaction. At most 8,000 characters and 30 rules |

## The ideas, in my words

- **Passage:** one numbered rule ("Discount policy, rule 2"). Small enough to answer one thing, and easy to cite.
- **Embedding:** **bge-m3** on Workers AI turns text into 1,024 numbers that capture meaning. "Can I give a new shop 12% off?" and "A first order from a new customer may receive a discount of at most 10%" share almost no words, but their similarity is 0.68, against 0.41 for an unrelated question.
- **Cosine distance:** pgvector's `<=>`, i.e. how far apart two embeddings point. Similarity = 1 − distance.
- **Threshold and abstaining:** below the threshold, no passage counts as an answer, and the tool says so instead of guessing.
- **Same model for questions and passages:** each model has its own "number language". Switching models means re-embedding every passage (`npm run embed`).

## How it is put together

| Part | Where |
| --- | --- |
| Migration `0008`: pgvector, `policy_documents`, `policy_passages` (`org_id`, document, line, content, `embedding vector(1024)`), product descriptions and their embeddings. **Forced RLS** with USING + WITH CHECK, the company in every key | `db/migrations/0008_policy_search.sql` |
| Migration `0009`: HNSW indexes | `db/migrations/0009_vector_indexes.sql` |
| `embed()`: bge-m3 through the `AI` binding; **fails loudly** unless every vector has 1,024 finite numbers. `EMBEDDER=test-hash` switches to the test embedder | `src/embeddings.ts`, `src/embedding-core.ts` |
| Search queries (always inside `forTenant`, so RLS applies, plus `org_id = $1`) | `src/policies.ts` |
| Policies: `standard` (discounts up to **10%**) and `premium` (up to **15%**, plus a loyalty-card rule), as numbered rules | `data/policies/*.json` |
| `npm run embed`: loads a company's policies and product descriptions (real model, or `--embedder test-hash`) | `scripts/embed.ts`, `scripts/knowledge.ts` |

Both tenant tiers work the same way: my company's passages live in the shared database, and BigMart's (dedicated) in its own Neon project. Live, the same question got each company's own rule, 10% and 15%.

## Measuring retrieval: `evals/retrieval.json`

Twelve questions in a user's own words, six per company profile: five the policies answer (expected document and rule) and one they don't (expected: abstain). Q1 and Q7 are the same question, and each company must get its own rule.

**Real model (bge-m3), `npm run eval:retrieval`:** results in `evals/results-bge-m3.json`

| Threshold | Found in top 3 (of 10) | Correct abstentions (of 2) |
| --- | --- | --- |
| 0.40 | 10 | 1 |
| 0.45 | 10 | 2 |
| **0.50 (chosen)** | **10** | **2** |
| 0.55 | 10 | 2 |
| 0.60 | 9 | 2 |

The weakest real answer scored 0.597 (Q2) and the strongest off-topic question 0.443 (Q12), so anything from 0.45 to 0.55 works. I chose **0.50**, the middle of that safe band.

**In CI (test embedder, offline):** `test/retrieval.test.ts` runs the same questions through the real tool and fails if found-in-top-3 drops below **7/10** or correct abstentions below **2/2** (`evals/baseline-test-hash.json`, threshold 0.25). The test embedder only matches shared words, so it misses Q2 ("opened a box of tea… money back" vs "Opened goods may be returned only if damaged") and Q5 ("broken" vs "damaged"). bge-m3 finds both: that difference is exactly what search by meaning is for.

**Words vs meaning for product codes:** for "Daal Masoor 1kg", "800g salt" and "5L tin of oil", both word search and meaning search found the right product (bge-m3 similarity 0.72–0.73). The question set shows hybrid search wouldn't help, so I **didn't add it**. I'd revisit that if a client uses opaque SKU codes like "BR-5K-02", which meaning models handle poorly.

## Indexes, cost and size

- **EXPLAIN without a vector index:** Postgres uses the primary key, whose first column is `org_id`, to fetch the company's 14 passages, then sorts them by exact distance: **0.12–0.19 ms**, and it can never miss the best match.
- **With the HNSW index (`0009`):** the planner **still** picks the exact per-company scan, even when pushed away from table scans, because at this size it's cheaper. HNSW (an approximate graph index) starts to matter when **one company** has many thousands of passages. Because the index is shared by all companies and the company filter is applied to what it returns, `forTenant()` sets `hnsw.iterative_scan = strict_order` for each transaction, so a small company never gets fewer than three results because a big company's vectors were nearer.
- **Storage:** each vector is 1,024 × 4 bytes ≈ 4 KB, so about **4–5 MB per 1,000 passages**, plus a similar amount for the HNSW index (Neon's free tier has 0.5 GB per project).
- **Workers AI cost:** bge-m3 is **$0.012 per million input tokens** (1,075 neurons per million). 1,000 passages of ~40 tokens ≈ 40,000 tokens ≈ **$0.0005**. The free allowance (10,000 neurons a day) covers about 9 million tokens a day.

## Tenant isolation

- Passages and embeddings live in the **same tables and under the same forced row-level security** as the sales data. There's no separate vector database to secure or keep in step.
- Every search runs inside `forTenant()` with the company from the verified token, and also filters `org_id = $1`. No tool takes a company ID.
- **Tests:**
  - `test/search.test.ts`: test-a (10% policies) and test-b (15%, with a loyalty-card rule) share **one database**, and test-a's searches never return a passage from test-b's policies. The same question gives each company its own limit. The dedicated company searches its own database.
  - The step 6 data matrix now includes `policy_documents` and `policy_passages`: forced RLS, USING + WITH CHECK, and nothing visible with no company set.
  - All 13 cross-tenant attacks from step 7 still pass.

## Problems found and fixed

- **The dedicated database had no demo data to copy.** By design since step 7, it holds only its own company. The test setup and `npm run db:seed:dedicated` now copy the demo rows **across** from the shared database (`copyCompanyAcross`).
- **One rate-limit bucket for everyone.** The logs showed Better Auth couldn't see visitors' IPs on Workers, so every visitor shared one counter, and five wrong passwords from anyone could lock out sign-in for everybody. Fixed by reading Cloudflare's `cf-connecting-ip` header. (Steps 4–7 have the same issue.)
- **"Something went wrong" on sign-up.** The sign-in page didn't show Better Auth's reason. The likely cause was the connection request expiring (they last 10 minutes). The page now shows the real reason, and says plainly when a link has expired.

## Tests

**84 tests** in 10 files: everything from step 7, plus search (citations, abstaining, isolation, the dedicated tier, products, the admin tool's rules) and the CI question set.

## How to run

```bash
cd step-08-semantic-search-pgvector
npm install
cp .dev.vars.example .dev.vars && cp .env.example .env   # fill in, as in step 7
npm run db:migrate:all
npm run auth:migrate:local
npm test                       # 84 tests, test embedder, no AI calls
npm run eval:retrieval         # the measured run, real bge-m3 (uses your Wrangler login)
npm run embed -- --org <id> --profile standard            # load a company's policies
npm run embed -- --org <id> --profile premium --dedicated # into the enterprise database
```

## What this step taught me

- The threshold is a product decision measured with data: the question set showed a safe band, and I picked its middle.
- Real logs found a problem no test did: the shared rate-limit bucket.
- _(add your own)_

## Fix added on 30 November 2026 (found in step 10)

Better Auth is built on a server copy's first request and starts its setup in the background. If that first request was one that doesn't wait for it (a visit to `/`, `/login` or an unknown path), Cloudflare dropped the half-finished setup when the request ended, and every later request in that copy crashed with error 1101. `src/index.ts` now waits for the setup (`auth.$context`) on every request, and throws away a failed setup so the next request starts again. See step 10's NOTES.md for how it was found.

-- 0009: HNSW indexes for search by meaning.
--
-- Today each company has a handful of passages, so Postgres fetches the company's rows by
-- the primary key (org_id first) and compares every one exactly: well under a millisecond,
-- and it can never miss the best match. EXPLAIN showed exactly that (NOTES.md).
--
-- HNSW ("hierarchical navigable small world") is an APPROXIMATE nearest-neighbour index: a
-- graph that jumps quickly towards the closest vectors instead of comparing them all. It
-- starts to pay off when a search would otherwise compare many thousands of vectors.
-- Postgres's planner only uses it when it estimates that's cheaper, so adding it now changes
-- nothing at today's size, and it is ready when a big customer loads thousands of documents.
--
-- One catch: the index is shared by all companies, and the company filter (row-level
-- security and org_id = $1) is applied to what the index returns. If a big company's rows
-- crowd out a small company's, the index could return fewer than three of the small
-- company's passages. pgvector's iterative scan (hnsw.iterative_scan) keeps searching until
-- enough rows pass the filter; forTenant() turns it on for every transaction.

CREATE INDEX policy_passages_embedding_hnsw ON policy_passages USING hnsw (embedding vector_cosine_ops);
CREATE INDEX products_description_embedding_hnsw ON products USING hnsw (description_embedding vector_cosine_ops);

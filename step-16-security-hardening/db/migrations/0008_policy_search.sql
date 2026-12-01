-- 0008: Search by meaning with pgvector (book lessons 19.13 to 19.16).
--
-- A company's sales policies are stored as documents, and each numbered rule becomes one
-- PASSAGE with an EMBEDDING: 1,024 numbers from the bge-m3 model that capture what the rule
-- means. A question is embedded the same way, and the passages whose numbers point the most
-- the same way (smallest cosine distance, pgvector's <=> operator) are the best matches.
--
-- Everything stays inside the business database, the same tables and the same row-level
-- security as the sales data: no separate vector database to keep in step or to secure.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE policy_documents (
  org_id      text        NOT NULL,
  document_id text        NOT NULL CHECK (document_id ~ '^[a-z0-9-]{1,40}$'),  -- e.g. 'discounts'
  title       text        NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE policy_passages (
  org_id      text         NOT NULL,
  document_id text         NOT NULL,
  line        integer      NOT NULL CHECK (line > 0),          -- the rule's number, cited in answers
  content     text         NOT NULL CHECK (length(content) BETWEEN 1 AND 1000),
  embedding   vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  -- The company is in the foreign key too: a passage can only belong to its own company's document.
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Products get a description, and its embedding, so find_products can search by meaning.
ALTER TABLE products ADD COLUMN description text CHECK (length(description) <= 500);
ALTER TABLE products ADD COLUMN description_embedding vector(1024);

-- Forced row-level security, exactly as in 0006: USING for what a company can see,
-- WITH CHECK for what it can write. (products already has its policy from 0006.)
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_documents FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_passages FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector reads both, and add_policy_document replaces a document's passages.
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO stockroom_app;
REVOKE TRUNCATE ON policy_documents, policy_passages FROM PUBLIC, stockroom_app, neondb_owner;

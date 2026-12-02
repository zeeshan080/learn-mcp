-- 0010: each company's own playbook, served as its company-playbook skill (step 10).
--
-- Plain data that a company admin edits with update_company_playbook: a monthly sales
-- target, product terms and sign-off steps. The server renders it into the skill as QUOTED
-- DATA under a clear heading, never as instructions, so whatever an admin types can't take
-- over the model (prompt injection). `version` goes up on every change, which changes the
-- skill's content, so clients ask for approval again.

CREATE TABLE company_playbooks (
  org_id               text          PRIMARY KEY,
  monthly_sales_target numeric(14,2) NOT NULL DEFAULT 0 CHECK (monthly_sales_target >= 0),
  product_terms        text[]        NOT NULL DEFAULT '{}' CHECK (cardinality(product_terms) <= 10),
  signoff_steps        text[]        NOT NULL DEFAULT '{}' CHECK (cardinality(signoff_steps) <= 8),
  version              integer       NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at           timestamptz   NOT NULL DEFAULT now(),
  updated_by           text          NOT NULL
);

ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_playbooks FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON company_playbooks TO stockroom_app;
REVOKE TRUNCATE ON company_playbooks FROM PUBLIC, stockroom_app, neondb_owner;

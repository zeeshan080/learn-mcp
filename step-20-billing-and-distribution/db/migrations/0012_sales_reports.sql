-- 0012: year-end sales reports built by a Cloudflare Workflow (step 13).
--
-- start_sales_report inserts a row here (status 'running') and starts a Workflow run with
-- the same ID. Each step of the run updates current_step; the save step stores the report
-- as `summary` and waits for an admin's approval; the publish step re-checks who may publish.
-- The row is how the tools know a run belongs to the caller's company: row-level security
-- hides every other company's runs, so their IDs lead nowhere.

CREATE TABLE reports (
  org_id        text        NOT NULL,
  report_id     text        NOT NULL,  -- the Workflow instance ID
  started_by    text        NOT NULL,  -- the user ID from the verified token
  year          integer     NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  status        text        NOT NULL DEFAULT 'running'
                CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  current_step  text        NOT NULL DEFAULT 'queued',
  summary       jsonb,
  status_reason text,
  approved_by   text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz,
  PRIMARY KEY (org_id, report_id)
);

ALTER TABLE reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON reports FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON reports TO stockroom_app;
REVOKE TRUNCATE ON reports FROM PUBLIC, stockroom_app, neondb_owner;

-- 0004: the audit log (as in step 16): one row per tool call that changes something. Who,
-- which tool, when, the outcome and how long it took. Never arguments or personal data.
-- Append-only for the Worker.

CREATE TABLE audit_log (
  org_id      text        NOT NULL,
  seq         bigint      GENERATED ALWAYS AS IDENTITY,
  at          timestamptz NOT NULL DEFAULT now(),
  request_id  text        NOT NULL,
  user_id     text        NOT NULL,
  tool        text        NOT NULL,
  outcome     text        NOT NULL CHECK (outcome IN ('ok', 'error', 'refused', 'confirmation_required')),
  duration_ms integer     NOT NULL CHECK (duration_ms >= 0),
  PRIMARY KEY (org_id, seq)
);
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit_log FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT ON audit_log TO stockroom_app;
GRANT USAGE ON SEQUENCE audit_log_seq_seq TO stockroom_app;
REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM PUBLIC, stockroom_app;

-- 0015: security hardening (step 16).
--
--   orders.note   a short free-text note on an order (up to 200 characters). It is DATA typed
--                 by a person: tools show it marked as untrusted text and never act on it.
--   cancel_order  needs to delete an order (its lines cascade), so the connector role may now
--                 DELETE orders, still only its own company's rows (row-level security).
--   audit_log     one row per tool call that changes something: who, which tool, when, the
--                 outcome and how long it took. Never arguments, secrets or personal data.
--                 Append-only for the connector role.

ALTER TABLE orders ADD COLUMN note text CHECK (note IS NULL OR char_length(note) <= 200);

GRANT DELETE ON orders, order_items TO stockroom_app;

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
REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM PUBLIC, stockroom_app;

-- 0003: per-company settings (cached in Workers KV under org:<orgId>:settings).

CREATE TABLE company_settings (
  org_id                  text        PRIMARY KEY,
  currency                text        NOT NULL DEFAULT 'PKR' CHECK (currency IN ('PKR', 'USD', 'EUR', 'GBP', 'AED', 'SAR')),
  -- How long a purchase order may wait for a manager before a reminder (and, after three, it expires).
  approval_reminder_hours integer     NOT NULL DEFAULT 24 CHECK (approval_reminder_hours BETWEEN 1 AND 168),
  -- How many days past the expected delivery date before a delivery reminder.
  delivery_grace_days     integer     NOT NULL DEFAULT 2 CHECK (delivery_grace_days BETWEEN 0 AND 30),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  updated_by              text        NOT NULL
);
ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_settings FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;
REVOKE DELETE, TRUNCATE ON company_settings FROM PUBLIC, stockroom_app;

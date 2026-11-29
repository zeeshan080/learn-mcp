-- 0007: per-company settings (book lesson 19.11: each company keeps its own rules).
--
-- One row per company. Like every business table it carries org_id, is protected by
-- forced row-level security, and is reached only through forTenant(). The Worker caches
-- a company's settings in Workers KV under org:<orgId>:settings and clears that key
-- whenever the settings change.

CREATE TABLE company_settings (
  org_id            text          PRIMARY KEY,
  currency          text          NOT NULL DEFAULT 'PKR' CHECK (currency IN ('PKR', 'USD', 'EUR', 'GBP', 'AED', 'SAR')),
  -- The month the financial year starts (Pakistan's runs July to June).
  fiscal_year_start integer       NOT NULL DEFAULT 7 CHECK (fiscal_year_start BETWEEN 1 AND 12),
  -- Orders above this value are "large" (used by reports and alerts in later steps).
  sales_threshold   numeric(14,2) NOT NULL DEFAULT 100000 CHECK (sales_threshold >= 0),
  updated_at        timestamptz   NOT NULL DEFAULT now(),
  updated_by        text          NOT NULL
);

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_settings FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Read, create and change a company's own row. No DELETE, no TRUNCATE.
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;
REVOKE TRUNCATE ON company_settings FROM PUBLIC, stockroom_app, neondb_owner;

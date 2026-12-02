-- 0016: plans and billing (step 20). Stripe in TEST MODE only.
--
--   plans               the catalogue: free, pro and team, with their monthly units, price and
--                       features. Not company data, so no row-level security; read-only to the app.
--   company_plans       each company's plan, kept in sync by Stripe's webhook. A company with no
--                       row is on the free plan. last_event_created is the creation time of the
--                       newest Stripe event applied, so an older event that arrives late is ignored.
--   billing_checkouts   every Checkout session the server created, recorded against the company
--                       that asked for it. The webhook finds the company HERE, by session ID, never
--                       from Stripe metadata or anything the client sent.
--   stripe_events       every Stripe event processed, by its ID, so a repeated delivery changes
--                       nothing the second time.
--
-- Billing is Stockroom's own data about its customers, so these tables are used in the SHARED
-- database for every company, dedicated tier included (src/billing.ts, forBilling). The
-- migration runs on every database like the others; the enterprise copies stay empty.

CREATE TABLE plans (
  plan_id        text    PRIMARY KEY CHECK (plan_id IN ('free', 'pro', 'team')),
  name           text    NOT NULL,
  monthly_units  integer NOT NULL CHECK (monthly_units > 0),
  price_cents    integer NOT NULL CHECK (price_cents >= 0), -- US dollars, per month
  features       text[]  NOT NULL DEFAULT '{}',
  position       integer NOT NULL UNIQUE
);
INSERT INTO plans (plan_id, name, monthly_units, price_cents, features, position) VALUES
  ('free', 'Free',    500,     0, '{}',                  1),
  ('pro',  'Pro',    5000,  2900, '{reports,imports}',   2),
  ('team', 'Team',  25000,  9900, '{reports,imports}',   3);
GRANT SELECT ON plans TO stockroom_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON plans FROM PUBLIC, stockroom_app;

CREATE TABLE company_plans (
  org_id                 text        PRIMARY KEY,
  plan_id                text        NOT NULL REFERENCES plans (plan_id),
  status                 text        NOT NULL CHECK (status IN ('active', 'past_due', 'canceled')),
  stripe_customer_id     text,
  stripe_subscription_id text        UNIQUE,
  current_period_end     timestamptz,
  last_event_created     bigint      NOT NULL DEFAULT 0, -- Stripe's event.created (seconds)
  updated_at             timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE billing_checkouts (
  session_id   text        PRIMARY KEY,
  org_id       text        NOT NULL,
  plan_id      text        NOT NULL REFERENCES plans (plan_id) CHECK (plan_id <> 'free'),
  created_by   text        NOT NULL, -- the admin's user ID, from the verified token
  created_at   timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX billing_checkouts_org ON billing_checkouts (org_id, created_at DESC);

CREATE TABLE stripe_events (
  event_id    text        PRIMARY KEY,
  org_id      text        NOT NULL,
  type        text        NOT NULL,
  created     bigint      NOT NULL,
  outcome     text        NOT NULL CHECK (outcome IN ('applied', 'ignored_older', 'ignored_type')),
  received_at timestamptz NOT NULL DEFAULT now()
);

-- Row-level security, as on every company table: the company is set per transaction.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['company_plans', 'billing_checkouts', 'stripe_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I FOR ALL TO stockroom_app
      USING (org_id = current_setting('app.tenant_id', true))
      WITH CHECK (org_id = current_setting('app.tenant_id', true))$p$, t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON company_plans, billing_checkouts TO stockroom_app;
GRANT SELECT, INSERT ON stripe_events TO stockroom_app;
-- Only the outcome of an event already recorded may change (ignored_older, ignored_type).
GRANT UPDATE (outcome) ON stripe_events TO stockroom_app;
REVOKE DELETE, TRUNCATE ON company_plans, billing_checkouts, stripe_events FROM PUBLIC, stockroom_app;

-- The webhook knows only Stripe's IDs, not the company. These two functions answer exactly one
-- question each ("which company is this session / subscription ours for?") from OUR records,
-- and nothing else; the webhook then sets that company for the transaction and works under
-- row-level security like everything else. SECURITY DEFINER runs them as their owner, so they
-- can see past row-level security for that one lookup; search_path is pinned against tricks.
CREATE FUNCTION billing_org_for_checkout(p_session_id text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ SELECT org_id FROM billing_checkouts WHERE session_id = p_session_id $$;
CREATE FUNCTION billing_org_for_subscription(p_subscription_id text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$ SELECT org_id FROM company_plans WHERE stripe_subscription_id = p_subscription_id $$;
REVOKE ALL ON FUNCTION billing_org_for_checkout(text), billing_org_for_subscription(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_org_for_checkout(text), billing_org_for_subscription(text) TO stockroom_app;

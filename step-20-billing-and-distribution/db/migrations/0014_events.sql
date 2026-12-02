-- 0014: the company's event log, for the Events extension (step 15).
--
-- The events queue consumer appends every event here, and events/poll and
-- list_recent_events read it. `seq` gives the order and is the poll CURSOR. `event_id` is the
-- event's stable identifier: UNIQUE per company, so an event delivered twice by the queue
-- (at-least-once) is stored once. Payloads are minimal by design: order number, customer
-- name, total and date; never personal details.

CREATE TABLE events (
  org_id     text        NOT NULL,
  seq        bigint      GENERATED ALWAYS AS IDENTITY,
  event_id   text        NOT NULL,
  name       text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  data       jsonb       NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, seq),
  UNIQUE (org_id, event_id)
);
CREATE INDEX events_org_name_seq ON events (org_id, name, seq);

ALTER TABLE events ENABLE ROW LEVEL SECURITY;
ALTER TABLE events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON events FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Append and read only: events are never edited.
GRANT SELECT, INSERT ON events TO stockroom_app;
REVOKE TRUNCATE ON events FROM PUBLIC, stockroom_app, neondb_owner;

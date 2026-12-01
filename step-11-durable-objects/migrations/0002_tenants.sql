-- The tenants catalog: which tier each company is on and which database it uses.
-- No row means the shared tier on the shared database (HYPERDRIVE), so every new company
-- starts shared, as TENANCY.md decides. Moving a company to its own database is a data
-- copy plus one row here, with no code change.
CREATE TABLE tenants (
  org_id           TEXT    PRIMARY KEY REFERENCES organization (id) ON DELETE CASCADE,
  tier             TEXT    NOT NULL CHECK (tier IN ('shared', 'dedicated')),
  database_binding TEXT    NOT NULL CHECK (database_binding IN ('HYPERDRIVE', 'HYPERDRIVE_ENTERPRISE')),
  created_at       INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);

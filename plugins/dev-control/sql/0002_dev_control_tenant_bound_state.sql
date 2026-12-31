-- dev-control, migration 0002 (plugin version 0.2.0): installation-scoped state, tenant-bound.
--
-- Replaces 0001_dev_control_installation_state.sql, which declared the same two tables without a
-- tenant_id column, with CREATE TABLE IF NOT EXISTS and without row level security, and therefore
-- violates the W1-A plugin storage contract (ADR-002/ADR-011). 0001 is digest-pinned by plugin
-- version 0.1.0 and is kept byte-for-byte; version 0.2.0 no longer declares it. No installation
-- can have applied 0001: the installation service (PLAT-101 S3) did not exist before 0.2.0.
--
-- What this file declares and what it leaves to Core. It runs as the installation's owner role
-- with search_path = <installation schema>, pg_catalog, so the unqualified names below land in the
-- installation's own schema and nowhere else. Every table carries tenant_id uuid NOT NULL, which is
-- the plugin's half of the contract. Core's installation service adds the rest in the same
-- transaction: CHECK (tenant_id = '<installation tenant>'::uuid), ENABLE + FORCE ROW LEVEL
-- SECURITY, the tenant-context policy for the runtime role, and its DML grants. A plugin never
-- names its tenant, its roles or its schema.
--
-- No IF NOT EXISTS: the ledger decides whether a migration runs, and a table that already exists
-- when this runs is drift that must fail the migration, not be silently accepted.

CREATE TABLE dev_control_installation (
  tenant_id         uuid        NOT NULL,
  installation_id   uuid        NOT NULL,
  schema_version    integer     NOT NULL,
  projector_state   jsonb       NOT NULL DEFAULT '{"state_version":1,"streams":[]}'::jsonb,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT dev_control_installation_pkey PRIMARY KEY (tenant_id, installation_id)
);

CREATE TABLE dev_control_host_event (
  tenant_id         uuid        NOT NULL,
  installation_id   uuid        NOT NULL,
  event_id          text        NOT NULL,
  host_id           text        NOT NULL,
  producer_id       text        NOT NULL,
  sequence          bigint      NOT NULL,
  payload           jsonb       NOT NULL,
  recorded_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT dev_control_host_event_pkey PRIMARY KEY (tenant_id, installation_id, event_id),
  CONSTRAINT dev_control_host_event_installation_fkey
    FOREIGN KEY (tenant_id, installation_id)
    REFERENCES dev_control_installation (tenant_id, installation_id) ON DELETE CASCADE
);

-- Ordering within a stream is per tenant and installation. Without the leading scope columns an
-- index scan could serve a row from a neighbouring installation.
CREATE INDEX dev_control_host_event_stream_idx
  ON dev_control_host_event (tenant_id, installation_id, host_id, producer_id, sequence);

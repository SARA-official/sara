-- dev-control, migration 0001: installation-scoped state.
--
-- Declared by `plugins/dev-control/plugin.manifest.json` and NOT applied by anything yet. Applying
-- a plugin migration is Core's installation service (PLAT-101), which does not exist; this file is
-- the plugin's half of that contract and is verified against the manifest by digest, so the
-- declaration cannot drift from the statements it claims to name.
--
-- Every table is keyed by `installation_id` and every row is reachable only through it. That is
-- what "installation-only storage" means here: two installations of this plugin share a schema and
-- share no rows. The scope is a column, a primary key component, and a foreign key — not a
-- convention a query is expected to remember.

CREATE TABLE IF NOT EXISTS dev_control_installation (
  installation_id   uuid        NOT NULL PRIMARY KEY,
  schema_version    integer     NOT NULL,
  projector_state   jsonb       NOT NULL DEFAULT '{"state_version":1,"streams":[]}'::jsonb,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS dev_control_host_event (
  installation_id   uuid        NOT NULL
    REFERENCES dev_control_installation (installation_id) ON DELETE CASCADE,
  event_id          text        NOT NULL,
  host_id           text        NOT NULL,
  producer_id       text        NOT NULL,
  sequence          bigint      NOT NULL,
  payload           jsonb       NOT NULL,
  recorded_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (installation_id, event_id)
);

-- Ordering within a stream is per installation. Without the leading scope column an index scan
-- could serve a row from a neighbouring installation.
CREATE INDEX IF NOT EXISTS dev_control_host_event_stream_idx
  ON dev_control_host_event (installation_id, host_id, producer_id, sequence);

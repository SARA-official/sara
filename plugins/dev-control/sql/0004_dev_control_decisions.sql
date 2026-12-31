-- dev-control, migration 0004 (plugin version 0.4.0): recorded decisions (D3, PLG-L06 partial).
--
-- The decision store (`decisions/src/store.ts`) decides the transitions (proposed -> decided ->
-- superseded; a decided text is never overwritten); this table only keeps its result. A decision is
-- stored whole as the store's JSON value with a revision, so a write is conditional on the revision
-- it was computed from. `status` is repeated as a column so the database refuses a value outside the
-- vocabulary and a list can filter without reading the JSON.
--
-- Same contract as 0002 and 0003: runs as the installation's owner role with search_path =
-- <installation schema>, pg_catalog; the table carries tenant_id uuid NOT NULL and Core's
-- installation service adds the tenant CHECK, ENABLE + FORCE ROW LEVEL SECURITY, the runtime-role
-- policy and its DML grants in the same transaction. No IF NOT EXISTS, no procedural code: the
-- ledger decides whether this runs.

CREATE TABLE dev_control_decision (
  tenant_id         uuid        NOT NULL,
  decision_id       text        NOT NULL,
  revision          bigint      NOT NULL,
  status            text        NOT NULL,
  record            jsonb       NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT dev_control_decision_pkey PRIMARY KEY (tenant_id, decision_id),
  CONSTRAINT dev_control_decision_revision_check CHECK (revision >= 1),
  CONSTRAINT dev_control_decision_status_check
    CHECK (status IN ('proposed', 'decided', 'superseded')),
  CONSTRAINT dev_control_decision_record_check CHECK (jsonb_typeof(record) = 'object')
);

CREATE INDEX dev_control_decision_created_idx
  ON dev_control_decision (tenant_id, created_at DESC);

-- dev-control, migration 0003 (plugin version 0.3.0): durable work items (DEV-603).
--
-- The work-item domain (`work-items/src/index.ts`) decides identity, precedence and status mapping;
-- these tables only keep its result. An item is stored whole as the domain's JSON value, and every
-- source reference that resolves to it is a row of its own, so identity is enforced by the
-- database -- one (source, external_id) can never name two items -- rather than by a lookup the
-- handler is expected to remember.
--
-- Same contract as 0002: runs as the installation's owner role with search_path = <installation
-- schema>, pg_catalog; every table carries tenant_id uuid NOT NULL and Core's installation service
-- adds the tenant CHECK, ENABLE + FORCE ROW LEVEL SECURITY, the runtime-role policy and its DML
-- grants in the same transaction. No IF NOT EXISTS, no procedural code: the ledger decides whether
-- this runs.

CREATE TABLE dev_control_work_item (
  tenant_id         uuid        NOT NULL,
  item_id           text        NOT NULL,
  revision          bigint      NOT NULL,
  item              jsonb       NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT dev_control_work_item_pkey PRIMARY KEY (tenant_id, item_id),
  CONSTRAINT dev_control_work_item_revision_check CHECK (revision >= 1),
  CONSTRAINT dev_control_work_item_object_check CHECK (jsonb_typeof(item) = 'object')
);

CREATE TABLE dev_control_work_item_ref (
  tenant_id         uuid        NOT NULL,
  source            text        NOT NULL,
  external_id       text        NOT NULL,
  item_id           text        NOT NULL,
  CONSTRAINT dev_control_work_item_ref_pkey PRIMARY KEY (tenant_id, source, external_id),
  CONSTRAINT dev_control_work_item_ref_source_check
    CHECK (source IN ('manual', 'sara', 'github', 'custom')),
  CONSTRAINT dev_control_work_item_ref_item_fkey
    FOREIGN KEY (tenant_id, item_id)
    REFERENCES dev_control_work_item (tenant_id, item_id) ON DELETE CASCADE
);

CREATE INDEX dev_control_work_item_ref_item_idx
  ON dev_control_work_item_ref (tenant_id, item_id);

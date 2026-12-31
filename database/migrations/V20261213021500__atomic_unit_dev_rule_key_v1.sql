-- Schema V1: stored rule key for the knowledge door's rule version reader.
-- Additive only. No row, grant, owner, RLS policy or existing data is changed.
-- The reader filtered with qualifiers_json #>> '{fields,rule_key}'. Under forced RLS that
-- expression is not leakproof, so the filter ran after the policy over every atomic_unit row
-- (78,684 blocks, 324.2 ms median on a copy, 2026-12-12). A stored column plus B-tree returns
-- the same rows through the index condition (2,860 blocks, 30.7 ms); the value sets are equal
-- (6,278 keys, 0 differences in either direction).
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

ALTER TABLE public.atomic_unit
  ADD COLUMN IF NOT EXISTS dev_rule_key text
  GENERATED ALWAYS AS (qualifiers_json #>> '{fields,rule_key}') STORED;

CREATE INDEX IF NOT EXISTS idx_atomic_unit_dev_rule_key_v1
  ON public.atomic_unit (tenant_id, workspace_key, label_key, dev_rule_key);

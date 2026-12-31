-- Schema V1: stored issue id for the knowledge page bundle's issue expansion.
-- Additive only. No row, grant, owner, RLS policy or existing data is changed.
-- `knowledge_bundle_v1` (knowledgePageBundle.ts) adds every dev.issue whose
-- qualifiers_json #>> '{fields,issue_id}' equals an issue id of a page root. Under forced RLS that
-- expression is not leakproof, so the filter ran after the policy over every dev.issue unit of the
-- epoch (Demo 18.12.2026, door actor, hook page with 29 issue roots: 5,863 policy checks for 15 rows,
-- 90,612 of 100,318 buffers, 2,422 ms). A stored column plus B-tree lets the equality run as an index
-- condition before the policy, the same way as dev_rule_key (V20261213021500).
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

ALTER TABLE public.atomic_unit
  ADD COLUMN IF NOT EXISTS dev_issue_id text
  GENERATED ALWAYS AS (qualifiers_json #>> '{fields,issue_id}') STORED;

CREATE INDEX IF NOT EXISTS idx_atomic_unit_dev_issue_id_v1
  ON public.atomic_unit (tenant_id, workspace_key, label_key, dev_issue_id);

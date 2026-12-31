/**
 * Migration: AU4 Memory Firewall promotion linkage v1.
 *
 * This is an additive, default-off compatibility boundary. It records exact
 * lineage between the reviewed Memory Firewall candidate, the legacy primary
 * record, the governed rollout decision, and the reconciled Atomic Unit. It
 * does not enable an Atomic Unit consumer or change an existing read path.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE UNIQUE INDEX IF NOT EXISTS idx_prepared_memory_candidate_tenant_id_id_unique
  ON public.prepared_memory_candidate (tenant_id, id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_knowledge_record_tenant_id_id_unique
  ON public.ai_knowledge_record (tenant_id, id);

CREATE TABLE IF NOT EXISTS public.atomic_unit_memory_promotion_link (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  workspace_key UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::uuid,
  prepared_memory_candidate_id UUID NOT NULL,
  legacy_knowledge_record_id UUID NOT NULL,
  capability_id TEXT NOT NULL,
  capability_version TEXT NOT NULL,
  materialization_rollout_decision_id UUID NOT NULL,
  materialization_rollout_decision_revision TEXT NOT NULL,
  materialization_rollout_evidence_hash TEXT NOT NULL,
  read_rollout_decision_id UUID NULL,
  read_rollout_decision_revision TEXT NULL,
  read_rollout_evidence_hash TEXT NULL,
  source_hash TEXT NOT NULL,
  atomic_candidate_id UUID NOT NULL,
  atomic_candidate_created_at TIMESTAMPTZ NOT NULL,
  atomic_materialization_operation_id UUID NULL,
  atomic_unit_id UUID NULL,
  state TEXT NOT NULL DEFAULT 'candidate_persisted',
  read_primary TEXT NOT NULL DEFAULT 'legacy',
  rollback_generation BIGINT NOT NULL DEFAULT 0,
  rollback_reason TEXT NULL,
  rolled_back_at TIMESTAMPTZ NULL,
  last_error_code TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT atomic_unit_memory_promotion_tenant_candidate_unique
    UNIQUE (tenant_id, prepared_memory_candidate_id),
  CONSTRAINT atomic_unit_memory_promotion_workspace_check CHECK (
    workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
  ),
  CONSTRAINT atomic_unit_memory_promotion_prepared_fkey
    FOREIGN KEY (tenant_id, prepared_memory_candidate_id)
    REFERENCES public.prepared_memory_candidate(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_memory_promotion_legacy_fkey
    FOREIGN KEY (tenant_id, legacy_knowledge_record_id)
    REFERENCES public.ai_knowledge_record(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_memory_promotion_materialization_rollout_fkey
    FOREIGN KEY (tenant_id, materialization_rollout_decision_id)
    REFERENCES public.tool_broker_capability_rollout_decision(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_memory_promotion_read_rollout_fkey
    FOREIGN KEY (tenant_id, read_rollout_decision_id)
    REFERENCES public.tool_broker_capability_rollout_decision(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_memory_promotion_candidate_fkey
    FOREIGN KEY (
      tenant_id, workspace_key, atomic_candidate_id, atomic_candidate_created_at
    ) REFERENCES public.atomic_unit_candidate(
      tenant_id, workspace_key, id, created_at
    ) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_memory_promotion_materialization_fkey
    FOREIGN KEY (tenant_id, workspace_key, atomic_materialization_operation_id)
    REFERENCES public.atomic_unit_materialization_operation(
      tenant_id, workspace_key, operation_id
    ) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_memory_promotion_unit_fkey
    FOREIGN KEY (tenant_id, workspace_key, atomic_unit_id)
    REFERENCES public.atomic_unit(tenant_id, workspace_key, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_memory_promotion_state_check CHECK (
    state IN (
      'candidate_persisted', 'atomic_shadow', 'atomic_primary', 'rolled_back',
      'source_invalidated', 'cancelled', 'failed'
    )
  ),
  CONSTRAINT atomic_unit_memory_promotion_primary_check CHECK (
    read_primary IN ('legacy', 'atomic')
    AND (
      read_primary <> 'atomic'
      OR (
        state = 'atomic_primary'
        AND read_rollout_decision_id IS NOT NULL
        AND read_rollout_decision_revision IS NOT NULL
        AND read_rollout_evidence_hash IS NOT NULL
      )
    )
  ),
  CONSTRAINT atomic_unit_memory_promotion_materialization_shape CHECK (
    atomic_unit_id IS NULL OR atomic_materialization_operation_id IS NOT NULL
  ),
  CONSTRAINT atomic_unit_memory_promotion_completed_shape CHECK (
    state NOT IN ('atomic_shadow', 'atomic_primary', 'rolled_back')
    OR (atomic_materialization_operation_id IS NOT NULL AND atomic_unit_id IS NOT NULL)
  ),
  CONSTRAINT atomic_unit_memory_promotion_rollback_shape CHECK (
    (state = 'rolled_back' AND read_primary = 'legacy' AND rolled_back_at IS NOT NULL
      AND rollback_reason IS NOT NULL AND rollback_generation > 0)
    OR state <> 'rolled_back'
  ),
  CONSTRAINT atomic_unit_memory_promotion_hashes_check CHECK (
    materialization_rollout_evidence_hash ~ '^[a-f0-9]{64}$'
    AND (read_rollout_evidence_hash IS NULL OR read_rollout_evidence_hash ~ '^[a-f0-9]{64}$')
    AND source_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT atomic_unit_memory_promotion_text_bounds CHECK (
    char_length(capability_id) BETWEEN 1 AND 200
    AND char_length(capability_version) BETWEEN 1 AND 128
    AND char_length(materialization_rollout_decision_revision) BETWEEN 1 AND 128
    AND (
      read_rollout_decision_revision IS NULL
      OR char_length(read_rollout_decision_revision) BETWEEN 1 AND 128
    )
    AND (rollback_reason IS NULL OR char_length(rollback_reason) BETWEEN 1 AND 500)
    AND (last_error_code IS NULL OR char_length(last_error_code) BETWEEN 1 AND 160)
  )
);

CREATE INDEX IF NOT EXISTS idx_atomic_unit_memory_promotion_atomic_candidate
  ON public.atomic_unit_memory_promotion_link (
    tenant_id, workspace_key, atomic_candidate_id, atomic_candidate_created_at
  );

CREATE INDEX IF NOT EXISTS idx_atomic_unit_memory_promotion_read_primary
  ON public.atomic_unit_memory_promotion_link (tenant_id, capability_id, read_primary, updated_at);

CREATE OR REPLACE FUNCTION public.atomic_unit_memory_promotion_guard_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF ROW(
      NEW.tenant_id, NEW.workspace_key, NEW.prepared_memory_candidate_id,
      NEW.legacy_knowledge_record_id, NEW.capability_id, NEW.capability_version,
      NEW.materialization_rollout_decision_id, NEW.materialization_rollout_decision_revision,
      NEW.materialization_rollout_evidence_hash, NEW.source_hash, NEW.atomic_candidate_id,
      NEW.atomic_candidate_created_at, NEW.created_at
    ) IS DISTINCT FROM ROW(
      OLD.tenant_id, OLD.workspace_key, OLD.prepared_memory_candidate_id,
      OLD.legacy_knowledge_record_id, OLD.capability_id, OLD.capability_version,
      OLD.materialization_rollout_decision_id, OLD.materialization_rollout_decision_revision,
      OLD.materialization_rollout_evidence_hash, OLD.source_hash, OLD.atomic_candidate_id,
      OLD.atomic_candidate_created_at, OLD.created_at
    ) THEN
      RAISE EXCEPTION 'Atomic Unit memory promotion lineage is immutable'
        USING ERRCODE = '23514';
    END IF;

    IF OLD.state IN ('rolled_back', 'source_invalidated', 'cancelled')
      AND NEW.state IS DISTINCT FROM OLD.state THEN
      RAISE EXCEPTION 'Terminal Atomic Unit memory promotion state cannot be reopened'
        USING ERRCODE = '23514';
    END IF;

    IF OLD.state = 'candidate_persisted'
      AND NEW.state NOT IN (
        'candidate_persisted', 'atomic_shadow', 'atomic_primary',
        'source_invalidated', 'cancelled', 'failed'
      ) THEN
      RAISE EXCEPTION 'Invalid Atomic Unit memory promotion transition'
        USING ERRCODE = '23514';
    END IF;

    IF OLD.state = 'atomic_shadow'
      AND NEW.state NOT IN ('atomic_shadow', 'atomic_primary', 'rolled_back', 'source_invalidated') THEN
      RAISE EXCEPTION 'Invalid Atomic Unit memory promotion transition'
        USING ERRCODE = '23514';
    END IF;

    IF OLD.state = 'atomic_primary'
      AND NEW.state NOT IN ('atomic_primary', 'rolled_back', 'source_invalidated') THEN
      RAISE EXCEPTION 'Invalid Atomic Unit memory promotion transition'
        USING ERRCODE = '23514';
    END IF;

    IF OLD.state = 'failed'
      AND NEW.state NOT IN ('failed', 'source_invalidated') THEN
      RAISE EXCEPTION 'Failed Atomic Unit memory promotion cannot be reopened'
        USING ERRCODE = '23514';
    END IF;

    NEW.updated_at := NOW();
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.atomic_unit_memory_promotion_guard_v1() FROM PUBLIC;

DROP TRIGGER IF EXISTS atomic_unit_memory_promotion_guard
  ON public.atomic_unit_memory_promotion_link;
CREATE TRIGGER atomic_unit_memory_promotion_guard
BEFORE UPDATE ON public.atomic_unit_memory_promotion_link
FOR EACH ROW EXECUTE FUNCTION public.atomic_unit_memory_promotion_guard_v1();

ALTER TABLE public.atomic_unit_memory_promotion_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_memory_promotion_link FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS atomic_unit_memory_promotion_tenant_policy
  ON public.atomic_unit_memory_promotion_link;
CREATE POLICY atomic_unit_memory_promotion_tenant_policy
  ON public.atomic_unit_memory_promotion_link
  USING (tenant_id = public.app_current_tenant_id())
  WITH CHECK (tenant_id = public.app_current_tenant_id());

REVOKE ALL ON public.atomic_unit_memory_promotion_link FROM PUBLIC;

DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sara_app') THEN
    GRANT SELECT, INSERT ON public.atomic_unit_memory_promotion_link TO sara_app;
    GRANT UPDATE (
      atomic_materialization_operation_id, atomic_unit_id, state, read_primary,
      read_rollout_decision_id, read_rollout_decision_revision, read_rollout_evidence_hash,
      rollback_generation, rollback_reason, rolled_back_at, last_error_code, updated_at
    ) ON public.atomic_unit_memory_promotion_link TO sara_app;
  END IF;
END
$grants$;
`

export const rollbackSql = `
DROP TABLE IF EXISTS public.atomic_unit_memory_promotion_link;
DROP FUNCTION IF EXISTS public.atomic_unit_memory_promotion_guard_v1();
DROP INDEX IF EXISTS public.idx_ai_knowledge_record_tenant_id_id_unique;
DROP INDEX IF EXISTS public.idx_prepared_memory_candidate_tenant_id_id_unique;
`

export async function up(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (transaction) => {
    await sql.raw(migrationSql).execute(transaction)
  })
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (transaction) => {
    await sql.raw(rollbackSql).execute(transaction)
  })
}

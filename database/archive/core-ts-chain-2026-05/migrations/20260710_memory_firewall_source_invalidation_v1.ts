/**
 * Migration: M11 source-policy propagation for identity and memory candidates.
 *
 * Candidate and canonical state must become unusable in the same transaction
 * that materially changes, deletes, or excludes an object source.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
CREATE OR REPLACE FUNCTION public.invalidate_memory_firewall_dependents()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_object_id UUID;
  v_tenant_id UUID;
  v_now TIMESTAMPTZ := NOW();
BEGIN
  v_object_id := OLD.id;
  v_tenant_id := OLD.tenant_id;

  IF TG_OP = 'UPDATE'
    AND OLD.source_hash IS NOT DISTINCT FROM NEW.source_hash
    AND OLD.source_version IS NOT DISTINCT FROM NEW.source_version
    AND OLD.deleted_at IS NOT DISTINCT FROM NEW.deleted_at
    AND OLD.no_ai_usage IS NOT DISTINCT FROM NEW.no_ai_usage
  THEN
    RETURN NEW;
  END IF;

  UPDATE public.object_relationship AS relationship
  SET
    is_active = FALSE,
    valid_to = COALESCE(relationship.valid_to, v_now),
    updated_at = v_now
  FROM public.prepared_object_relation_candidate AS candidate
  WHERE candidate.tenant_id = v_tenant_id
    AND EXISTS (SELECT 1 FROM public.tenant WHERE id = v_tenant_id)
    AND candidate.promoted_relationship_id = relationship.id
    AND candidate.invalidated_at IS NULL
    AND (
      candidate.source_object_ref_id = v_object_id
      OR candidate.target_object_ref_id = v_object_id
    );

  INSERT INTO public.prepared_candidate_review_event (
    tenant_id,
    candidate_kind,
    candidate_id,
    action,
    actor_user_id,
    reason,
    decision_json
  )
  SELECT
    candidate.tenant_id,
    'relation',
    candidate.id,
    'invalidated',
    NULL,
    'source_policy_changed',
    jsonb_build_object('object_ref_id', v_object_id, 'trigger_operation', TG_OP)
  FROM public.prepared_object_relation_candidate AS candidate
  WHERE candidate.tenant_id = v_tenant_id
    AND EXISTS (SELECT 1 FROM public.tenant WHERE id = v_tenant_id)
    AND candidate.invalidated_at IS NULL
    AND candidate.candidate_status NOT IN ('rejected', 'superseded', 'stale')
    AND (
      candidate.source_object_ref_id = v_object_id
      OR candidate.target_object_ref_id = v_object_id
    );

  UPDATE public.prepared_object_relation_candidate AS candidate
  SET
    candidate_status = 'stale',
    policy_state = 'stale',
    invalidated_at = v_now,
    updated_at = v_now
  WHERE candidate.tenant_id = v_tenant_id
    AND candidate.invalidated_at IS NULL
    AND candidate.candidate_status NOT IN ('rejected', 'superseded', 'stale')
    AND (
      candidate.source_object_ref_id = v_object_id
      OR candidate.target_object_ref_id = v_object_id
    );

  UPDATE public.ai_knowledge_record AS record
  SET
    is_current = FALSE,
    invalidated_at = COALESCE(record.invalidated_at, v_now),
    updated_at = v_now
  FROM public.prepared_memory_candidate AS candidate
  WHERE candidate.tenant_id = v_tenant_id
    AND EXISTS (SELECT 1 FROM public.tenant WHERE id = v_tenant_id)
    AND candidate.ai_knowledge_record_id = record.id
    AND candidate.invalidated_at IS NULL
    AND (
      candidate.object_ref_id = v_object_id
      OR candidate.source_refs @> jsonb_build_array('object_ref:' || v_object_id::text)
    );

  INSERT INTO public.prepared_candidate_review_event (
    tenant_id,
    candidate_kind,
    candidate_id,
    action,
    actor_user_id,
    reason,
    decision_json
  )
  SELECT
    candidate.tenant_id,
    'memory',
    candidate.id,
    'invalidated',
    NULL,
    'source_policy_changed',
    jsonb_build_object('object_ref_id', v_object_id, 'trigger_operation', TG_OP)
  FROM public.prepared_memory_candidate AS candidate
  WHERE candidate.tenant_id = v_tenant_id
    AND EXISTS (SELECT 1 FROM public.tenant WHERE id = v_tenant_id)
    AND candidate.invalidated_at IS NULL
    AND candidate.candidate_status NOT IN ('rejected', 'superseded', 'stale')
    AND (
      candidate.object_ref_id = v_object_id
      OR candidate.source_refs @> jsonb_build_array('object_ref:' || v_object_id::text)
    );

  UPDATE public.prepared_memory_candidate AS candidate
  SET
    candidate_status = 'stale',
    policy_state = 'stale',
    invalidated_at = v_now,
    updated_at = v_now
  WHERE candidate.tenant_id = v_tenant_id
    AND candidate.invalidated_at IS NULL
    AND candidate.candidate_status NOT IN ('rejected', 'superseded', 'stale')
    AND (
      candidate.object_ref_id = v_object_id
      OR candidate.source_refs @> jsonb_build_array('object_ref:' || v_object_id::text)
    );

  UPDATE public.object_identity_rejection AS rejection
  SET active = FALSE, updated_at = v_now
  WHERE rejection.tenant_id = v_tenant_id
    AND rejection.active = TRUE
    AND (
      rejection.source_object_ref_id = v_object_id
      OR rejection.target_object_ref_id = v_object_id
    );

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.invalidate_memory_firewall_dependents() FROM PUBLIC;

DROP TRIGGER IF EXISTS object_ref_memory_firewall_invalidation ON public.object_ref;
CREATE TRIGGER object_ref_memory_firewall_invalidation
BEFORE UPDATE OF source_hash, source_version, deleted_at, no_ai_usage OR DELETE
ON public.object_ref
FOR EACH ROW
EXECUTE FUNCTION public.invalidate_memory_firewall_dependents();
`

export const rollbackSql = `
DROP TRIGGER IF EXISTS object_ref_memory_firewall_invalidation ON public.object_ref;
DROP FUNCTION IF EXISTS public.invalidate_memory_firewall_dependents();
`

export async function up(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(migrationSql).execute(trx)
  })
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(rollbackSql).execute(trx)
  })
}

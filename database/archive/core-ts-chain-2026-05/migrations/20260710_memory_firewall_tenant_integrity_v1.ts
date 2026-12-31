/**
 * Migration: M11 database-enforced tenant integrity for candidate and relation edges.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
ALTER TABLE public.prepared_object_relation_candidate
  DROP CONSTRAINT IF EXISTS prepared_relation_candidate_policy_state_check,
  ADD CONSTRAINT prepared_relation_candidate_policy_state_check CHECK (
    policy_state IN (
      'auto_accept_eligible', 'review_required', 'accepted', 'blocked', 'rejected',
      'promoted', 'stale'
    )
  );

CREATE OR REPLACE FUNCTION public.assert_memory_firewall_tenant_integrity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ref TEXT;
  v_ref_id UUID;
BEGIN
  IF TG_TABLE_NAME IN (
    'prepared_object_relation_candidate',
    'object_identity_rejection',
    'object_relationship'
  ) THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.object_ref
      WHERE id = NEW.source_object_ref_id AND tenant_id = NEW.tenant_id
    ) THEN
      RAISE EXCEPTION 'Cross-tenant or missing source object reference'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.target_object_ref_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.object_ref
      WHERE id = NEW.target_object_ref_id AND tenant_id = NEW.tenant_id
    ) THEN
      RAISE EXCEPTION 'Cross-tenant or missing target object reference'
        USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME = 'prepared_memory_candidate' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.object_ref
      WHERE id = NEW.object_ref_id AND tenant_id = NEW.tenant_id
    ) THEN
      RAISE EXCEPTION 'Cross-tenant or missing memory scope object reference'
        USING ERRCODE = '23514';
    END IF;
    FOR v_ref IN
      SELECT value
      FROM jsonb_array_elements_text(COALESCE(NEW.source_refs, '[]'::jsonb)) AS value
    LOOP
      IF v_ref !~* '^object_ref:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RAISE EXCEPTION 'Memory source reference must use object_ref:<uuid>'
          USING ERRCODE = '23514';
      END IF;
      v_ref_id := substring(v_ref FROM 12)::uuid;
      IF NOT EXISTS (
        SELECT 1 FROM public.object_ref
        WHERE id = v_ref_id AND tenant_id = NEW.tenant_id
      ) THEN
        RAISE EXCEPTION 'Cross-tenant or missing memory source reference'
          USING ERRCODE = '23514';
      END IF;
    END LOOP;
  END IF;

  IF TG_TABLE_NAME IN ('prepared_object_relation_candidate', 'prepared_memory_candidate') THEN
    FOR v_ref IN
      SELECT value
      FROM jsonb_array_elements_text(COALESCE(NEW.evidence->'evidence_refs', '[]'::jsonb)) AS value
    LOOP
      IF v_ref !~* '^object_ref:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RAISE EXCEPTION 'Candidate evidence reference must use object_ref:<uuid>'
          USING ERRCODE = '23514';
      END IF;
      v_ref_id := substring(v_ref FROM 12)::uuid;
      IF NOT EXISTS (
        SELECT 1 FROM public.object_ref
        WHERE id = v_ref_id AND tenant_id = NEW.tenant_id
      ) THEN
        RAISE EXCEPTION 'Cross-tenant or missing candidate evidence reference'
          USING ERRCODE = '23514';
      END IF;
    END LOOP;
  END IF;

  IF TG_TABLE_NAME = 'prepared_memory_candidate' THEN
    FOR v_ref IN
      SELECT value
      FROM jsonb_array_elements_text(COALESCE(NEW.contradiction_refs, '[]'::jsonb)) AS value
    LOOP
      IF v_ref !~* '^object_ref:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RAISE EXCEPTION 'Memory contradiction reference must use object_ref:<uuid>'
          USING ERRCODE = '23514';
      END IF;
      v_ref_id := substring(v_ref FROM 12)::uuid;
      IF NOT EXISTS (
        SELECT 1 FROM public.object_ref
        WHERE id = v_ref_id AND tenant_id = NEW.tenant_id
      ) THEN
        RAISE EXCEPTION 'Cross-tenant or missing memory contradiction reference'
          USING ERRCODE = '23514';
      END IF;
    END LOOP;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.assert_memory_firewall_tenant_integrity() FROM PUBLIC;

DROP TRIGGER IF EXISTS relation_candidate_tenant_integrity ON public.prepared_object_relation_candidate;
CREATE TRIGGER relation_candidate_tenant_integrity
BEFORE INSERT OR UPDATE OF tenant_id, source_object_ref_id, target_object_ref_id, evidence
ON public.prepared_object_relation_candidate
FOR EACH ROW EXECUTE FUNCTION public.assert_memory_firewall_tenant_integrity();

DROP TRIGGER IF EXISTS memory_candidate_tenant_integrity ON public.prepared_memory_candidate;
CREATE TRIGGER memory_candidate_tenant_integrity
BEFORE INSERT OR UPDATE OF tenant_id, object_ref_id, evidence, source_refs, contradiction_refs
ON public.prepared_memory_candidate
FOR EACH ROW EXECUTE FUNCTION public.assert_memory_firewall_tenant_integrity();

DROP TRIGGER IF EXISTS identity_rejection_tenant_integrity ON public.object_identity_rejection;
CREATE TRIGGER identity_rejection_tenant_integrity
BEFORE INSERT OR UPDATE OF tenant_id, source_object_ref_id, target_object_ref_id
ON public.object_identity_rejection
FOR EACH ROW EXECUTE FUNCTION public.assert_memory_firewall_tenant_integrity();

DROP TRIGGER IF EXISTS object_relationship_tenant_integrity ON public.object_relationship;
CREATE TRIGGER object_relationship_tenant_integrity
BEFORE INSERT OR UPDATE OF tenant_id, source_object_ref_id, target_object_ref_id
ON public.object_relationship
FOR EACH ROW EXECUTE FUNCTION public.assert_memory_firewall_tenant_integrity();
`

export const rollbackSql = `
DROP TRIGGER IF EXISTS object_relationship_tenant_integrity ON public.object_relationship;
DROP TRIGGER IF EXISTS identity_rejection_tenant_integrity ON public.object_identity_rejection;
DROP TRIGGER IF EXISTS memory_candidate_tenant_integrity ON public.prepared_memory_candidate;
DROP TRIGGER IF EXISTS relation_candidate_tenant_integrity ON public.prepared_object_relation_candidate;
DROP FUNCTION IF EXISTS public.assert_memory_firewall_tenant_integrity();
UPDATE public.prepared_object_relation_candidate
SET policy_state = 'review_required'
WHERE policy_state = 'accepted';
ALTER TABLE public.prepared_object_relation_candidate
  DROP CONSTRAINT IF EXISTS prepared_relation_candidate_policy_state_check,
  ADD CONSTRAINT prepared_relation_candidate_policy_state_check CHECK (
    policy_state IN (
      'auto_accept_eligible', 'review_required', 'blocked', 'rejected', 'promoted', 'stale'
    )
  );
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

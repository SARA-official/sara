import { sql, type Kysely } from 'kysely'

export const migrationSql = `
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

INSERT INTO public.atomic_unit_projection_writer_control (
  tenant_id,
  object_family,
  capability_id,
  capability_version,
  stage,
  decision_id,
  decision_revision,
  reason
)
SELECT DISTINCT
  existing_record.tenant_id,
  existing_record.object_family,
  'atomic-units.compatibility.' || existing_record.object_family,
  '1.0.0',
  'legacy_primary',
  gen_random_uuid(),
  'legacy-baseline-1',
  'AU6_EXISTING_KNOWLEDGE_BASELINE'
FROM (
  SELECT
    knowledge_record.tenant_id,
    COALESCE(
      NULLIF(btrim(knowledge_record.primary_entity_type), ''),
      NULLIF(btrim(knowledge_record.record_type), '')
    ) AS object_family
  FROM public.ai_knowledge_record AS knowledge_record
  JOIN public.tenant AS tenant_record
    ON tenant_record.id = knowledge_record.tenant_id
) AS existing_record
WHERE existing_record.object_family IS NOT NULL
ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION public.atomic_unit_projection_lock_heads_v1(
  target_tenant_id UUID,
  target_workspace_key UUID,
  target_object_ref_id UUID
) RETURNS TABLE (
  head_key_hash TEXT,
  head_version BIGINT
) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $$
BEGIN
  IF public.app_current_tenant_id() IS DISTINCT FROM target_tenant_id THEN
    RAISE EXCEPTION 'Projection selection tenant access denied'
      USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT encode(head_record.head_key_hash, 'hex'),
         head_record.head_version::BIGINT
  FROM public.atomic_unit_head AS head_record
  WHERE head_record.tenant_id = target_tenant_id
    AND head_record.workspace_key = target_workspace_key
    AND (head_record.subject_object_ref_id = target_object_ref_id
      OR head_record.primary_scope_object_ref_id = target_object_ref_id)
    AND head_record.exposure_state IN ('active', 'contested')
  ORDER BY head_record.head_key_hash
  FOR SHARE OF head_record;
END
$$;
REVOKE ALL ON FUNCTION public.atomic_unit_projection_lock_heads_v1(UUID, UUID, UUID)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.atomic_unit_projection_lock_heads_v1(UUID, UUID, UUID)
  TO sara_app;

CREATE OR REPLACE FUNCTION public.atomic_unit_compatibility_record_fence_v2()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $$
DECLARE
  record_object_family TEXT;
  writer_stage TEXT;
  referenced_projection_id UUID;
  locked_projection_id UUID;
  projection_unit_ids JSONB;
  selected_unit_ids JSONB;
BEGIN
  record_object_family := COALESCE(
    NULLIF(btrim(NEW.primary_entity_type), ''),
    NULLIF(btrim(NEW.record_type), '')
  );
  IF record_object_family IS NULL THEN
    RAISE EXCEPTION 'Knowledge record lacks a writer-control object family'
      USING ERRCODE = '23514';
  END IF;

  SELECT control_record.stage
    INTO writer_stage
  FROM public.atomic_unit_projection_writer_control AS control_record
  WHERE control_record.tenant_id = NEW.tenant_id
    AND control_record.object_family = record_object_family
  FOR SHARE OF control_record;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Projection writer control is not provisioned for tenant % object family %',
      NEW.tenant_id, record_object_family
      USING ERRCODE = '55000';
  END IF;

  IF NEW.metadata_json->>'projection_origin' IS DISTINCT FROM 'atomic_units' THEN
    IF writer_stage IN ('compatibility_primary', 'writer_freeze') THEN
      IF TG_OP = 'UPDATE'
        AND OLD.is_current IS TRUE
        AND NEW.is_current IS FALSE
        AND OLD.invalidated_at IS NULL
        AND NEW.invalidated_at IS NOT NULL
        AND (to_jsonb(NEW) - ARRAY['is_current', 'invalidated_at', 'updated_at'])
          IS NOT DISTINCT FROM
            (to_jsonb(OLD) - ARRAY['is_current', 'invalidated_at', 'updated_at']) THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION 'Legacy Knowledge generation is frozen for tenant % object family %',
        NEW.tenant_id, record_object_family
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.is_current IS NOT TRUE OR NEW.invalidated_at IS NOT NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.metadata_json->>'included_unit_ids' IS NULL THEN
    RAISE EXCEPTION 'Atomic compatibility record lacks selected-unit lineage'
      USING ERRCODE = '23514';
  END IF;

  BEGIN
    referenced_projection_id := (NEW.metadata_json->>'object_projection_id')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'Atomic compatibility record has an invalid projection reference'
      USING ERRCODE = '23514';
  END;

  SELECT projection_record.id,
         projection_record.content_json #> '{lineage,included_unit_ids}'
    INTO locked_projection_id, projection_unit_ids
  FROM public.object_projection_head AS head_record
  JOIN public.object_projection AS projection_record
    ON projection_record.tenant_id = head_record.tenant_id
   AND projection_record.workspace_key = head_record.workspace_key
   AND projection_record.id = head_record.current_projection_id
  JOIN public.object_ref AS target_ref
    ON target_ref.tenant_id = head_record.tenant_id
   AND target_ref.id = head_record.object_ref_id
  JOIN public.atomic_unit_projection_writer_control AS control_record
    ON control_record.tenant_id = head_record.tenant_id
   AND control_record.object_family = target_ref.object_type
  WHERE head_record.tenant_id = NEW.tenant_id
    AND head_record.exposure_state = 'current'
    AND projection_record.id = referenced_projection_id
    AND projection_record.projection_type = 'knowledge_compatibility'
    AND projection_record.content_json->>'record_type' = NEW.record_type
    AND target_ref.object_type = NEW.primary_entity_type
    AND target_ref.object_id::text = NEW.primary_entity_id
    AND control_record.stage IN ('compatibility_primary', 'writer_freeze')
    AND control_record.decision_id = projection_record.writer_decision_id
    AND control_record.decision_revision = projection_record.writer_decision_revision
    AND NEW.metadata_json->>'writer_decision_id' = control_record.decision_id::text
    AND NEW.metadata_json->>'writer_decision_revision' = control_record.decision_revision
  FOR SHARE OF head_record;

  IF locked_projection_id IS NULL THEN
    RAISE EXCEPTION 'Atomic compatibility writer lost its current head or decision fence'
      USING ERRCODE = '40001';
  END IF;

  SELECT COALESCE(jsonb_agg(to_jsonb(lineage_record.unit_id::text)
           ORDER BY lineage_record.unit_id::text), '[]'::jsonb)
    INTO selected_unit_ids
  FROM public.object_projection_unit AS lineage_record
  WHERE lineage_record.tenant_id = NEW.tenant_id
    AND lineage_record.projection_id = referenced_projection_id;

  IF selected_unit_ids IS DISTINCT FROM NEW.metadata_json->'included_unit_ids'
    OR selected_unit_ids IS DISTINCT FROM projection_unit_ids THEN
    RAISE EXCEPTION 'Atomic compatibility record does not match selected projection units'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.atomic_unit_compatibility_record_fence_v2() FROM PUBLIC;
COMMENT ON FUNCTION public.atomic_unit_compatibility_record_fence_v2() IS
  'SARA AU6 writer-freeze enforcement identity v2; presence marks the installed fence.';
DROP TRIGGER IF EXISTS atomic_unit_compatibility_record_fence_v1
  ON public.ai_knowledge_record;
DROP TRIGGER IF EXISTS atomic_unit_compatibility_record_fence_v2
  ON public.ai_knowledge_record;
CREATE TRIGGER atomic_unit_compatibility_record_fence_v2
BEFORE INSERT OR UPDATE ON public.ai_knowledge_record
FOR EACH ROW EXECUTE FUNCTION public.atomic_unit_compatibility_record_fence_v2();
COMMENT ON TRIGGER atomic_unit_compatibility_record_fence_v2 ON public.ai_knowledge_record IS
  'SARA AU6 writer-freeze enforcement identity v2.';
`

export const rollbackSql = `
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

UPDATE public.atomic_unit_projection_writer_control
SET stage = 'legacy_primary',
    control_version = control_version + 1,
    reason = 'AU6_WRITER_FREEZE_RACE_ROLLBACK'
WHERE stage <> 'legacy_primary';
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql.raw(migrationSql).execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(rollbackSql).execute(db)
}

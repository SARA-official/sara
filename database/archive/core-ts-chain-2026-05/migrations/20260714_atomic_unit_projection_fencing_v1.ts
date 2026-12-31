import { sql, type Kysely } from 'kysely'

export const migrationSql = `
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION public.object_projection_reject_mutation_v1()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'DELETE'
    AND NOT EXISTS (SELECT 1 FROM public.tenant WHERE id = OLD.tenant_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Object projection history is immutable' USING ERRCODE = '42501';
END
$$;
REVOKE ALL ON FUNCTION public.object_projection_reject_mutation_v1() FROM PUBLIC;

DROP TRIGGER IF EXISTS object_projection_immutable_v1 ON public.object_projection;
CREATE TRIGGER object_projection_immutable_v1 BEFORE UPDATE OR DELETE ON public.object_projection
FOR EACH ROW EXECUTE FUNCTION public.object_projection_reject_mutation_v1();
DROP TRIGGER IF EXISTS object_projection_unit_immutable_v1 ON public.object_projection_unit;
CREATE TRIGGER object_projection_unit_immutable_v1 BEFORE UPDATE OR DELETE ON public.object_projection_unit
FOR EACH ROW EXECUTE FUNCTION public.object_projection_reject_mutation_v1();
DROP TRIGGER IF EXISTS object_projection_transition_immutable_v1 ON public.object_projection_transition;
CREATE TRIGGER object_projection_transition_immutable_v1 BEFORE UPDATE OR DELETE ON public.object_projection_transition
FOR EACH ROW EXECUTE FUNCTION public.object_projection_reject_mutation_v1();

CREATE OR REPLACE FUNCTION public.object_projection_fence_head_v1()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE expected_version BIGINT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    expected_version := 0;
    IF NEW.head_version <> 1 THEN
      RAISE EXCEPTION 'Projection head insert must start at version one' USING ERRCODE = '40001';
    END IF;
  ELSE
    expected_version := OLD.head_version;
    IF (to_jsonb(NEW) - ARRAY[
      'current_projection_id', 'exposure_state', 'head_version', 'winning_operation_id',
      'writer_decision_id', 'writer_decision_revision', 'selection_revision', 'updated_at'
    ]) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY[
      'current_projection_id', 'exposure_state', 'head_version', 'winning_operation_id',
      'writer_decision_id', 'writer_decision_revision', 'selection_revision', 'updated_at'
    ]) THEN
      RAISE EXCEPTION 'Projection head key is immutable' USING ERRCODE = '42501';
    END IF;
    IF NEW.head_version <> OLD.head_version + 1 THEN
      RAISE EXCEPTION 'Projection head version fence mismatch' USING ERRCODE = '40001';
    END IF;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.object_projection_transition AS transition_record
    WHERE transition_record.tenant_id = NEW.tenant_id
      AND transition_record.workspace_key = NEW.workspace_key
      AND transition_record.head_key_hash = NEW.head_key_hash
      AND transition_record.source_operation_id = NEW.winning_operation_id
      AND transition_record.expected_head_version = expected_version
      AND transition_record.resulting_head_version = NEW.head_version
      AND transition_record.prior_projection_id IS NOT DISTINCT FROM
        CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.current_projection_id END
      AND transition_record.prior_exposure_state IS NOT DISTINCT FROM
        CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.exposure_state END
      AND transition_record.new_projection_id IS NOT DISTINCT FROM NEW.current_projection_id
      AND transition_record.new_exposure_state = NEW.exposure_state
      AND transition_record.writer_decision_id = NEW.writer_decision_id
      AND transition_record.writer_decision_revision = NEW.writer_decision_revision
      AND transition_record.selection_revision = NEW.selection_revision
  ) THEN
    RAISE EXCEPTION 'Projection head mutation lacks its immutable transition fence'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.object_projection_fence_head_v1() FROM PUBLIC;
DROP TRIGGER IF EXISTS object_projection_head_fence_v1 ON public.object_projection_head;
CREATE TRIGGER object_projection_head_fence_v1 BEFORE INSERT OR UPDATE ON public.object_projection_head
FOR EACH ROW EXECUTE FUNCTION public.object_projection_fence_head_v1();

CREATE OR REPLACE FUNCTION public.atomic_unit_projection_writer_control_transition_v1()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF NOT EXISTS (SELECT 1 FROM public.tenant WHERE id = OLD.tenant_id) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'Projection writer control cannot be deleted; restore legacy ownership instead'
      USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.stage <> 'legacy_primary' OR NEW.control_version <> 1 THEN
      RAISE EXCEPTION 'Projection writer control must begin legacy-primary at version one'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF ROW(NEW.tenant_id, NEW.object_family, NEW.capability_id, NEW.capability_version,
      NEW.created_at, NEW.schema_version) IS DISTINCT FROM
     ROW(OLD.tenant_id, OLD.object_family, OLD.capability_id, OLD.capability_version,
      OLD.created_at, OLD.schema_version) THEN
    RAISE EXCEPTION 'Projection writer control identity is immutable' USING ERRCODE = '42501';
  END IF;
  IF NEW.control_version <> OLD.control_version + 1 THEN
    RAISE EXCEPTION 'Projection writer control version fence mismatch' USING ERRCODE = '40001';
  END IF;
  IF NEW.stage <> OLD.stage AND NOT (
    NEW.stage = 'legacy_primary'
    OR (OLD.stage = 'legacy_primary' AND NEW.stage = 'shadow')
    OR (OLD.stage = 'shadow' AND NEW.stage = 'compatibility_primary')
    OR (OLD.stage = 'compatibility_primary' AND NEW.stage = 'writer_freeze')
  ) THEN
    RAISE EXCEPTION 'Invalid projection writer control transition: % -> %', OLD.stage, NEW.stage
      USING ERRCODE = '23514';
  END IF;
  NEW.updated_at := transaction_timestamp();
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.atomic_unit_projection_writer_control_transition_v1() FROM PUBLIC;
DROP TRIGGER IF EXISTS atomic_unit_projection_writer_control_fence_v1
  ON public.atomic_unit_projection_writer_control;
CREATE TRIGGER atomic_unit_projection_writer_control_fence_v1
BEFORE INSERT OR UPDATE OR DELETE ON public.atomic_unit_projection_writer_control
FOR EACH ROW EXECUTE FUNCTION public.atomic_unit_projection_writer_control_transition_v1();

CREATE OR REPLACE FUNCTION public.atomic_unit_compatibility_record_fence_v1()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $$
DECLARE
  referenced_projection_id UUID;
  locked_projection_id UUID;
  projection_unit_ids JSONB;
  selected_unit_ids JSONB;
BEGIN
  IF NEW.is_current IS NOT TRUE OR NEW.invalidated_at IS NOT NULL
    OR NEW.metadata_json->>'projection_origin' IS DISTINCT FROM 'atomic_units' THEN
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
  FOR SHARE OF head_record, control_record;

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
REVOKE ALL ON FUNCTION public.atomic_unit_compatibility_record_fence_v1() FROM PUBLIC;
DROP TRIGGER IF EXISTS atomic_unit_compatibility_record_fence_v1
  ON public.ai_knowledge_record;
CREATE TRIGGER atomic_unit_compatibility_record_fence_v1
BEFORE INSERT OR UPDATE ON public.ai_knowledge_record
FOR EACH ROW EXECUTE FUNCTION public.atomic_unit_compatibility_record_fence_v1();
`

export const rollbackSql = `
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

UPDATE public.atomic_unit_projection_writer_control
SET stage = 'legacy_primary',
    control_version = control_version + 1,
    reason = 'AU6_ADDITIVE_ROLLBACK'
WHERE stage <> 'legacy_primary';
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql.raw(migrationSql).execute(db)
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(rollbackSql).execute(db)
}

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION public.object_projection_invalidate_unit_v1(
  target_tenant_id UUID,
  target_workspace_key UUID,
  target_unit_id UUID,
  target_subject_object_ref_id UUID,
  target_scope_object_ref_id UUID,
  target_operation_id UUID
) RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  projection_head RECORD;
  invalidated_count INTEGER := 0;
BEGIN
  IF target_workspace_key <> '00000000-0000-0000-0000-000000000000'::uuid THEN
    RAISE EXCEPTION 'Projection invalidation workspace is not supported'
      USING ERRCODE = '22023';
  END IF;

  FOR projection_head IN
    SELECT head_record.*
    FROM public.object_projection_head AS head_record
    WHERE head_record.tenant_id = target_tenant_id
      AND head_record.workspace_key = target_workspace_key
      AND head_record.exposure_state = 'current'
      AND (
        head_record.object_ref_id IN (
          target_subject_object_ref_id, target_scope_object_ref_id
        )
        OR EXISTS (
          SELECT 1
          FROM public.object_projection_unit AS lineage_record
          WHERE lineage_record.tenant_id = head_record.tenant_id
            AND lineage_record.workspace_key = head_record.workspace_key
            AND lineage_record.projection_id = head_record.current_projection_id
            AND lineage_record.unit_id = target_unit_id
        )
      )
    ORDER BY head_record.head_key_hash
    FOR UPDATE OF head_record
  LOOP
    IF EXISTS (
      SELECT 1
      FROM public.object_projection_transition AS transition_record
      WHERE transition_record.tenant_id = projection_head.tenant_id
        AND transition_record.workspace_key = projection_head.workspace_key
        AND transition_record.head_key_hash = projection_head.head_key_hash
        AND transition_record.source_operation_id = target_operation_id
        AND transition_record.reason_code = 'atomic_unit_head_invalidated'
    ) THEN
      CONTINUE;
    END IF;

    INSERT INTO public.object_projection_transition (
      tenant_id, workspace_key, object_ref_id, projection_type, language,
      head_key_hash, prior_projection_id, new_projection_id,
      prior_exposure_state, new_exposure_state, expected_head_version,
      resulting_head_version, reason_code, source_operation_id,
      writer_decision_id, writer_decision_revision, selection_revision
    ) VALUES (
      projection_head.tenant_id, projection_head.workspace_key,
      projection_head.object_ref_id, projection_head.projection_type,
      projection_head.language, projection_head.head_key_hash,
      projection_head.current_projection_id, NULL,
      projection_head.exposure_state, 'stale', projection_head.head_version,
      projection_head.head_version + 1, 'atomic_unit_head_invalidated',
      target_operation_id, projection_head.writer_decision_id,
      projection_head.writer_decision_revision, projection_head.selection_revision
    );

    UPDATE public.object_projection_head AS current_head
    SET current_projection_id = NULL,
        exposure_state = 'stale',
        head_version = projection_head.head_version + 1,
        winning_operation_id = target_operation_id,
        updated_at = transaction_timestamp()
    WHERE current_head.id = projection_head.id
      AND current_head.head_version = projection_head.head_version;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Projection invalidation lost its head fence'
        USING ERRCODE = '40001';
    END IF;
    invalidated_count := invalidated_count + 1;
  END LOOP;

  RETURN invalidated_count;
END;
$$;
REVOKE ALL ON FUNCTION public.object_projection_invalidate_unit_v1(
  UUID, UUID, UUID, UUID, UUID, UUID
) FROM PUBLIC, anon, authenticated, sara_app;

CREATE OR REPLACE FUNCTION public.object_projection_invalidate_from_atomic_head_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.current_unit_id IS DISTINCT FROM NEW.current_unit_id
    OR OLD.contradiction_group_id IS DISTINCT FROM NEW.contradiction_group_id
    OR OLD.exposure_state IS DISTINCT FROM NEW.exposure_state THEN
    PERFORM public.object_projection_invalidate_unit_v1(
      NEW.tenant_id,
      NEW.workspace_key,
      COALESCE(OLD.current_unit_id, NEW.current_unit_id),
      NEW.subject_object_ref_id,
      NEW.primary_scope_object_ref_id,
      NEW.winning_operation_id
    );
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.object_projection_invalidate_from_atomic_head_v1()
  FROM PUBLIC, anon, authenticated, sara_app;

DROP TRIGGER IF EXISTS atomic_unit_projection_lifecycle_v1 ON public.atomic_unit_head;
CREATE TRIGGER atomic_unit_projection_lifecycle_v1
AFTER UPDATE ON public.atomic_unit_head
FOR EACH ROW
WHEN (
  OLD.current_unit_id IS DISTINCT FROM NEW.current_unit_id
  OR OLD.contradiction_group_id IS DISTINCT FROM NEW.contradiction_group_id
  OR OLD.exposure_state IS DISTINCT FROM NEW.exposure_state
)
EXECUTE FUNCTION public.object_projection_invalidate_from_atomic_head_v1();
`

export const rollbackSql = `
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

-- Lifecycle invalidation remains active during feature rollback so deletion,
-- no-AI-usage, visibility, and source-version changes still fence projections.
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql.raw(migrationSql).execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(rollbackSql).execute(db)
}

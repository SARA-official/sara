-- A replacement projection can be safe while its predecessor is no longer readable: deletion,
-- retention, or no-AI policy correctly makes the old projection fail closed. The restricted
-- runtime role must still be able to replace that head without gaining read access to the old
-- payload. Keep the privileged surface to one tenant-bound transition + head CAS operation.

CREATE OR REPLACE FUNCTION public.object_projection_commit_head_v1(
  target_tenant_id uuid,
  target_workspace_key uuid,
  target_object_ref_id uuid,
  target_projection_type text,
  target_language text,
  target_head_key_hash bytea,
  target_new_projection_id uuid,
  target_source_operation_id uuid,
  target_writer_decision_id uuid,
  target_writer_decision_revision text,
  target_selection_revision text,
  target_expected_head_version bigint
) RETURNS TABLE(commit_status text, resulting_head_version bigint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  projection_record record;
  head_record record;
  head_found boolean;
  old_projection_is_visible boolean;
  prior_head_version bigint;
BEGIN
  IF target_tenant_id IS DISTINCT FROM public.app_current_tenant_id() THEN
    RAISE EXCEPTION 'Active tenant context does not authorize projection head commit'
      USING ERRCODE = '42501';
  END IF;
  IF target_workspace_key IS NULL
    OR target_object_ref_id IS NULL
    OR target_projection_type IS NULL OR char_length(target_projection_type) NOT BETWEEN 1 AND 160
    OR target_language IS NULL OR char_length(target_language) NOT BETWEEN 1 AND 32
    OR target_head_key_hash IS NULL OR octet_length(target_head_key_hash) <> 32
    OR target_new_projection_id IS NULL
    OR target_source_operation_id IS NULL
    OR target_writer_decision_id IS NULL
    OR target_writer_decision_revision IS NULL
      OR char_length(target_writer_decision_revision) NOT BETWEEN 1 AND 200
    OR target_selection_revision IS NULL
      OR char_length(target_selection_revision) NOT BETWEEN 1 AND 200
    OR target_expected_head_version < 0
  THEN
    RAISE EXCEPTION 'Invalid projection head commit input' USING ERRCODE = '22023';
  END IF;
  IF NOT public.atomic_unit_object_ref_visible_v1(target_tenant_id, target_object_ref_id) THEN
    RAISE EXCEPTION 'Projection subject is not visible in the active tenant context'
      USING ERRCODE = '42501';
  END IF;

  SELECT projection.id, projection.object_ref_id, projection.projection_type,
         projection.language, projection.writer_decision_id,
         projection.writer_decision_revision, projection.selection_revision
    INTO projection_record
  FROM public.object_projection AS projection
  WHERE projection.tenant_id = target_tenant_id
    AND projection.workspace_key = target_workspace_key
    AND projection.id = target_new_projection_id;
  IF NOT FOUND
    OR projection_record.object_ref_id IS DISTINCT FROM target_object_ref_id
    OR projection_record.projection_type IS DISTINCT FROM target_projection_type
    OR projection_record.language IS DISTINCT FROM target_language
    OR projection_record.writer_decision_id IS DISTINCT FROM target_writer_decision_id
    OR projection_record.writer_decision_revision IS DISTINCT FROM target_writer_decision_revision
    OR projection_record.selection_revision IS DISTINCT FROM target_selection_revision
  THEN
    RAISE EXCEPTION 'Projection head commit does not match its immutable projection'
      USING ERRCODE = '23514';
  END IF;
  IF NOT public.object_projection_visible_flat_v1(
    target_tenant_id, target_workspace_key, target_new_projection_id
  ) THEN
    RAISE EXCEPTION 'Replacement projection is not safe to expose'
      USING ERRCODE = '42501';
  END IF;

  -- Serialize direct callers as well as the application store, which takes the same advisory lock.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'atomic-unit-projection:' || encode(target_head_key_hash, 'hex'), 0
  ));
  SELECT head.id, head.object_ref_id, head.projection_type, head.language,
         head.current_projection_id, head.exposure_state, head.head_version,
         head.selection_revision, head.writer_decision_id, head.writer_decision_revision
    INTO head_record
  FROM public.object_projection_head AS head
  WHERE head.tenant_id = target_tenant_id
    AND head.workspace_key = target_workspace_key
    AND head.head_key_hash = target_head_key_hash
  FOR UPDATE;
  head_found := FOUND;

  IF head_found AND (
    head_record.object_ref_id IS DISTINCT FROM target_object_ref_id
    OR head_record.projection_type IS DISTINCT FROM target_projection_type
    OR head_record.language IS DISTINCT FROM target_language
  ) THEN
    RAISE EXCEPTION 'Projection head hash resolves to a different immutable identity'
      USING ERRCODE = '23514';
  END IF;

  IF head_found
    AND head_record.current_projection_id IS NOT DISTINCT FROM target_new_projection_id
    AND head_record.exposure_state = 'current'
    AND head_record.selection_revision IS NOT DISTINCT FROM target_selection_revision
    AND head_record.writer_decision_id IS NOT DISTINCT FROM target_writer_decision_id
    AND head_record.writer_decision_revision IS NOT DISTINCT FROM target_writer_decision_revision
  THEN
    RETURN QUERY SELECT 'exact_retry'::text, head_record.head_version::bigint;
    RETURN;
  END IF;

  IF head_found THEN
    old_projection_is_visible := head_record.current_projection_id IS NULL OR
      public.object_projection_visible_flat_v1(
        target_tenant_id, target_workspace_key, head_record.current_projection_id
      );
    IF target_expected_head_version IS NULL THEN
      -- NULL is the restricted caller's honest representation of either no head or an RLS-hidden
      -- head. Only the latter is allowed here; a visible head must carry its observed fence.
      IF old_projection_is_visible THEN
        RETURN QUERY SELECT 'head_conflict'::text, head_record.head_version::bigint;
        RETURN;
      END IF;
    ELSIF target_expected_head_version <> head_record.head_version THEN
      RETURN QUERY SELECT 'head_conflict'::text, head_record.head_version::bigint;
      RETURN;
    END IF;
    prior_head_version := head_record.head_version;
  ELSE
    IF target_expected_head_version IS NOT NULL AND target_expected_head_version <> 0 THEN
      RETURN QUERY SELECT 'head_conflict'::text, 0::bigint;
      RETURN;
    END IF;
    prior_head_version := 0;
  END IF;

  INSERT INTO public.object_projection_transition (
    tenant_id, workspace_key, object_ref_id, projection_type, language,
    head_key_hash, prior_projection_id, new_projection_id,
    prior_exposure_state, new_exposure_state, expected_head_version,
    resulting_head_version, reason_code, source_operation_id,
    writer_decision_id, writer_decision_revision, selection_revision
  ) VALUES (
    target_tenant_id, target_workspace_key, target_object_ref_id,
    target_projection_type, target_language, target_head_key_hash,
    CASE WHEN head_found THEN head_record.current_projection_id ELSE NULL END,
    target_new_projection_id,
    CASE WHEN head_found THEN head_record.exposure_state ELSE NULL END,
    'current', prior_head_version, prior_head_version + 1, 'projection_refresh',
    target_source_operation_id, target_writer_decision_id,
    target_writer_decision_revision, target_selection_revision
  );

  IF head_found THEN
    UPDATE public.object_projection_head AS head
    SET current_projection_id = target_new_projection_id,
        exposure_state = 'current',
        head_version = prior_head_version + 1,
        winning_operation_id = target_source_operation_id,
        writer_decision_id = target_writer_decision_id,
        writer_decision_revision = target_writer_decision_revision,
        selection_revision = target_selection_revision,
        updated_at = transaction_timestamp()
    WHERE head.id = head_record.id
      AND head.head_version = prior_head_version;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Projection head changed after its commit fence was acquired'
        USING ERRCODE = '40001';
    END IF;
  ELSE
    INSERT INTO public.object_projection_head (
      tenant_id, workspace_key, object_ref_id, projection_type, language,
      head_key_hash, current_projection_id, exposure_state, head_version,
      winning_operation_id, writer_decision_id, writer_decision_revision,
      selection_revision
    ) VALUES (
      target_tenant_id, target_workspace_key, target_object_ref_id,
      target_projection_type, target_language, target_head_key_hash,
      target_new_projection_id, 'current', 1, target_source_operation_id,
      target_writer_decision_id, target_writer_decision_revision,
      target_selection_revision
    );
  END IF;

  RETURN QUERY SELECT 'committed'::text, (prior_head_version + 1)::bigint;
END;
$$;

ALTER FUNCTION public.object_projection_commit_head_v1(
  uuid, uuid, uuid, text, text, bytea, uuid, uuid, uuid, text, text, bigint
) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.object_projection_commit_head_v1(
  uuid, uuid, uuid, text, text, bytea, uuid, uuid, uuid, text, text, bigint
) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.object_projection_commit_head_v1(
  uuid, uuid, uuid, text, text, bytea, uuid, uuid, uuid, text, text, bigint
) TO sara_app;


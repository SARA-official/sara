CREATE OR REPLACE FUNCTION public.runtime_configuration_epoch_user_relevant_v1(p_table text, p_row jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE row_tenant uuid := (p_row->>'tenant_id')::uuid;
BEGIN
  IF p_row IS NULL OR p_row = 'null'::jsonb THEN RETURN false; END IF;
  CASE p_table
    WHEN 'object_ref' THEN
      -- Inspect OLD as well: a deleted profile subject is no longer queryable.
      RETURN p_row->>'object_type' IN ('user', 'tenant');
    WHEN 'atomic_unit_head', 'atomic_unit', 'atomic_unit_candidate' THEN
      IF public.runtime_configuration_epoch_user_subject_v1(row_tenant,
        (p_row->>'subject_object_ref_id')::uuid) THEN RETURN true; END IF;
      RETURN p_table = 'atomic_unit' AND public.runtime_configuration_epoch_user_unit_v1(
        row_tenant, (p_row->>'id')::uuid);
    WHEN 'atomic_unit_transition' THEN
      RETURN public.runtime_configuration_epoch_user_unit_v1(row_tenant, (p_row->>'unit_id')::uuid)
        OR public.runtime_configuration_epoch_user_unit_v1(row_tenant, (p_row->>'superseding_unit_id')::uuid)
        OR EXISTS (SELECT 1 FROM public.atomic_unit_head head
          JOIN public.object_ref subject ON subject.tenant_id = head.tenant_id
            AND subject.id = head.subject_object_ref_id
          WHERE head.tenant_id = row_tenant AND subject.object_type IN ('user', 'tenant')
            AND head.exposure_state = 'contested'
            AND head.contradiction_group_id = (p_row->>'contradiction_group_id')::uuid);
    WHEN 'atomic_unit_assessment', 'atomic_unit_derivation_source', 'atomic_unit_evidence' THEN
      RETURN public.runtime_configuration_epoch_user_unit_v1(row_tenant, (p_row->>'unit_id')::uuid);
    WHEN 'prepared_object_requirement', 'prepared_retrieval_index_state', 'prepared_job' THEN
      RETURN public.runtime_configuration_epoch_user_subject_v1(row_tenant,
        (p_row->>'object_ref_id')::uuid);
    WHEN 'prepared_object_relation_candidate' THEN
      RETURN public.runtime_configuration_epoch_user_subject_v1(row_tenant,
          (p_row->>'source_object_ref_id')::uuid)
        OR public.runtime_configuration_epoch_user_subject_v1(row_tenant,
          (p_row->>'target_object_ref_id')::uuid);
    WHEN 'object_wiki_admission_epoch' THEN RETURN false;
    ELSE RETURN true; -- Explicit membership/profile/privacy sources, never inferred table names.
  END CASE;
END;
$function$


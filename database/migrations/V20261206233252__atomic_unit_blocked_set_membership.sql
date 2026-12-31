-- Compute blocked units with one tenant-scoped query per relation.
-- Retain the function owner, execute privileges and callers' RLS policies.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION public.atomic_unit_blocked_unit_set_v1()
 RETURNS TABLE (tenant_id uuid, workspace_key uuid, unit_id uuid)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
 ROWS 100
AS $atomic_unit_blocked_unit_set_v1$
  WITH blocked_refs AS MATERIALIZED (
    SELECT r.id
    FROM public.object_ref r
    WHERE r.tenant_id = public.app_current_tenant_id()
      AND (r.deleted_at IS NOT NULL OR r.no_ai_usage)
  )
  SELECT u.tenant_id, u.workspace_key, u.id
  FROM public.atomic_unit u
  WHERE u.tenant_id = public.app_current_tenant_id()
    AND (
      u.subject_object_ref_id = ANY(ARRAY(SELECT id FROM blocked_refs))
      OR u.primary_scope_object_ref_id = ANY(ARRAY(SELECT id FROM blocked_refs))
      OR u.value_object_ref_id = ANY(ARRAY(SELECT id FROM blocked_refs))
    )
  UNION
  SELECT s.tenant_id, s.workspace_key, s.unit_id
  FROM public.atomic_unit_derivation_source s
  WHERE s.tenant_id = public.app_current_tenant_id()
    AND s.source_object_ref_id = ANY(ARRAY(SELECT id FROM blocked_refs))
  UNION
  SELECT e.tenant_id, e.workspace_key, e.unit_id
  FROM public.atomic_unit_evidence e
  WHERE e.tenant_id = public.app_current_tenant_id()
    AND e.evidence_object_ref_id = ANY(ARRAY(SELECT id FROM blocked_refs))
$atomic_unit_blocked_unit_set_v1$;

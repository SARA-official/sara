-- The maintainer prebuilds this index CONCURRENTLY before applying on Demo:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_object_ref_blocked_visibility_v1
--   ON public.object_ref (tenant_id, id) WHERE deleted_at IS NOT NULL OR no_ai_usage;
-- The referenced tenant/object keys are protected by ON DELETE RESTRICT foreign keys;
-- therefore a required reference cannot be missing and only blocked refs deny a unit.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

CREATE INDEX IF NOT EXISTS idx_object_ref_blocked_visibility_v1
  ON public.object_ref (tenant_id, id)
  WHERE deleted_at IS NOT NULL OR no_ai_usage;

CREATE OR REPLACE FUNCTION public.atomic_unit_visible_set_v1()
 RETURNS TABLE (tenant_id uuid, workspace_key uuid, unit_id uuid)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $atomic_unit_visible_set_v1$
  WITH blocked_refs AS MATERIALIZED (
    SELECT r.id FROM public.object_ref r
    WHERE r.tenant_id = public.app_current_tenant_id()
      AND (r.deleted_at IS NOT NULL OR r.no_ai_usage)
  ), blocked_units AS MATERIALIZED (
    SELECT u.workspace_key, u.id AS unit_id FROM public.atomic_unit u JOIN blocked_refs b ON b.id = u.subject_object_ref_id WHERE u.tenant_id = public.app_current_tenant_id()
    UNION SELECT u.workspace_key, u.id FROM public.atomic_unit u JOIN blocked_refs b ON b.id = u.primary_scope_object_ref_id WHERE u.tenant_id = public.app_current_tenant_id()
    UNION SELECT u.workspace_key, u.id FROM public.atomic_unit u JOIN blocked_refs b ON b.id = u.value_object_ref_id WHERE u.tenant_id = public.app_current_tenant_id()
    UNION SELECT s.workspace_key, s.unit_id FROM public.atomic_unit_derivation_source s JOIN blocked_refs b ON b.id = s.source_object_ref_id WHERE s.tenant_id = public.app_current_tenant_id()
    UNION SELECT e.workspace_key, e.unit_id FROM public.atomic_unit_evidence e JOIN blocked_refs b ON b.id = e.evidence_object_ref_id WHERE e.tenant_id = public.app_current_tenant_id()
  )
  SELECT p.tenant_id, p.workspace_key, p.id FROM public.atomic_unit p
  WHERE p.tenant_id = public.app_current_tenant_id()
    AND NOT EXISTS (SELECT 1 FROM blocked_units b WHERE b.workspace_key = p.workspace_key AND b.unit_id = p.id)
$atomic_unit_visible_set_v1$;

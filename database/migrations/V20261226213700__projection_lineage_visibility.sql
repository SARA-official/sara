-- The existing set predicate checks every tenant projection even
-- for a single page. A hint chooses the plan only. The point subplan checks
-- the complete key against object_projection under its own invoker RLS
-- (object_projection_visible_flat_v1), once per statement, not once per unit.
-- Other projections, unhinted readers and older workers keep the set path.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

ALTER POLICY sara_app_object_projection_unit_select ON public.object_projection_unit USING (
  (SELECT public.app_current_tenant_id() AS proof_tenant) = tenant_id
  AND CASE
    WHEN projection_id::text = (SELECT current_setting('app.knowledge_projection_id', true))
    THEN (tenant_id, workspace_key, projection_id) IN (
      SELECT p.tenant_id, p.workspace_key, p.id
      FROM public.object_projection p
      WHERE p.tenant_id = (SELECT public.app_current_tenant_id() AS proof_tenant)
        AND p.id = (SELECT nullif(current_setting('app.knowledge_projection_id', true), '')::uuid)
    )
    ELSE (tenant_id, workspace_key, projection_id) IN (
      SELECT p.tenant_id, p.workspace_key, p.projection_id
      FROM public.object_projection_visible_set_v1() p
    )
  END
  AND NOT EXISTS (
    SELECT 1 FROM public.atomic_unit_blocked_ref_use_v1 blocked
    WHERE blocked.tenant_id = object_projection_unit.tenant_id
      AND blocked.workspace_key = object_projection_unit.workspace_key
      AND blocked.unit_id = object_projection_unit.unit_id
    OFFSET 0
  )
);

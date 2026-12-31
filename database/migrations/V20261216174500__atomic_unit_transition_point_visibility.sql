-- /. Unit and head already use blocked references
-- after V20261216140000. Point transitions share the non-bulk lookup.
ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_transition USING (
  tenant_id = public.app_current_tenant_id()
  AND CASE WHEN (SELECT current_setting('app.atomic_unit_visibility_mode', true)) = 'bulk'
    THEN (tenant_id, workspace_key, unit_id) NOT IN (
      SELECT b.tenant_id, b.workspace_key, b.unit_id
      FROM public.atomic_unit_blocked_unit_set_v1() b
    )
    ELSE NOT EXISTS (
      SELECT 1 FROM public.atomic_unit_blocked_ref_use_v1 b
      WHERE b.tenant_id = atomic_unit_transition.tenant_id
        AND b.workspace_key = atomic_unit_transition.workspace_key
        AND b.unit_id = atomic_unit_transition.unit_id
      OFFSET 0
    )
  END
);

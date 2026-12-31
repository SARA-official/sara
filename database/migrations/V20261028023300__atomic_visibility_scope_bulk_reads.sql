-- The full current-knowledge scan needs a once-per-statement unit set. A narrow unit check
-- measured 9.6ms versus 150-232ms for the tenant-wide set on Demo, so leave existing narrow
-- readers on the SAME scalar visibility predicate. Only the server's complete free-query
-- transaction selects the bulk strategy with set_config(..., true); commit/rollback clears it.
-- Both branches enforce identical tenant/workspace/reference visibility. This setting grants
-- no permission and changes no source/head/owner/AI/lifecycle rule. Unknown/unset values use
-- the existing scalar predicate. All write policies remain untouched.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit
  USING (CASE WHEN current_setting('app.atomic_unit_visibility_mode', true) = 'bulk' THEN
    (tenant_id, workspace_key, id) IN (
      SELECT visible.tenant_id, visible.workspace_key, visible.unit_id
      FROM public.atomic_unit_visible_set_v1() AS visible
    )
    ELSE public.atomic_unit_visible_v1(tenant_id, workspace_key, id) END);

ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_assessment
  USING (CASE WHEN current_setting('app.atomic_unit_visibility_mode', true) = 'bulk' THEN
    (tenant_id, workspace_key, unit_id) IN (
      SELECT visible.tenant_id, visible.workspace_key, visible.unit_id
      FROM public.atomic_unit_visible_set_v1() AS visible
    )
    ELSE public.atomic_unit_visible_v1(tenant_id, workspace_key, unit_id) END);

ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_transition
  USING (CASE WHEN current_setting('app.atomic_unit_visibility_mode', true) = 'bulk' THEN
    (tenant_id, workspace_key, unit_id) IN (
      SELECT visible.tenant_id, visible.workspace_key, visible.unit_id
      FROM public.atomic_unit_visible_set_v1() AS visible
    )
    ELSE public.atomic_unit_visible_v1(tenant_id, workspace_key, unit_id) END);

ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_derivation_source
  USING ((CASE WHEN current_setting('app.atomic_unit_visibility_mode', true) = 'bulk' THEN
    (tenant_id, workspace_key, unit_id) IN (
      SELECT visible.tenant_id, visible.workspace_key, visible.unit_id
      FROM public.atomic_unit_visible_set_v1() AS visible
    )
    ELSE public.atomic_unit_visible_v1(tenant_id, workspace_key, unit_id) END)
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, source_object_ref_id));

ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_evidence
  USING ((CASE WHEN current_setting('app.atomic_unit_visibility_mode', true) = 'bulk' THEN
    (tenant_id, workspace_key, unit_id) IN (
      SELECT visible.tenant_id, visible.workspace_key, visible.unit_id
      FROM public.atomic_unit_visible_set_v1() AS visible
    )
    ELSE public.atomic_unit_visible_v1(tenant_id, workspace_key, unit_id) END)
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, evidence_object_ref_id));

ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_head
  USING (
    public.app_current_tenant_id() = tenant_id
    AND workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, subject_object_ref_id)
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, primary_scope_object_ref_id)
    AND (current_unit_id IS NULL OR (CASE WHEN current_setting('app.atomic_unit_visibility_mode', true) = 'bulk' THEN
    (tenant_id, workspace_key, current_unit_id) IN (
      SELECT visible.tenant_id, visible.workspace_key, visible.unit_id
      FROM public.atomic_unit_visible_set_v1() AS visible
    )
    ELSE public.atomic_unit_visible_v1(tenant_id, workspace_key, current_unit_id) END))
  );

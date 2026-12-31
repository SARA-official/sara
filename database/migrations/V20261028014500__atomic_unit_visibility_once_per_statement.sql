-- Free current-knowledge reads currently evaluate the same unit/source visibility for every
-- head, unit, assessment, transition and lineage row (Demo: heads 4.7s, refs/grants 4.5s).
-- Reuse the projection-set pattern from V20261013191436: compute the SAME visible unit set
-- once per SELECT statement instead of calling atomic_unit_visible_v1 once per row.
--
-- The existing scalar function and ALL write policies stay in place. This helper admits a unit
-- exactly when that scalar function does: current tenant, existing subject/scope/value refs and
-- every derivation/evidence ref present, not deleted, no_ai_usage=false. Required refs are deduped
-- only within one unit; missing refs deny. NULL is omitted only for the optional value ref.
-- No head/lifecycle, private-chat, mailbox, semantic-source, hash/version or ranking gate changes.
-- Like the existing projection helper, narrow SELECTs also pay for this tenant-wide set; measure
-- them alongside the full current-knowledge read. No stored cache survives the statement.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

CREATE FUNCTION public.atomic_unit_visible_set_v1()
 RETURNS TABLE (tenant_id uuid, workspace_key uuid, unit_id uuid)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $atomic_unit_visible_set_v1$
  WITH population AS MATERIALIZED (
    SELECT u.tenant_id, u.workspace_key, u.id,
      u.subject_object_ref_id, u.primary_scope_object_ref_id, u.value_object_ref_id
    FROM public.atomic_unit AS u
    WHERE u.tenant_id = public.app_current_tenant_id()
  ), required_refs AS MATERIALIZED (
    SELECT p.workspace_key, p.id AS unit_id, p.subject_object_ref_id AS object_ref_id
    FROM population AS p
    UNION
    SELECT p.workspace_key, p.id, p.primary_scope_object_ref_id FROM population AS p
    UNION
    SELECT p.workspace_key, p.id, p.value_object_ref_id FROM population AS p
      WHERE p.value_object_ref_id IS NOT NULL
    UNION
    SELECT s.workspace_key, s.unit_id, s.source_object_ref_id
    FROM public.atomic_unit_derivation_source AS s
    WHERE s.tenant_id = public.app_current_tenant_id()
    UNION
    SELECT e.workspace_key, e.unit_id, e.evidence_object_ref_id
    FROM public.atomic_unit_evidence AS e
    WHERE e.tenant_id = public.app_current_tenant_id()
  ), blocked_units AS MATERIALIZED (
    SELECT DISTINCT required.workspace_key, required.unit_id
    FROM required_refs AS required
    LEFT JOIN public.object_ref AS live_ref
      ON live_ref.tenant_id = public.app_current_tenant_id()
      AND live_ref.id = required.object_ref_id
      AND live_ref.deleted_at IS NULL AND live_ref.no_ai_usage = FALSE
    WHERE live_ref.id IS NULL
  )
  SELECT p.tenant_id, p.workspace_key, p.id
  FROM population AS p
  WHERE NOT EXISTS (
    SELECT 1 FROM blocked_units AS blocked
    WHERE blocked.workspace_key = p.workspace_key AND blocked.unit_id = p.id
  )
$atomic_unit_visible_set_v1$;

ALTER FUNCTION public.atomic_unit_visible_set_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.atomic_unit_visible_set_v1() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.atomic_unit_visible_set_v1() TO sara_app, service_role;
COMMENT ON FUNCTION public.atomic_unit_visible_set_v1() IS
  'Same unit visibility as atomic_unit_visible_v1, for the current tenant and every workspace; one complete set per SELECT statement.';

ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit
  USING ((tenant_id, workspace_key, id) IN (
    SELECT visible.tenant_id, visible.workspace_key, visible.unit_id
    FROM public.atomic_unit_visible_set_v1() AS visible
  ));

ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_assessment
  USING ((tenant_id, workspace_key, unit_id) IN (
    SELECT visible.tenant_id, visible.workspace_key, visible.unit_id
    FROM public.atomic_unit_visible_set_v1() AS visible
  ));

ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_transition
  USING ((tenant_id, workspace_key, unit_id) IN (
    SELECT visible.tenant_id, visible.workspace_key, visible.unit_id
    FROM public.atomic_unit_visible_set_v1() AS visible
  ));

ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_derivation_source
  USING ((tenant_id, workspace_key, unit_id) IN (
    SELECT visible.tenant_id, visible.workspace_key, visible.unit_id
    FROM public.atomic_unit_visible_set_v1() AS visible
  ) AND public.atomic_unit_object_ref_visible_v1(tenant_id, source_object_ref_id));

ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_evidence
  USING ((tenant_id, workspace_key, unit_id) IN (
    SELECT visible.tenant_id, visible.workspace_key, visible.unit_id
    FROM public.atomic_unit_visible_set_v1() AS visible
  ) AND public.atomic_unit_object_ref_visible_v1(tenant_id, evidence_object_ref_id));

ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_head
  USING (
    public.app_current_tenant_id() = tenant_id
    AND workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, subject_object_ref_id)
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, primary_scope_object_ref_id)
    AND (current_unit_id IS NULL OR (tenant_id, workspace_key, current_unit_id) IN (
      SELECT visible.tenant_id, visible.workspace_key, visible.unit_id
      FROM public.atomic_unit_visible_set_v1() AS visible
    ))
  );

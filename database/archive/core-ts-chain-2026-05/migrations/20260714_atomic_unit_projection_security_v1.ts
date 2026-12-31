import { sql, type Kysely } from 'kysely'

export const migrationSql = `
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION public.object_projection_visible_v1(
  target_tenant_id UUID, target_workspace_key UUID, target_projection_id UUID
) RETURNS BOOLEAN LANGUAGE SQL STABLE SECURITY DEFINER
SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.object_projection AS projection_record
    WHERE projection_record.tenant_id = target_tenant_id
      AND projection_record.workspace_key = target_workspace_key
      AND projection_record.id = target_projection_id
      AND public.app_current_tenant_id() = projection_record.tenant_id
      AND public.atomic_unit_object_ref_visible_v1(
        projection_record.tenant_id, projection_record.object_ref_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.object_projection_unit AS lineage_record
        WHERE lineage_record.tenant_id = projection_record.tenant_id
          AND lineage_record.workspace_key = projection_record.workspace_key
          AND lineage_record.projection_id = projection_record.id
          AND NOT public.atomic_unit_visible_v1(
            lineage_record.tenant_id, lineage_record.workspace_key, lineage_record.unit_id
          )
      )
  )
$$;
REVOKE ALL ON FUNCTION public.object_projection_visible_v1(UUID, UUID, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.object_projection_visible_v1(UUID, UUID, UUID) TO sara_app;

ALTER TABLE public.object_projection ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.object_projection FORCE ROW LEVEL SECURITY;
ALTER TABLE public.object_projection_unit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.object_projection_unit FORCE ROW LEVEL SECURITY;
ALTER TABLE public.object_projection_transition ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.object_projection_transition FORCE ROW LEVEL SECURITY;
ALTER TABLE public.object_projection_head ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.object_projection_head FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_projection_writer_control ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_projection_writer_control FORCE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.atomic_unit_projection_lock_writer_control_v1(
  target_tenant_id UUID,
  target_object_family TEXT
) RETURNS TABLE (
  object_family TEXT,
  capability_id TEXT,
  capability_version TEXT,
  stage TEXT,
  decision_id UUID,
  decision_revision TEXT,
  control_version BIGINT
) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $$
BEGIN
  IF public.app_current_tenant_id() IS DISTINCT FROM target_tenant_id THEN
    RAISE EXCEPTION 'Projection writer control tenant access denied'
      USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT control_record.object_family, control_record.capability_id,
         control_record.capability_version, control_record.stage,
         control_record.decision_id, control_record.decision_revision,
         control_record.control_version
  FROM public.atomic_unit_projection_writer_control AS control_record
  WHERE control_record.tenant_id = target_tenant_id
    AND control_record.object_family = target_object_family
  FOR SHARE OF control_record;
END
$$;
REVOKE ALL ON FUNCTION public.atomic_unit_projection_lock_writer_control_v1(UUID, TEXT)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.atomic_unit_projection_lock_writer_control_v1(UUID, TEXT)
  TO sara_app;

REVOKE ALL ON TABLE public.object_projection FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.object_projection_unit FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.object_projection_transition FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.object_projection_head FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_projection_writer_control
  FROM PUBLIC, anon, authenticated, sara_app;

GRANT SELECT, INSERT ON public.object_projection TO sara_app;
GRANT SELECT, INSERT ON public.object_projection_unit TO sara_app;
GRANT SELECT, INSERT ON public.object_projection_transition TO sara_app;
GRANT SELECT, INSERT ON public.object_projection_head TO sara_app;
GRANT UPDATE (
  current_projection_id, exposure_state, head_version, winning_operation_id,
  writer_decision_id, writer_decision_revision, selection_revision, updated_at
) ON public.object_projection_head TO sara_app;
GRANT SELECT ON public.atomic_unit_projection_writer_control TO sara_app;

DROP POLICY IF EXISTS sara_app_object_projection_select ON public.object_projection;
CREATE POLICY sara_app_object_projection_select ON public.object_projection FOR SELECT TO sara_app
USING (public.object_projection_visible_v1(tenant_id, workspace_key, id));
DROP POLICY IF EXISTS sara_app_object_projection_insert ON public.object_projection;
CREATE POLICY sara_app_object_projection_insert ON public.object_projection FOR INSERT TO sara_app
WITH CHECK (
  public.app_current_tenant_id() = tenant_id
  AND public.atomic_unit_object_ref_visible_v1(tenant_id, object_ref_id)
);

DROP POLICY IF EXISTS sara_app_object_projection_unit_select ON public.object_projection_unit;
CREATE POLICY sara_app_object_projection_unit_select ON public.object_projection_unit FOR SELECT TO sara_app
USING (
  public.object_projection_visible_v1(tenant_id, workspace_key, projection_id)
  AND public.atomic_unit_visible_v1(tenant_id, workspace_key, unit_id)
);
DROP POLICY IF EXISTS sara_app_object_projection_unit_insert ON public.object_projection_unit;
CREATE POLICY sara_app_object_projection_unit_insert ON public.object_projection_unit FOR INSERT TO sara_app
WITH CHECK (
  public.app_current_tenant_id() = tenant_id
  AND public.atomic_unit_visible_v1(tenant_id, workspace_key, unit_id)
  AND EXISTS (
    SELECT 1 FROM public.object_projection AS projection_record
    WHERE projection_record.tenant_id = object_projection_unit.tenant_id
      AND projection_record.workspace_key = object_projection_unit.workspace_key
      AND projection_record.id = object_projection_unit.projection_id
  )
);

DROP POLICY IF EXISTS sara_app_object_projection_transition_select
  ON public.object_projection_transition;
CREATE POLICY sara_app_object_projection_transition_select ON public.object_projection_transition
FOR SELECT TO sara_app USING (
  public.app_current_tenant_id() = tenant_id
  AND public.atomic_unit_object_ref_visible_v1(tenant_id, object_ref_id)
);
DROP POLICY IF EXISTS sara_app_object_projection_transition_insert
  ON public.object_projection_transition;
CREATE POLICY sara_app_object_projection_transition_insert ON public.object_projection_transition
FOR INSERT TO sara_app WITH CHECK (
  public.app_current_tenant_id() = tenant_id
  AND public.atomic_unit_object_ref_visible_v1(tenant_id, object_ref_id)
  AND (prior_projection_id IS NULL OR public.object_projection_visible_v1(
    tenant_id, workspace_key, prior_projection_id
  ))
  AND (new_projection_id IS NULL OR public.object_projection_visible_v1(
    tenant_id, workspace_key, new_projection_id
  ))
);

DROP POLICY IF EXISTS sara_app_object_projection_head_select ON public.object_projection_head;
CREATE POLICY sara_app_object_projection_head_select ON public.object_projection_head FOR SELECT TO sara_app
USING (
  public.app_current_tenant_id() = tenant_id
  AND public.atomic_unit_object_ref_visible_v1(tenant_id, object_ref_id)
  AND (current_projection_id IS NULL OR public.object_projection_visible_v1(
    tenant_id, workspace_key, current_projection_id
  ))
);
DROP POLICY IF EXISTS sara_app_object_projection_head_insert ON public.object_projection_head;
CREATE POLICY sara_app_object_projection_head_insert ON public.object_projection_head FOR INSERT TO sara_app
WITH CHECK (
  public.app_current_tenant_id() = tenant_id
  AND public.atomic_unit_object_ref_visible_v1(tenant_id, object_ref_id)
  AND public.object_projection_visible_v1(tenant_id, workspace_key, current_projection_id)
);
DROP POLICY IF EXISTS sara_app_object_projection_head_update ON public.object_projection_head;
CREATE POLICY sara_app_object_projection_head_update ON public.object_projection_head FOR UPDATE TO sara_app
USING (
  public.app_current_tenant_id() = tenant_id
  AND public.atomic_unit_object_ref_visible_v1(tenant_id, object_ref_id)
)
WITH CHECK (
  public.app_current_tenant_id() = tenant_id
  AND public.atomic_unit_object_ref_visible_v1(tenant_id, object_ref_id)
  AND (current_projection_id IS NULL OR public.object_projection_visible_v1(
    tenant_id, workspace_key, current_projection_id
  ))
);

DROP POLICY IF EXISTS sara_app_atomic_unit_projection_writer_control_select
  ON public.atomic_unit_projection_writer_control;
CREATE POLICY sara_app_atomic_unit_projection_writer_control_select
ON public.atomic_unit_projection_writer_control FOR SELECT TO sara_app
USING (public.app_current_tenant_id() = tenant_id);
`

export const rollbackSql = `
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

REVOKE EXECUTE ON FUNCTION public.atomic_unit_projection_lock_writer_control_v1(UUID, TEXT)
  FROM sara_app;
REVOKE EXECUTE ON FUNCTION public.object_projection_visible_v1(UUID, UUID, UUID)
  FROM sara_app;
REVOKE ALL ON TABLE public.atomic_unit_projection_writer_control FROM sara_app;
REVOKE ALL ON TABLE public.object_projection_head FROM sara_app;
REVOKE ALL ON TABLE public.object_projection_transition FROM sara_app;
REVOKE ALL ON TABLE public.object_projection_unit FROM sara_app;
REVOKE ALL ON TABLE public.object_projection FROM sara_app;
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql.raw(migrationSql).execute(db)
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(rollbackSql).execute(db)
}

-- Hash the visible parent keys instead of running the parent
-- policies for every edge. Keep scalar and bulk blocked-reference semantics.
-- atomic_unit.id is the global primary key. All 18 pointers have validated,
-- non-deferrable tenant/workspace/unit foreign keys with non-null scopes.
SET LOCAL search_path = pg_catalog, public, pg_temp;

CREATE OR REPLACE FUNCTION public.atomic_unit_visible_parent_set_v1()
RETURNS TABLE (unit_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $visible$
  SELECT u.id
  FROM public.atomic_unit u
  WHERE u.tenant_id = public.app_current_tenant_id()
    AND CASE WHEN (SELECT current_setting('app.atomic_unit_visibility_mode', true)) = 'bulk'
      THEN (u.tenant_id, u.workspace_key, u.id) NOT IN (
        SELECT b.tenant_id, b.workspace_key, b.unit_id
        FROM public.atomic_unit_blocked_unit_set_v1() b
      )
      ELSE (u.tenant_id, u.workspace_key, u.id) NOT IN (
        SELECT b.tenant_id, b.workspace_key, b.unit_id FROM public.atomic_unit_blocked_ref_use_v1 b
        WHERE b.tenant_id IS NOT NULL AND b.workspace_key IS NOT NULL AND b.unit_id IS NOT NULL
      )
    END
    -- The definer also needs the app's restrictive object_ref work-capture filter.
    AND (u.label_key <> 'sara.chat_note' OR u.subject_object_ref_id IN (
      SELECT subject.id
      FROM public.object_ref subject
      JOIN public.chat_threads thread
        ON thread.tenant_id = subject.tenant_id AND thread.id = subject.object_id
      WHERE subject.tenant_id = public.app_current_tenant_id()
        AND subject.work_capture_owner_id IS NULL
        AND subject.object_type = 'chat_thread' AND subject.deleted_at IS NULL
        AND NOT subject.no_ai_usage AND NOT thread.is_archived
        AND thread.owner_user_id = public.app_current_user_id()
    ));
$visible$;
REVOKE ALL ON FUNCTION public.atomic_unit_visible_parent_set_v1() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.atomic_unit_visible_parent_set_v1() TO sara_app;

ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_assessment
  USING (tenant_id = public.app_current_tenant_id()
    AND unit_id IN (SELECT * FROM public.atomic_unit_visible_parent_set_v1()));

ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_derivation_source
  USING (tenant_id = public.app_current_tenant_id()
    AND unit_id IN (SELECT * FROM public.atomic_unit_visible_parent_set_v1())
    AND source_object_ref_id NOT IN (SELECT object_ref_id FROM public.atomic_unit_blocked_object_ref_set_v1()));

ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_evidence
  USING (tenant_id = public.app_current_tenant_id()
    AND unit_id IN (SELECT * FROM public.atomic_unit_visible_parent_set_v1())
    AND evidence_object_ref_id NOT IN (SELECT object_ref_id FROM public.atomic_unit_blocked_object_ref_set_v1()));

DO $parents$
DECLARE
  target record;
  statement text;
BEGIN
  FOR target IN SELECT * FROM (VALUES
    ('atomic_unit_head', 'current_unit_id'),
    ('atomic_unit_materialization_operation', 'unit_id'),
    ('atomic_unit_memory_lineage', 'atomic_unit_id'),
    ('atomic_unit_memory_promotion_link', 'atomic_unit_id'),
    ('atomic_unit_transition', 'unit_id'),
    ('atomic_unit_transition', 'new_head_unit_id'),
    ('atomic_unit_transition', 'prior_head_unit_id'),
    ('atomic_unit_transition', 'superseding_unit_id'),
    ('atomic_unit_supersession_note', 'unit_id'),
    ('atomic_unit_supersession_note', 'decision_unit_id'),
    ('atomic_unit_object_link', 'unit_id'),
    ('atomic_unit_trash', 'unit_id'),
    ('object_projection_unit', 'unit_id'),
    ('object_wiki_revision', 'atomic_unit_id'),
    ('chat_fixed_rule_number', 'unit_id')
  ) AS links(relation_name, column_name)
  LOOP
    statement := format($policy$
      ALTER POLICY %1$I ON public.%2$I
      USING (%3$I IS NULL OR (tenant_id = public.app_current_tenant_id() AND %3$I IN (
        SELECT * FROM public.atomic_unit_visible_parent_set_v1()
      )))
    $policy$, 'visible_parent_' || target.column_name, target.relation_name, target.column_name);

    -- As in S7 the baseline owner handles the promotion link. On an existing
    -- installation it applies the function and only the promotion link policy
    -- before Flyway. The executor can verify the dependency without a new grant.
    IF target.relation_name = 'atomic_unit_memory_promotion_link' THEN
      IF session_user = 'supabase_admin' THEN
        SET LOCAL ROLE supabase_admin;
        EXECUTE statement;
        SET LOCAL ROLE sara_migration_admin;
      ELSIF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_policy p
        JOIN pg_catalog.pg_depend d ON d.classid = 'pg_policy'::regclass AND d.objid = p.oid
        WHERE p.polrelid = 'public.atomic_unit_memory_promotion_link'::regclass
          AND p.polname = 'visible_parent_atomic_unit_id'
          AND d.refclassid = 'pg_proc'::regclass
          AND d.refobjid = 'public.atomic_unit_visible_parent_set_v1()'::regprocedure
      ) THEN
        RAISE EXCEPTION 'S8 requires the promotion link owner step';
      END IF;
    ELSE
      EXECUTE statement;
    END IF;
  END LOOP;
END
$parents$;

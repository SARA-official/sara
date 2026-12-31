-- The caller must see the parent, including its notebook owner policy.
-- On the three high-volume readers replace the copy of the parent's blocked-ref
-- expression with the parent itself. Keep both local source/evidence checks.
-- OFFSET 0 keeps each lookup on the composite UUID key, also in bulk mode.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_assessment
  USING (tenant_id = public.app_current_tenant_id() AND EXISTS (
    SELECT 1 FROM public.atomic_unit u
    WHERE u.tenant_id = atomic_unit_assessment.tenant_id
      AND u.workspace_key = atomic_unit_assessment.workspace_key
      AND u.id = atomic_unit_assessment.unit_id
    OFFSET 0
  ));

ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_derivation_source
  USING (tenant_id = public.app_current_tenant_id() AND EXISTS (
    SELECT 1 FROM public.atomic_unit u
    WHERE u.tenant_id = atomic_unit_derivation_source.tenant_id
      AND u.workspace_key = atomic_unit_derivation_source.workspace_key
      AND u.id = atomic_unit_derivation_source.unit_id
    OFFSET 0
  ) AND source_object_ref_id NOT IN (SELECT object_ref_id FROM public.atomic_unit_blocked_object_ref_set_v1()));

ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_evidence
  USING (tenant_id = public.app_current_tenant_id() AND EXISTS (
    SELECT 1 FROM public.atomic_unit u
    WHERE u.tenant_id = atomic_unit_evidence.tenant_id
      AND u.workspace_key = atomic_unit_evidence.workspace_key
      AND u.id = atomic_unit_evidence.unit_id
    OFFSET 0
  ) AND evidence_object_ref_id NOT IN (SELECT object_ref_id FROM public.atomic_unit_blocked_object_ref_set_v1()));

-- Other readers keep their existing restrictions. A null optional pointer
-- carries no unit information. Check every pointer on multi-parent rows.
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
      CREATE POLICY %1$I ON public.%2$I AS RESTRICTIVE FOR SELECT TO sara_app
      USING (%3$I IS NULL OR EXISTS (
        SELECT 1 FROM public.atomic_unit u
        WHERE u.tenant_id = %2$I.tenant_id
          AND u.workspace_key = %2$I.workspace_key
          AND u.id = %2$I.%3$I
        OFFSET 0
      ))
    $policy$, 'visible_parent_' || target.column_name, target.relation_name, target.column_name);

    -- Schema V1 retains this table under supabase_admin. On existing databases
    -- its owner runs the single policy statement before the executor migrates.
    -- A fresh install already connects as the owner. Never grant a role.
    IF target.relation_name = 'atomic_unit_memory_promotion_link' THEN
      IF EXISTS (
        SELECT 1 FROM pg_catalog.pg_policies
        WHERE schemaname = 'public' AND tablename = target.relation_name
          AND policyname = 'visible_parent_atomic_unit_id'
          AND permissive = 'RESTRICTIVE' AND cmd = 'SELECT' AND roles = ARRAY['sara_app']::name[]
      ) THEN
        CONTINUE;
      END IF;
      IF session_user <> 'supabase_admin' THEN
        RAISE EXCEPTION 'The table owner must first apply this policy: %', statement;
      END IF;
      SET LOCAL ROLE supabase_admin;
      EXECUTE statement;
      SET LOCAL ROLE sara_migration_admin;
    ELSE
      EXECUTE statement;
    END IF;
  END LOOP;
END
$parents$;

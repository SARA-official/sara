-- A fenced head write checks the head and up to four transition
-- pointers. Use the S7 indexed parent check for these point operations.
-- All other calls retain the S8 set lookup. Neither branch grants access
-- without the parent, and the local evidence/source restrictions still apply.
SET LOCAL search_path = pg_catalog, public, pg_temp;

DO $parents$
DECLARE
  target record;
  parent_check text;
BEGIN
  FOR target IN SELECT * FROM (VALUES
    ('atomic_unit_assessment', 'unit_id', NULL::text),
    ('atomic_unit_derivation_source', 'unit_id', 'source_object_ref_id'),
    ('atomic_unit_evidence', 'unit_id', 'evidence_object_ref_id'),
    ('atomic_unit_head', 'current_unit_id', NULL),
    ('atomic_unit_materialization_operation', 'unit_id', NULL),
    ('atomic_unit_object_link', 'unit_id', NULL),
    ('atomic_unit_transition', 'unit_id', NULL),
    ('atomic_unit_transition', 'new_head_unit_id', NULL),
    ('atomic_unit_transition', 'prior_head_unit_id', NULL),
    ('atomic_unit_transition', 'superseding_unit_id', NULL)
  ) AS links(relation_name, column_name, local_ref)
  LOOP
    parent_check := format($check$
      tenant_id = public.app_current_tenant_id() AND
      CASE WHEN (SELECT current_setting('app.atomic_unit_visibility_mode', true)) = 'point'
        THEN EXISTS (
          SELECT 1 FROM public.atomic_unit u
          WHERE u.tenant_id = %1$I.tenant_id AND u.workspace_key = %1$I.workspace_key
            AND u.id = %1$I.%2$I
          OFFSET 0
        )
        ELSE %2$I IN (SELECT * FROM public.atomic_unit_visible_parent_set_v1())
      END
    $check$, target.relation_name, target.column_name);

    IF target.local_ref IS NOT NULL OR target.relation_name = 'atomic_unit_assessment' THEN
      IF target.local_ref IS NOT NULL THEN
        parent_check := parent_check || format(
          ' AND %I NOT IN (SELECT object_ref_id FROM public.atomic_unit_blocked_object_ref_set_v1())',
          target.local_ref);
      END IF;
      EXECUTE format('ALTER POLICY sara_app_atomic_unit_select ON public.%I USING (%s)',
        target.relation_name, parent_check);
    ELSE
      EXECUTE format('ALTER POLICY %I ON public.%I USING (%I IS NULL OR (%s))',
        'visible_parent_' || target.column_name, target.relation_name, target.column_name, parent_check);
    END IF;
  END LOOP;
END
$parents$;

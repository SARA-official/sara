-- Door lookups by ID also check the trash and the two ends of
-- a supersession note. As in S33, the indexed branch runs under caller RLS.
-- Workspace searches still use the S8 parent set.
SET LOCAL search_path = pg_catalog, public, pg_temp;

DO $parents$
DECLARE
  target record;
BEGIN
  FOR target IN SELECT * FROM (VALUES
    ('atomic_unit_trash', 'unit_id'),
    ('atomic_unit_supersession_note', 'unit_id'),
    ('atomic_unit_supersession_note', 'decision_unit_id')
  ) AS links(relation_name, column_name)
  LOOP
    EXECUTE format($policy$
      ALTER POLICY %1$I ON public.%2$I
      USING (%3$I IS NULL OR (tenant_id = public.app_current_tenant_id() AND
        CASE WHEN (SELECT current_setting('app.atomic_unit_visibility_mode', true)) = 'point'
          THEN EXISTS (
            SELECT 1 FROM public.atomic_unit u
            WHERE u.tenant_id = %2$I.tenant_id AND u.workspace_key = %2$I.workspace_key
              AND u.id = %2$I.%3$I
            OFFSET 0
          )
          ELSE %3$I IN (SELECT * FROM public.atomic_unit_visible_parent_set_v1())
        END
      ))
    $policy$, 'visible_parent_' || target.column_name, target.relation_name, target.column_name);
  END LOOP;
END
$parents$;

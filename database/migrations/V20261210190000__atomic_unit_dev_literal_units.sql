-- Literal development word search selects units through a definer function.
-- sara_app has no SELECT on atomic_unit_dev_vocabulary / atomic_unit_dev_lexeme (RLS without policies),
-- so the selection runs here with the tenant scope of atomic_unit_dev_binding_vocabulary_v1.
SET LOCAL ROLE sara_migration_admin;

CREATE FUNCTION public.atomic_unit_dev_literal_units_v1(
  p_tokens text[], p_slug_lanes text[], p_all_lane_units boolean
)
RETURNS TABLE (kind text, token text, unit_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $literal_units$
  WITH scope AS MATERIALIZED (
    SELECT public.app_current_tenant_id() AS tenant_id,
      '00000000-0000-0000-0000-000000000000'::uuid AS workspace_key
    WHERE public.app_current_tenant_id() = '00000000-0000-4000-8000-000000000001'::uuid
      AND public.app_current_user_id() IS NOT NULL
  )
  SELECT 'token'::text, t.token, l.unit_id
  FROM scope CROSS JOIN unnest(p_tokens) AS t(token)
  CROSS JOIN LATERAL (
    SELECT v.lexeme FROM public.atomic_unit_dev_vocabulary v
    WHERE v.tenant_id = scope.tenant_id AND v.workspace_key = scope.workspace_key
      AND v.lexeme LIKE '%' || replace(replace(replace(t.token, '\', '\\'), '%', '\%'), '_', '\_') || '%'
  ) vocabulary
  CROSS JOIN LATERAL (
    SELECT x.unit_id FROM public.atomic_unit_dev_lexeme x
    WHERE x.tenant_id = scope.tenant_id AND x.workspace_key = scope.workspace_key AND x.lexeme = vocabulary.lexeme
    OFFSET 0
  ) l
  UNION ALL
  SELECT 'lane'::text, lane.name, l.unit_id
  FROM scope CROSS JOIN unnest(p_slug_lanes) AS lane(name)
  CROSS JOIN LATERAL (
    SELECT v.lexeme FROM public.atomic_unit_dev_vocabulary v
    WHERE v.tenant_id = scope.tenant_id AND v.workspace_key = scope.workspace_key
      AND (v.lexeme = lane.name OR (v.lexeme >= lane.name || '/' AND v.lexeme < lane.name || '0'))
  ) vocabulary
  CROSS JOIN LATERAL (
    SELECT x.unit_id FROM public.atomic_unit_dev_lexeme x
    WHERE x.tenant_id = scope.tenant_id AND x.workspace_key = scope.workspace_key AND x.lexeme = vocabulary.lexeme
    OFFSET 0
  ) l
  UNION ALL
  SELECT 'lane'::text, 'lane'::text, x.unit_id
  FROM scope JOIN public.atomic_unit_dev_lexeme x
    ON x.tenant_id = scope.tenant_id AND x.workspace_key = scope.workspace_key AND x.lexeme = 'lane'
  WHERE p_all_lane_units;
$literal_units$;

ALTER FUNCTION public.atomic_unit_dev_literal_units_v1(text[], text[], boolean)
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.atomic_unit_dev_literal_units_v1(text[], text[], boolean)
  FROM PUBLIC, anon, authenticated, service_role, sara_rls_definer;
GRANT EXECUTE ON FUNCTION public.atomic_unit_dev_literal_units_v1(text[], text[], boolean)
  TO sara_app;

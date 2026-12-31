/**
 * Migration: Chat Runtime Repair v1
 *
 * Restores least-privileged runtime access needed by chat evidence reports and
 * guarantees every tenant has a default AI policy for CoreEngine resolution.
 */

export const up = `
DO $asset_map_rls$
BEGIN
  IF to_regclass('public.asset_folder_map') IS NOT NULL
     AND to_regclass('public.assets') IS NOT NULL
     AND to_regclass('public.asset_folders') IS NOT NULL THEN
    ALTER TABLE public.asset_folder_map ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.asset_folder_map FORCE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.asset_folder_map;
    CREATE POLICY sara_app_indirect_tenant_isolation ON public.asset_folder_map
      FOR ALL TO sara_app
      USING (
        EXISTS (
          SELECT 1
          FROM public.assets a
          JOIN public.asset_folders f ON f.id = asset_folder_map.folder_id
          WHERE a.id = asset_folder_map.asset_id
            AND a.tenant_id = f.tenant_id
            AND public.app_can_access_tenant(a.tenant_id)
        )
      )
      WITH CHECK (
        EXISTS (
          SELECT 1
          FROM public.assets a
          JOIN public.asset_folders f ON f.id = asset_folder_map.folder_id
          WHERE a.id = asset_folder_map.asset_id
            AND a.tenant_id = f.tenant_id
            AND public.app_can_access_tenant(a.tenant_id)
        )
      );
  END IF;

  IF to_regclass('public.asset_tag_map') IS NOT NULL
     AND to_regclass('public.assets') IS NOT NULL
     AND to_regclass('public.asset_tags') IS NOT NULL THEN
    ALTER TABLE public.asset_tag_map ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.asset_tag_map FORCE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.asset_tag_map;
    CREATE POLICY sara_app_indirect_tenant_isolation ON public.asset_tag_map
      FOR ALL TO sara_app
      USING (
        EXISTS (
          SELECT 1
          FROM public.assets a
          JOIN public.asset_tags t ON t.id = asset_tag_map.tag_id
          WHERE a.id = asset_tag_map.asset_id
            AND a.tenant_id = t.tenant_id
            AND public.app_can_access_tenant(a.tenant_id)
        )
      )
      WITH CHECK (
        EXISTS (
          SELECT 1
          FROM public.assets a
          JOIN public.asset_tags t ON t.id = asset_tag_map.tag_id
          WHERE a.id = asset_tag_map.asset_id
            AND a.tenant_id = t.tenant_id
            AND public.app_can_access_tenant(a.tenant_id)
        )
      );
  END IF;
END
$asset_map_rls$;

INSERT INTO public.ai_policy (
  id,
  tenant_id,
  name,
  description,
  allowed_tools,
  data_scope,
  approval_rules,
  rate_limits,
  type,
  is_default,
  is_system,
  created_at,
  updated_at
)
SELECT
  gen_random_uuid(),
  t.id,
  'Default Policy',
  'System default policy used when no scoped or agent-specific policy is assigned.',
  '{}'::jsonb,
  '{}'::jsonb,
  '{}'::jsonb,
  '{}'::jsonb,
  'default',
  true,
  true,
  NOW(),
  NOW()
FROM public.tenant t
WHERE NOT EXISTS (
  SELECT 1
  FROM public.ai_policy p
  WHERE p.tenant_id = t.id
    AND p.is_default = true
);
`

export const down = `
DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.asset_folder_map;
DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.asset_tag_map;
`

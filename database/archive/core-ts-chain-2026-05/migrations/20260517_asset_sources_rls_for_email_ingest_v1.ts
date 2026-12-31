/**
 * Allow sara_app to write asset provenance rows for tenant-owned assets.
 *
 * `asset_sources` is tenant-scoped through its parent `assets` row, not its own
 * tenant_id column. The derived-table hardening pass enabled FORCE RLS on this
 * table but left only privileged policies, which blocked email attachment DAM
 * ingest from creating provenance rows.
 */

export const up = `
DO $$
BEGIN
  IF to_regclass('public.asset_sources') IS NOT NULL
     AND to_regclass('public.assets') IS NOT NULL THEN
    ALTER TABLE public.asset_sources ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.asset_sources FORCE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.asset_sources;
    CREATE POLICY sara_app_indirect_tenant_isolation ON public.asset_sources
      FOR ALL TO sara_app
      USING (
        EXISTS (
          SELECT 1
          FROM public.assets parent
          WHERE parent.id = asset_sources.asset_id
            AND public.app_can_access_tenant(parent.tenant_id)
        )
      )
      WITH CHECK (
        EXISTS (
          SELECT 1
          FROM public.assets parent
          WHERE parent.id = asset_sources.asset_id
            AND public.app_can_access_tenant(parent.tenant_id)
        )
      );
  END IF;
END $$;
`

export const down = `
DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.asset_sources;
`

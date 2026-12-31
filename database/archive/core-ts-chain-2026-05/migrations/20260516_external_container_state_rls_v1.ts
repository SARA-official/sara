/**
 * Allow restricted runtime access to external_container_state through its
 * tenant-scoped external_container parent.
 */

export const up = `
DO $$
BEGIN
  IF to_regclass('public.external_container_state') IS NOT NULL
     AND to_regclass('public.external_container') IS NOT NULL THEN
    DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.external_container_state;
    CREATE POLICY sara_app_indirect_tenant_isolation ON public.external_container_state
      FOR ALL TO sara_app
      USING (EXISTS (
        SELECT 1
        FROM public.external_container parent
        WHERE parent.id = external_container_state.external_container_id
          AND public.app_can_access_tenant(parent.tenant_id)
      ))
      WITH CHECK (EXISTS (
        SELECT 1
        FROM public.external_container parent
        WHERE parent.id = external_container_state.external_container_id
          AND public.app_can_access_tenant(parent.tenant_id)
      ));
  END IF;
END $$;
`

export const down = `
DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.external_container_state;
`

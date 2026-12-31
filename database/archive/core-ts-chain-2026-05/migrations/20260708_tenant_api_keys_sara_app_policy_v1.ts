/**
 * Migration: tenant API keys sara_app tenant policy v1
 *
 * Aligns source migrations with live runtime behavior: tenant API keys remain
 * RLS-protected, but the restricted sara_app role can access rows for the
 * active DB tenant context set by the API middleware.
 */

export const up = `
GRANT SELECT, INSERT, UPDATE, DELETE ON public.tenant_api_keys TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tenant_api_keys;
CREATE POLICY sara_app_tenant_isolation ON public.tenant_api_keys
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
`

export const down = `
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.tenant_api_keys;

REVOKE SELECT, INSERT, UPDATE, DELETE ON public.tenant_api_keys FROM sara_app;
`

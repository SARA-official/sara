-- / S4: operator-only rollback of V20261118080000__platform_admin_setting_removed.sql.
-- Restores app_is_platform_admin() from V20261114040000 and the two worker policies
-- from V20261114050000, including their exact legacy-setting spellings.
-- WARNING: restores the known session-setting privilege escalation; run only as an explicit recovery.
-- Run as migration authority. Leaves owner/ACL, strict helper, reconciliation policies,
-- role membership and role-pool configuration unchanged. Does not modify Flyway history.
BEGIN;
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION public.app_is_platform_admin() RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT session_user::text OPERATOR(pg_catalog.=) 'sara_platform_admin'
    OR pg_catalog.lower(coalesce(pg_catalog.current_setting('app.is_platform_admin', true), 'false'))
         OPERATOR(pg_catalog.=) ANY (ARRAY['1', 'true', 'yes', 'on'])
$$;

ALTER POLICY email_index_release_worker_read ON public.email_index_release
  USING(public.app_can_access_tenant(tenant_id) AND ((current_setting('app.tenant_role',true)='platform_worker'
      AND (current_setting('app.is_platform_admin',true)='true' OR public.app_is_platform_admin_role_v1()))
      OR (current_setting('app.tenant_role',true)='worker'
        AND NULLIF(current_setting('app.user_id',true),'') IS NULL
        AND NULLIF(current_setting('app.tenant_id',true),'')::uuid=tenant_id)));
ALTER POLICY email_index_classification_worker_read ON public.email_index_classification
  USING(public.app_can_access_tenant(tenant_id) AND ((current_setting('app.tenant_role',true)='platform_worker'
      AND (current_setting('app.is_platform_admin',true)='true' OR public.app_is_platform_admin_role_v1()))
      OR (current_setting('app.tenant_role',true)='worker'
        AND NULLIF(current_setting('app.user_id',true),'') IS NULL
        AND NULLIF(current_setting('app.tenant_id',true),'')::uuid=tenant_id)));

COMMIT;

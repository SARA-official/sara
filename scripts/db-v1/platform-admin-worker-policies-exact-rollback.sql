-- Rollback for V20261114050000__platform_admin_worker_policies_exact.sql (an internal task slice 1b).
-- Not a Flyway migration: run by hand as sara_migration_admin or supabase_admin, in one transaction.
-- Restores the two worker policies to the V20261114040000 form (platform_worker branch through
-- public.app_is_platform_admin(), which also accepts 1/yes/on). This re-introduces the widening on purpose;
-- use only to return to that exact state. To go all the way back to the pre-slice form, use
-- platform-admin-login-role-rollback.sql instead (it recreates the raw 'true' comparison and needs no step here).
BEGIN;
SET LOCAL lock_timeout = '2s';

DROP POLICY IF EXISTS email_index_release_worker_read ON public.email_index_release;
CREATE POLICY email_index_release_worker_read ON public.email_index_release FOR SELECT TO sara_app
  USING(public.app_can_access_tenant(tenant_id) AND ((current_setting('app.tenant_role',true)='platform_worker'
      AND public.app_is_platform_admin())
      OR (current_setting('app.tenant_role',true)='worker'
        AND NULLIF(current_setting('app.user_id',true),'') IS NULL
        AND NULLIF(current_setting('app.tenant_id',true),'')::uuid=tenant_id)));
DROP POLICY IF EXISTS email_index_classification_worker_read ON public.email_index_classification;
CREATE POLICY email_index_classification_worker_read ON public.email_index_classification FOR SELECT TO sara_app
  USING(public.app_can_access_tenant(tenant_id) AND ((current_setting('app.tenant_role',true)='platform_worker'
      AND public.app_is_platform_admin())
      OR (current_setting('app.tenant_role',true)='worker'
        AND NULLIF(current_setting('app.user_id',true),'') IS NULL
        AND NULLIF(current_setting('app.tenant_id',true),'')::uuid=tenant_id)));
COMMIT;

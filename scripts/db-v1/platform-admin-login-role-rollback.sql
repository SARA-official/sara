-- Rollback for V20261114040000__platform_admin_login_role.sql (an internal task slice 1, compat phase).
-- Not a Flyway migration: run by hand as sara_migration_admin or supabase_admin, in one transaction.
-- Restores the definitions measured on Demo 2026-11-14 (function body, six reconciliation policies, two
-- worker policies), then drops the strict helper. Does NOT drop the sara_platform_admin role: it holds no
-- objects, and removing it is a separate operator decision (REVOKE sara_app FROM it, DROP ROLE).
-- Do NOT run after a later enforce migration without first re-checking which policies it changed.
BEGIN;
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION public.app_is_platform_admin() RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT lower(coalesce(current_setting('app.is_platform_admin', true), 'false')) IN ('1', 'true', 'yes', 'on')
$$;

ALTER POLICY ai_usage_reconciliation_batch_insert ON public.ai_usage_reconciliation_batch
  WITH CHECK (app_is_platform_admin());
ALTER POLICY ai_usage_reconciliation_batch_select ON public.ai_usage_reconciliation_batch
  USING ((tenant_id = app_current_tenant_id()) OR app_is_platform_admin());
ALTER POLICY ai_usage_reconciliation_item_insert ON public.ai_usage_reconciliation_item
  WITH CHECK (app_is_platform_admin());
ALTER POLICY ai_usage_reconciliation_item_select ON public.ai_usage_reconciliation_item
  USING ((tenant_id = app_current_tenant_id()) OR app_is_platform_admin());
ALTER POLICY ai_usage_reconciliation_event_insert ON public.ai_usage_reconciliation_event
  WITH CHECK (app_is_platform_admin());
ALTER POLICY ai_usage_reconciliation_event_select ON public.ai_usage_reconciliation_event
  USING ((tenant_id = app_current_tenant_id()) OR app_is_platform_admin());

DROP POLICY IF EXISTS email_index_release_worker_read ON public.email_index_release;
CREATE POLICY email_index_release_worker_read ON public.email_index_release FOR SELECT TO sara_app
  USING(public.app_can_access_tenant(tenant_id) AND ((current_setting('app.tenant_role',true)='platform_worker'
      AND current_setting('app.is_platform_admin',true)='true')
      OR (current_setting('app.tenant_role',true)='worker'
        AND NULLIF(current_setting('app.user_id',true),'') IS NULL
        AND NULLIF(current_setting('app.tenant_id',true),'')::uuid=tenant_id)));
DROP POLICY IF EXISTS email_index_classification_worker_read ON public.email_index_classification;
CREATE POLICY email_index_classification_worker_read ON public.email_index_classification FOR SELECT TO sara_app
  USING(public.app_can_access_tenant(tenant_id) AND ((current_setting('app.tenant_role',true)='platform_worker'
      AND current_setting('app.is_platform_admin',true)='true')
      OR (current_setting('app.tenant_role',true)='worker'
        AND NULLIF(current_setting('app.user_id',true),'') IS NULL
        AND NULLIF(current_setting('app.tenant_id',true),'')::uuid=tenant_id)));

DROP FUNCTION IF EXISTS public.app_is_platform_admin_role_v1();
COMMIT;

SET LOCAL lock_timeout = '2s';

-- 24.3 slice 1b: revert an unintended widening in V20261114040000 (already applied on Demo, not edited).
--
-- Before slice 1 the two worker read policies below accepted the platform_worker branch only when the raw
-- setting current_setting('app.is_platform_admin', true) was exactly 'true'. V20261114040000 rewrote them to
-- call public.app_is_platform_admin(), which also accepts 1/yes/on (any case) and the login role. The extra
-- spellings were a widening; a security change never widens.
--
-- This migration restores the exact pre-slice condition and adds only the login role:
--   platform_worker branch: setting = 'true' (exactly) OR session_user = 'sara_platform_admin'
--                           (public.app_is_platform_admin_role_v1()).
-- The worker branch and app_can_access_tenant(tenant_id) are unchanged. public.app_is_platform_admin() itself
-- keeps its slice-1 body (login role OR 1/true/yes/on, which is what it accepted for the setting before slice 1).
-- Rollback to the V20261114040000 form: scripts/db-v1/platform-admin-worker-policies-exact-rollback.sql.

DROP POLICY IF EXISTS email_index_release_worker_read ON public.email_index_release;
CREATE POLICY email_index_release_worker_read ON public.email_index_release FOR SELECT TO sara_app
  USING(public.app_can_access_tenant(tenant_id) AND ((current_setting('app.tenant_role',true)='platform_worker'
      AND (current_setting('app.is_platform_admin',true)='true' OR public.app_is_platform_admin_role_v1()))
      OR (current_setting('app.tenant_role',true)='worker'
        AND NULLIF(current_setting('app.user_id',true),'') IS NULL
        AND NULLIF(current_setting('app.tenant_id',true),'')::uuid=tenant_id)));
DROP POLICY IF EXISTS email_index_classification_worker_read ON public.email_index_classification;
CREATE POLICY email_index_classification_worker_read ON public.email_index_classification FOR SELECT TO sara_app
  USING(public.app_can_access_tenant(tenant_id) AND ((current_setting('app.tenant_role',true)='platform_worker'
      AND (current_setting('app.is_platform_admin',true)='true' OR public.app_is_platform_admin_role_v1()))
      OR (current_setting('app.tenant_role',true)='worker'
        AND NULLIF(current_setting('app.user_id',true),'') IS NULL
        AND NULLIF(current_setting('app.tenant_id',true),'')::uuid=tenant_id)));

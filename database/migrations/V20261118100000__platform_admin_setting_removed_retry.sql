SET LOCAL lock_timeout = '2s';

-- / S9: reapply S4 after its operational rollback; retain the applied S4 history.
-- Same SQL as V20261118080000. the maintainer applies only after Core AND all three Demo
-- workers run S2/S3, have PLATFORM_ADMIN_DATABASE_URL, and their role-pool paths are
-- confirmed (including constants), with zero canonical worker context errors for 10 minutes.
-- session_user is the authenticated login; neither SET ROLE nor set_config grants this authority.
-- CREATE OR REPLACE preserves owner, ACL, sql/STABLE/PARALLEL SAFE; ALTER POLICY preserves
-- policy identity, command, roles and permissiveness. No other policies, grants or data change.
-- Rollback: scripts/db-v1/platform-admin-setting-removed-rollback.sql (restores insecure compat).

CREATE OR REPLACE FUNCTION public.app_is_platform_admin() RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT session_user::text OPERATOR(pg_catalog.=) 'sara_platform_admin'
$$;

ALTER POLICY email_index_release_worker_read ON public.email_index_release
  USING(public.app_can_access_tenant(tenant_id) AND ((current_setting('app.tenant_role',true)='platform_worker'
      AND public.app_is_platform_admin_role_v1())
      OR (current_setting('app.tenant_role',true)='worker'
        AND NULLIF(current_setting('app.user_id',true),'') IS NULL
        AND NULLIF(current_setting('app.tenant_id',true),'')::uuid=tenant_id)));
ALTER POLICY email_index_classification_worker_read ON public.email_index_classification
  USING(public.app_can_access_tenant(tenant_id) AND ((current_setting('app.tenant_role',true)='platform_worker'
      AND public.app_is_platform_admin_role_v1())
      OR (current_setting('app.tenant_role',true)='worker'
        AND NULLIF(current_setting('app.user_id',true),'') IS NULL
        AND NULLIF(current_setting('app.tenant_id',true),'')::uuid=tenant_id)));

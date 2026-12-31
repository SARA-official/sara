SET LOCAL lock_timeout = '2s';

-- / S4: remove the session-setting authority after S2 and S3 are live.
-- Non-additive: the maintainer applies only after all Core processes have the role-pool
-- URL, the role connection limit is provisioned, and F9 confirms no remaining true writers.
-- session_user is the authenticated login; neither SET ROLE nor set_config grants this authority.
-- CREATE OR REPLACE preserves the existing owner and ACL; sql/STABLE/PARALLEL SAFE stay unchanged.
-- ALTER POLICY preserves policy identity, command, roles and permissiveness. The tenant-scoped
-- worker branch and app_can_access_tenant remain unchanged. No grants, role or data changes.
-- Rollback: scripts/db-v1/platform-admin-setting-removed-rollback.sql (restores the insecure compat state).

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

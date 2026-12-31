SET LOCAL lock_timeout = '2s';

-- 24.3 slice 1: platform admin becomes a real LOGIN role (sara_platform_admin), compat phase.
--
-- Before: public.app_is_platform_admin() answered only from the session setting app.is_platform_admin, which
-- every sara_app session can set to 'true' itself (set_config, or SET). Any SQL that reaches a sara_app
-- connection can therefore write and read across tenants wherever a policy asks that function.
--
-- After this migration (compat semantics):
--   * public.app_is_platform_admin() is TRUE when the connection's session_user is sara_platform_admin OR the
--     legacy setting says so (same accepted values as before: 1/true/yes/on, case-insensitive). Nothing changes
--     for a sara_app session today: the legacy setting still works exactly as it did, on every table.
--   * public.app_is_platform_admin_role_v1() is the strict variant: session_user = 'sara_platform_admin' only.
--     session_user is the authenticated login, set at connection time; SET ROLE and set_config cannot change it.
--   * The six ai_usage_reconciliation_* policies (batch/item/event x insert/select) no longer accept the setting:
--     INSERT needs the strict role; SELECT stays "own tenant (app_current_tenant_id()) OR strict role". With the
--     legacy setting alone, a sara_app session can no longer write these tables nor read other tenants' rows.
--     Their only writer, the AI usage reconciliation import (POST /api/admin/usage/ai/reconciliation/import),
--     must therefore run on the role (Core: PLATFORM_ADMIN_DATABASE_URL) once this migration is applied.
--     Demo holds 0 rows in these tables (measured 2026-11-14).
--   * Every other policy keeps reading the setting through app_is_platform_admin(): the later per-table-group
--     enforce migrations (own migration + rollback script each) move them to the strict helper.
--
-- The role itself is NOT created here (Flyway has no CREATEROLE). The migration compares by name only and
-- succeeds whether or not the role exists. Operator step, once per database, as a role with CREATEROLE:
--   CREATE ROLE sara_platform_admin LOGIN PASSWORD '<generated, never in git>';
--   GRANT sara_app TO sara_platform_admin WITH INHERIT TRUE;   -- the policies are written TO sara_app
-- Until the role exists AND Core uses it, the six policies deny every non-superuser write, so create the role
-- and set PLATFORM_ADMIN_DATABASE_URL BEFORE any reconciliation import is attempted. Rollback:
-- scripts/db-v1/platform-admin-login-role-rollback.sql.

-- Every operator and function is schema-qualified: the body runs as the caller (no SECURITY DEFINER), so an
-- unqualified operator could otherwise be shadowed through the caller's search_path. Language, volatility,
-- parallel safety, owner and grants stay as measured on Demo; CREATE OR REPLACE keeps owner and ACL.
CREATE OR REPLACE FUNCTION public.app_is_platform_admin() RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT session_user::text OPERATOR(pg_catalog.=) 'sara_platform_admin'
    OR pg_catalog.lower(coalesce(pg_catalog.current_setting('app.is_platform_admin', true), 'false'))
         OPERATOR(pg_catalog.=) ANY (ARRAY['1', 'true', 'yes', 'on'])
$$;

CREATE OR REPLACE FUNCTION public.app_is_platform_admin_role_v1() RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT session_user::text OPERATOR(pg_catalog.=) 'sara_platform_admin'
$$;
ALTER FUNCTION public.app_is_platform_admin_role_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.app_is_platform_admin_role_v1() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_is_platform_admin_role_v1() TO sara_app;
COMMENT ON FUNCTION public.app_is_platform_admin_role_v1() IS
  'True only for a connection logged in as sara_platform_admin (session_user). Ignores app.is_platform_admin.';

-- Only the expressions change; ALTER POLICY keeps each policy's command, roles (TO sara_app) and name.
ALTER POLICY ai_usage_reconciliation_batch_insert ON public.ai_usage_reconciliation_batch
  WITH CHECK (public.app_is_platform_admin_role_v1());
ALTER POLICY ai_usage_reconciliation_batch_select ON public.ai_usage_reconciliation_batch
  USING ((tenant_id = public.app_current_tenant_id()) OR public.app_is_platform_admin_role_v1());
ALTER POLICY ai_usage_reconciliation_item_insert ON public.ai_usage_reconciliation_item
  WITH CHECK (public.app_is_platform_admin_role_v1());
ALTER POLICY ai_usage_reconciliation_item_select ON public.ai_usage_reconciliation_item
  USING ((tenant_id = public.app_current_tenant_id()) OR public.app_is_platform_admin_role_v1());
ALTER POLICY ai_usage_reconciliation_event_insert ON public.ai_usage_reconciliation_event
  WITH CHECK (public.app_is_platform_admin_role_v1());
ALTER POLICY ai_usage_reconciliation_event_select ON public.ai_usage_reconciliation_event
  USING ((tenant_id = public.app_current_tenant_id()) OR public.app_is_platform_admin_role_v1());

-- The two worker policies that read the raw setting instead of the function go through the function
-- (behaviour unchanged in compat: the role or the legacy setting satisfies them).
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

-- PPW-402: let the platform heartbeat worker see and claim render operations.
-- Measured 2026-09-30 (Demo): 5 artifact_render_operation rows queued since 2026-09-29 20:49Z were
-- never discovered although the worker ran with the artifact.render lane enabled. Discovery, claim,
-- stale-claim expiry and notice drain run in the heartbeat under runPlatformWorkerContext
-- (tenantId=null, userId=null, isPlatformAdmin=true). Both policies require
-- owner_user_id = app_current_user_id(), which is NULL there, so the lane saw zero rows.
-- The executor itself runs per job under the owner's tenant/user context and is unchanged.
-- Fix: the house pattern (116 policies) -- an additional permissive branch for
-- app_is_platform_admin(), scoped to exactly the two tables the heartbeat path touches:
-- SELECT on artifact_instance (discovery join + policy subquery), ALL on artifact_render_operation
-- (discover/claim/expire). Owner-scoped per-request access is untouched.
-- Rollback: DROP POLICY of both names.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

DROP POLICY IF EXISTS sara_app_platform_worker_select ON public.artifact_instance;
CREATE POLICY sara_app_platform_worker_select ON public.artifact_instance
  FOR SELECT TO sara_app
  USING (public.app_is_platform_admin());

DROP POLICY IF EXISTS sara_app_platform_worker_render ON public.artifact_render_operation;
CREATE POLICY sara_app_platform_worker_render ON public.artifact_render_operation
  FOR ALL TO sara_app
  USING (public.app_is_platform_admin())
  WITH CHECK (public.app_is_platform_admin());

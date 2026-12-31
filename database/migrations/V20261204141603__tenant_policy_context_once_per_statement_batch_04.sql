SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO pg_catalog, public, pg_temp;

ALTER POLICY sara_app_tenant_isolation ON public.agent_session_event
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.agent_session_pending_event
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

DO $s117$
BEGIN
  IF to_regclass('public.agent_session_progress_event') IS NOT NULL THEN
    ALTER POLICY agent_session_progress_event_sara_app_insert ON public.agent_session_progress_event
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

    ALTER POLICY agent_session_progress_event_sara_app_select ON public.agent_session_progress_event
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.agent_session_progress_event_archive') IS NOT NULL THEN
    ALTER POLICY agent_session_progress_event_archive_sara_app_select ON public.agent_session_progress_event_archive
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

ALTER POLICY sara_app_tenant_isolation ON public.agent_session_run
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.agent_session_step
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.agent_session_wait
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.agent_steps
  USING ((EXISTS ( SELECT 1
   FROM agent_runs parent
  WHERE ((parent.id = agent_steps.run_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM agent_runs parent
  WHERE ((parent.id = agent_steps.run_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.agent_team_membership
  USING ((EXISTS ( SELECT 1
   FROM team_config parent
  WHERE ((parent.id = agent_team_membership.team_config_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM team_config parent
  WHERE ((parent.id = agent_team_membership.team_config_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.agent_todos
  USING ((EXISTS ( SELECT 1
   FROM agent_runs parent
  WHERE ((parent.id = agent_todos.run_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM agent_runs parent
  WHERE ((parent.id = agent_todos.run_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))));

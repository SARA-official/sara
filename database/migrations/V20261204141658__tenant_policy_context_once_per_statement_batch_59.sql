SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO pg_catalog, public, pg_temp;

DO $s117$
BEGIN
  IF to_regclass('public.tool_argument_repair_log') IS NOT NULL THEN
    ALTER POLICY sara_app_tenant_isolation ON public.tool_argument_repair_log
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (EXISTS ( SELECT 1
       FROM agent_session_run r
      WHERE ((r.id = tool_argument_repair_log.run_id) AND (r.tenant_id = tool_argument_repair_log.tenant_id)))) AND ((step_id IS NULL) OR (EXISTS ( SELECT 1
       FROM agent_session_step s
      WHERE ((s.id = tool_argument_repair_log.step_id) AND (s.run_id = tool_argument_repair_log.run_id) AND (s.tenant_id = tool_argument_repair_log.tenant_id)))))));
  END IF;
END;
$s117$;

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_capability_graph_edge
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_capability_graph_head
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_capability_graph_node
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_capability_graph_snapshot
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_capability_rollout_decision
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_capability_scorecard
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_eval_case_result
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_eval_fixture
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.tool_broker_eval_run
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

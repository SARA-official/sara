SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO pg_catalog, public, pg_temp;

ALTER POLICY sara_app_tenant_isolation ON public.contacts_identity_request
  USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (principal_id = app_current_user_id())))
  WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (principal_id = app_current_user_id())));

ALTER POLICY sara_app_tenant_isolation ON public.custom_entity_record
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.daily_user_metrics
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

DO $s117$
BEGIN
  IF to_regclass('public.data_change_field_observation') IS NOT NULL THEN
    ALTER POLICY data_change_field_observation_append ON public.data_change_field_observation
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND ((user_id = app_current_user_id()) OR ((user_id IS NULL) AND (app_current_tenant_role() = 'worker'::text))) AND (EXISTS ( SELECT 1
       FROM (agent_session_run run
         JOIN agent_session session ON (((session.id = run.session_id) AND (session.tenant_id = run.tenant_id))))
      WHERE ((run.id = data_change_field_observation.run_id) AND (run.tenant_id = data_change_field_observation.tenant_id) AND (session.agent_id = data_change_field_observation.agent_id) AND ((run.chat_turn_id IS NULL) OR (EXISTS ( SELECT 1
               FROM chat_turn turn
              WHERE ((turn.id = run.chat_turn_id) AND (turn.tenant_id = data_change_field_observation.tenant_id) AND (turn.agent_id = data_change_field_observation.agent_id) AND (turn.requested_by_user_id = data_change_field_observation.user_id)))))))) AND (EXISTS ( SELECT 1
       FROM agent_session_step step
      WHERE ((step.id = data_change_field_observation.step_id) AND (step.run_id = data_change_field_observation.run_id) AND (step.tenant_id = data_change_field_observation.tenant_id))))));

    ALTER POLICY data_change_field_observation_read ON public.data_change_field_observation
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND ((user_id = app_current_user_id()) OR ((user_id IS NULL) AND (app_current_tenant_role() = 'worker'::text)))));
  END IF;
END;
$s117$;

ALTER POLICY sara_app_tenant_isolation ON public.decision_observation
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

DO $s117$
BEGIN
  IF to_regclass('public.decision_option_set') IS NOT NULL THEN
    ALTER POLICY decision_option_set_owner ON public.decision_option_set
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())))
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id()) AND (EXISTS ( SELECT 1
       FROM outbound_draft d
      WHERE ((d.id = decision_option_set.target_id) AND (d.tenant_id = decision_option_set.tenant_id) AND (d.user_id = decision_option_set.user_id) AND (d.version = decision_option_set.target_version))))));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.delivery_acceptance_decision') IS NOT NULL THEN
    ALTER POLICY delivery_acceptance_decision_sara_app_tenant ON public.delivery_acceptance_decision
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.delivery_acceptance_evidence') IS NOT NULL THEN
    ALTER POLICY delivery_acceptance_evidence_sara_app_tenant ON public.delivery_acceptance_evidence
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.email_action_command') IS NOT NULL THEN
    ALTER POLICY email_action_command_owner_scope ON public.email_action_command
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())))
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id()) AND (EXISTS ( SELECT 1
       FROM (email_message m
         JOIN integration_account a ON (((a.id = m.source_account_id) AND (a.tenant_id = m.tenant_id) AND (a.user_id = m.user_id))))
      WHERE ((m.id = email_action_command.message_id) AND (m.tenant_id = email_action_command.tenant_id) AND (m.user_id = email_action_command.user_id) AND (m.source_account_id = email_action_command.source_account_id) AND ((m.source_provider)::text = email_action_command.source_provider))))));
  END IF;
END;
$s117$;

ALTER POLICY sara_app_tenant_isolation ON public.email_attachment
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO pg_catalog, public, pg_temp;

DO $s117$
BEGIN
  IF to_regclass('public.chat_fixed_rule_number') IS NOT NULL THEN
    ALTER POLICY chat_fixed_rule_number_owner ON public.chat_fixed_rule_number
      USING (((tenant_id = app_current_tenant_id()) AND (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())))
      WITH CHECK (((tenant_id = app_current_tenant_id()) AND (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id()) AND atomic_unit_visible_v1(tenant_id, workspace_key, unit_id)));
  END IF;
END;
$s117$;

ALTER POLICY sara_app_tenant_isolation ON public.chat_message_attachments
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.chat_messages
  USING ((EXISTS ( SELECT 1
   FROM chat_threads parent
  WHERE ((parent.id = chat_messages.thread_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM chat_threads parent
  WHERE ((parent.id = chat_messages.thread_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))));

DO $s117$
BEGIN
  IF to_regclass('public.chat_runtime_bookkeeping_outbox') IS NOT NULL THEN
    ALTER POLICY chat_runtime_bookkeeping_outbox_select ON public.chat_runtime_bookkeeping_outbox
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.chat_thread_folder') IS NOT NULL THEN
    ALTER POLICY sara_app_tenant_isolation ON public.chat_thread_folder
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (owner_user_id = app_current_user_id())))
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (owner_user_id = app_current_user_id())));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.chat_thread_reader_state') IS NOT NULL THEN
    ALTER POLICY sara_app_tenant_isolation ON public.chat_thread_reader_state
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())))
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())));
  END IF;
END;
$s117$;

ALTER POLICY sara_app_tenant_isolation ON public.chat_threads
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

DO $s117$
BEGIN
  IF to_regclass('public.chat_transcript_part') IS NOT NULL THEN
    ALTER POLICY sara_app_tenant_isolation ON public.chat_transcript_part
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

ALTER POLICY sara_app_tenant_isolation ON public.chat_turn
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.chat_turn_decision
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

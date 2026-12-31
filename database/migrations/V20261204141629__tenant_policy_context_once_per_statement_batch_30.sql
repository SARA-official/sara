SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO pg_catalog, public, pg_temp;

ALTER POLICY email_message_raw_backfill_select ON public.email_message
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY email_message_raw_backfill_update ON public.email_message
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.email_message
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

DO $s117$
BEGIN
  IF to_regclass('public.email_message_account_counter') IS NOT NULL THEN
    ALTER POLICY email_counter_read ON public.email_message_account_counter
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.email_message_assessment') IS NOT NULL THEN
    ALTER POLICY sara_app_tenant_isolation ON public.email_message_assessment
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

ALTER POLICY sara_app_indirect_tenant_isolation ON public.email_message_container
  USING ((EXISTS ( SELECT 1
   FROM email_message parent
  WHERE ((parent.id = email_message_container.email_message_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM email_message parent
  WHERE ((parent.id = email_message_container.email_message_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))));

DO $s117$
BEGIN
  IF to_regclass('public.email_message_raw') IS NOT NULL THEN
    ALTER POLICY email_message_raw_scoped_admin ON public.email_message_raw
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

    ALTER POLICY sara_app_tenant_isolation ON public.email_message_raw
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.email_message_recipient_v1') IS NOT NULL THEN
    ALTER POLICY email_recipient_read_v1 ON public.email_message_recipient_v1
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.email_message_remote_images') IS NOT NULL THEN
    ALTER POLICY sara_app_owner_scope ON public.email_message_remote_images
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())))
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.email_message_segment') IS NOT NULL THEN
    ALTER POLICY sara_app_tenant_isolation ON public.email_message_segment
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.email_message_speaker_view') IS NOT NULL THEN
    ALTER POLICY sara_app_tenant_isolation ON public.email_message_speaker_view
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.email_open_thread_judgment') IS NOT NULL THEN
    ALTER POLICY sara_app_tenant_isolation ON public.email_open_thread_judgment
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

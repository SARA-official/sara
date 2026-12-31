SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO pg_catalog, public, pg_temp;

ALTER POLICY sara_app_tenant_isolation ON public.email_attachment_source
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

DO $s117$
BEGIN
  IF to_regclass('public.email_classification_correction') IS NOT NULL THEN
    ALTER POLICY sara_app_tenant_isolation ON public.email_classification_correction
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.email_classification_reason') IS NOT NULL THEN
    ALTER POLICY sara_app_tenant_isolation ON public.email_classification_reason
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.email_classification_rule') IS NOT NULL THEN
    ALTER POLICY sara_app_tenant_isolation ON public.email_classification_rule
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

ALTER POLICY sara_app_tenant_isolation ON public.email_contact_link
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

DO $s117$
BEGIN
  IF to_regclass('public.email_index_classification') IS NOT NULL THEN
    ALTER POLICY email_index_classification_worker_read ON public.email_index_classification
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (((current_setting('app.tenant_role'::text, true) = 'platform_worker'::text) AND app_is_platform_admin_role_v1()) OR ((current_setting('app.tenant_role'::text, true) = 'worker'::text) AND (NULLIF(current_setting('app.user_id'::text, true), ''::text) IS NULL) AND ((NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid = tenant_id)))));

    ALTER POLICY sara_app_owner_isolation ON public.email_index_classification
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid) AND (EXISTS ( SELECT 1
       FROM email_message owner_mail
      WHERE ((owner_mail.tenant_id = email_index_classification.tenant_id) AND (owner_mail.id = email_index_classification.email_message_id) AND (owner_mail.user_id = email_index_classification.user_id))))))
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid) AND (EXISTS ( SELECT 1
       FROM email_message owner_mail
      WHERE ((owner_mail.tenant_id = email_index_classification.tenant_id) AND (owner_mail.id = email_index_classification.email_message_id) AND (owner_mail.user_id = email_index_classification.user_id))))));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.email_index_release') IS NOT NULL THEN
    ALTER POLICY email_index_release_owner ON public.email_index_release
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid)))
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid) AND (EXISTS ( SELECT 1
       FROM email_message owner_mail
      WHERE ((owner_mail.tenant_id = email_index_release.tenant_id) AND (owner_mail.id = email_index_release.email_message_id) AND (owner_mail.user_id = email_index_release.user_id))))));

    ALTER POLICY email_index_release_worker_read ON public.email_index_release
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (((current_setting('app.tenant_role'::text, true) = 'platform_worker'::text) AND app_is_platform_admin_role_v1()) OR ((current_setting('app.tenant_role'::text, true) = 'worker'::text) AND (NULLIF(current_setting('app.user_id'::text, true), ''::text) IS NULL) AND ((NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid = tenant_id)))));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.email_index_release_day') IS NOT NULL THEN
    ALTER POLICY email_index_release_day_owner ON public.email_index_release_day
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid)))
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid)));
  END IF;
END;
$s117$;

ALTER POLICY sara_app_tenant_isolation ON public.email_lane_d_result
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

DO $s117$
BEGIN
  IF to_regclass('public.email_lane_e_result') IS NOT NULL THEN
    ALTER POLICY sara_app_tenant_isolation ON public.email_lane_e_result
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

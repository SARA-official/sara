SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO pg_catalog, public, pg_temp;

DO $s117$
BEGIN
  IF to_regclass('public.company_news_finding') IS NOT NULL THEN
    ALTER POLICY company_news_finding_sara_app_insert ON public.company_news_finding
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND ((source_kind = 'web'::text) OR ((source_kind = 'communication'::text) AND (source_user_profile_id IS NOT NULL) AND (source_account_id IS NOT NULL) AND (EXISTS ( SELECT 1
       FROM (user_profiles source_profile
         JOIN integration_account source_account ON (((source_account.tenant_id = source_profile.tenant_id) AND (source_account.user_id = source_profile.user_id))))
      WHERE ((source_profile.tenant_id = company_news_finding.tenant_id) AND (source_profile.id = company_news_finding.source_user_profile_id) AND (source_profile.user_id = app_current_user_id()) AND (source_account.id = company_news_finding.source_account_id) AND (source_account.status = 'active'::text))))))));

    ALTER POLICY company_news_finding_sara_app_select ON public.company_news_finding
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND ((source_kind = 'web'::text) OR ((source_kind = 'communication'::text) AND (source_user_profile_id IS NOT NULL) AND (source_account_id IS NOT NULL) AND (EXISTS ( SELECT 1
       FROM (user_profiles source_profile
         JOIN integration_account source_account ON (((source_account.tenant_id = source_profile.tenant_id) AND (source_account.user_id = source_profile.user_id))))
      WHERE ((source_profile.tenant_id = company_news_finding.tenant_id) AND (source_profile.id = company_news_finding.source_user_profile_id) AND (source_profile.user_id = app_current_user_id()) AND (source_account.id = company_news_finding.source_account_id) AND (source_account.status = 'active'::text))))))));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.company_news_finding_disposition') IS NOT NULL THEN
    ALTER POLICY company_news_finding_disposition_sara_app_tenant ON public.company_news_finding_disposition
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (EXISTS ( SELECT 1
       FROM user_profiles profile
      WHERE ((profile.tenant_id = company_news_finding_disposition.tenant_id) AND (profile.id = company_news_finding_disposition.user_profile_id) AND (profile.user_id = app_current_user_id()))))))
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (EXISTS ( SELECT 1
       FROM user_profiles profile
      WHERE ((profile.tenant_id = company_news_finding_disposition.tenant_id) AND (profile.id = company_news_finding_disposition.user_profile_id) AND (profile.user_id = app_current_user_id()))))));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.company_postal_address') IS NOT NULL THEN
    ALTER POLICY company_postal_address_sara_app_tenant ON public.company_postal_address
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.company_watch_rule') IS NOT NULL THEN
    ALTER POLICY company_watch_rule_sara_app_tenant ON public.company_watch_rule
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

ALTER POLICY sara_app_tenant_isolation ON public.contact
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.contact_bulk_job
  USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())))
  WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())));

ALTER POLICY sara_app_tenant_isolation ON public.contact_bulk_outcome
  USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (EXISTS ( SELECT 1
   FROM contact_bulk_job j
  WHERE ((j.tenant_id = contact_bulk_outcome.tenant_id) AND (j.id = contact_bulk_outcome.job_id) AND (j.user_id = app_current_user_id()))))))
  WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (EXISTS ( SELECT 1
   FROM contact_bulk_job j
  WHERE ((j.tenant_id = contact_bulk_outcome.tenant_id) AND (j.id = contact_bulk_outcome.job_id) AND (j.user_id = app_current_user_id()))))));

ALTER POLICY sara_app_tenant_isolation ON public.contact_candidate
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.contact_candidate_decision
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.contact_candidate_import_job
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

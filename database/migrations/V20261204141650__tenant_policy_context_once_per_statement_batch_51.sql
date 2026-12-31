SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO pg_catalog, public, pg_temp;

ALTER POLICY sara_app_tenant_isolation ON public.prepared_email_coverage_state
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

DO $s117$
BEGIN
  IF to_regclass('public.prepared_email_paid_result') IS NOT NULL THEN
    ALTER POLICY prepared_email_paid_result_append ON public.prepared_email_paid_result
      WITH CHECK (((tenant_id = app_current_tenant_id()) AND (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (EXISTS ( SELECT 1
       FROM prepared_job j
      WHERE ((j.tenant_id = prepared_email_paid_result.tenant_id) AND (j.id = prepared_email_paid_result.prepared_job_id) AND (j.object_ref_id = prepared_email_paid_result.source_ref_id) AND (j.source_hash = prepared_email_paid_result.source_hash) AND (j.source_version = prepared_email_paid_result.source_version) AND (j.processing_revision = prepared_email_paid_result.processing_revision)))) AND (EXISTS ( SELECT 1
       FROM ai_provider_attempt a
      WHERE ((a.tenant_id = prepared_email_paid_result.tenant_id) AND (a.id = prepared_email_paid_result.provider_attempt_id) AND (a.job_id = (prepared_email_paid_result.prepared_job_id)::text))))));

    ALTER POLICY prepared_email_paid_result_consume ON public.prepared_email_paid_result
      USING (((tenant_id = app_current_tenant_id()) AND (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id())))))
      WITH CHECK (((tenant_id = app_current_tenant_id()) AND (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id())))));

    ALTER POLICY prepared_email_paid_result_read ON public.prepared_email_paid_result
      USING (((tenant_id = app_current_tenant_id()) AND (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id())))));
  END IF;
END;
$s117$;

ALTER POLICY sara_app_tenant_isolation ON public.prepared_feed_item
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_item_user_state
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_job
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

DO $s117$
BEGIN
  IF to_regclass('public.prepared_job_archive') IS NOT NULL THEN
    ALTER POLICY sara_app_tenant_isolation ON public.prepared_job_archive
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

ALTER POLICY sara_app_tenant_isolation ON public.prepared_memory_candidate
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_metadata_prompt_eval_run
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_metadata_prompt_fixture
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.prepared_metadata_prompt_revision
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

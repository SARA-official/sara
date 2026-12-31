SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO pg_catalog, public, pg_temp;

ALTER POLICY sara_app_tenant_isolation ON public.learning_event
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

DO $s117$
BEGIN
  IF to_regclass('public.mail_inquiry_proposal') IS NOT NULL THEN
    ALTER POLICY sara_app_tenant_isolation ON public.mail_inquiry_proposal
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())))
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())));
  END IF;
END;
$s117$;

ALTER POLICY sara_app_tenant_isolation ON public.mailbox_identity_profile
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.memory_firewall_job
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

DO $s117$
BEGIN
  IF to_regclass('public.memory_inspection_object_cache') IS NOT NULL THEN
    ALTER POLICY memory_inspection_object_cache_actor ON public.memory_inspection_object_cache
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())))
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())));

    ALTER POLICY memory_inspection_object_cache_source_trigger ON public.memory_inspection_object_cache
      USING (((pg_trigger_depth() > 0) AND (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id())))))
      WITH CHECK (((pg_trigger_depth() > 0) AND (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id())))));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.memory_inspection_object_dirty') IS NOT NULL THEN
    ALTER POLICY memory_inspection_object_dirty_actor ON public.memory_inspection_object_dirty
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())))
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())));

    ALTER POLICY memory_inspection_object_dirty_source_trigger ON public.memory_inspection_object_dirty
      WITH CHECK (((pg_trigger_depth() > 0) AND (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id())))));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.memory_inspection_overview_cache') IS NOT NULL THEN
    ALTER POLICY memory_inspection_overview_cache_actor ON public.memory_inspection_overview_cache
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())))
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())));

    ALTER POLICY memory_inspection_overview_cache_source_trigger ON public.memory_inspection_overview_cache
      USING (((pg_trigger_depth() > 0) AND (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id())))))
      WITH CHECK (((pg_trigger_depth() > 0) AND (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id())))));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.memory_inspection_overview_dirty') IS NOT NULL THEN
    ALTER POLICY memory_inspection_overview_dirty_actor ON public.memory_inspection_overview_dirty
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())))
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())));

    ALTER POLICY memory_inspection_overview_dirty_source_trigger ON public.memory_inspection_overview_dirty
      WITH CHECK (((pg_trigger_depth() > 0) AND (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id())))));
  END IF;
END;
$s117$;

ALTER POLICY sara_app_tenant_isolation ON public.metric_registry
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

DO $s117$
BEGIN
  IF to_regclass('public.model_capability_observation') IS NOT NULL THEN
    ALTER POLICY model_capability_observation_tenant ON public.model_capability_observation
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

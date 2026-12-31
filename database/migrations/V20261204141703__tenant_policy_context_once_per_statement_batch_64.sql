SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO pg_catalog, public, pg_temp;

DO $s117$
BEGIN
  IF to_regclass('public.work_capture_attachment_grant') IS NOT NULL THEN
    ALTER POLICY capture_attachment_definer_v1 ON public.work_capture_attachment_grant
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

    ALTER POLICY capture_attachment_owner_insert_v1 ON public.work_capture_attachment_grant
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (owner_user_id = app_current_user_id())));

    ALTER POLICY capture_attachment_owner_revoke_v1 ON public.work_capture_attachment_grant
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (owner_user_id = app_current_user_id())))
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (owner_user_id = app_current_user_id())));

    ALTER POLICY capture_attachment_owner_select_v1 ON public.work_capture_attachment_grant
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND ((owner_user_id = app_current_user_id()) OR ((recipient_user_id = app_current_user_id()) AND (revoked_at IS NULL)))));
  END IF;
END;
$s117$;

ALTER POLICY sara_app_tenant_isolation ON public.workflow_result_artifact
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.workplanner_event
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.workplanner_node
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.workplanner_run
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

DO $s117$
BEGIN
  IF to_regclass('public.youtube_analysis_piece') IS NOT NULL THEN
    ALTER POLICY sara_app_tenant_isolation ON public.youtube_analysis_piece
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.youtube_batch') IS NOT NULL THEN
    ALTER POLICY sara_app_tenant_isolation ON public.youtube_batch
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.youtube_batch_item') IS NOT NULL THEN
    ALTER POLICY sara_app_tenant_isolation ON public.youtube_batch_item
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.youtube_source_revision') IS NOT NULL THEN
    ALTER POLICY sara_app_tenant_isolation ON public.youtube_source_revision
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

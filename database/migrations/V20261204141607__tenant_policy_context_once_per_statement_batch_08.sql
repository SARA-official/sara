SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO pg_catalog, public, pg_temp;

ALTER POLICY sara_app_indirect_tenant_isolation ON public.asset_entity_links
  USING ((EXISTS ( SELECT 1
   FROM assets parent
  WHERE ((parent.id = asset_entity_links.asset_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM assets parent
  WHERE ((parent.id = asset_entity_links.asset_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.asset_folder_map
  USING ((EXISTS ( SELECT 1
   FROM (assets a
     JOIN asset_folders f ON ((f.id = asset_folder_map.folder_id)))
  WHERE ((a.id = asset_folder_map.asset_id) AND (a.tenant_id = f.tenant_id) AND (a.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR a.tenant_id = (SELECT public.app_current_tenant_id())))))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM (assets a
     JOIN asset_folders f ON ((f.id = asset_folder_map.folder_id)))
  WHERE ((a.id = asset_folder_map.asset_id) AND (a.tenant_id = f.tenant_id) AND (a.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR a.tenant_id = (SELECT public.app_current_tenant_id())))))));

ALTER POLICY sara_app_tenant_isolation ON public.asset_folders
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.asset_processing_jobs
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

DO $s117$
BEGIN
  IF to_regclass('public.asset_processing_jobs_archive') IS NOT NULL THEN
    ALTER POLICY asset_processing_jobs_archive_sara_app_select ON public.asset_processing_jobs_archive
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

ALTER POLICY sara_app_indirect_tenant_isolation ON public.asset_sources
  USING ((EXISTS ( SELECT 1
   FROM assets parent
  WHERE ((parent.id = asset_sources.asset_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM assets parent
  WHERE ((parent.id = asset_sources.asset_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.asset_tag_map
  USING ((EXISTS ( SELECT 1
   FROM (assets a
     JOIN asset_tags t ON ((t.id = asset_tag_map.tag_id)))
  WHERE ((a.id = asset_tag_map.asset_id) AND (a.tenant_id = t.tenant_id) AND (a.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR a.tenant_id = (SELECT public.app_current_tenant_id())))))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM (assets a
     JOIN asset_tags t ON ((t.id = asset_tag_map.tag_id)))
  WHERE ((a.id = asset_tag_map.asset_id) AND (a.tenant_id = t.tenant_id) AND (a.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR a.tenant_id = (SELECT public.app_current_tenant_id())))))));

ALTER POLICY sara_app_tenant_isolation ON public.asset_tags
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.asset_text
  USING ((EXISTS ( SELECT 1
   FROM (asset_versions version
     JOIN assets parent ON ((parent.id = version.asset_id)))
  WHERE ((version.id = asset_text.asset_version_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM (asset_versions version
     JOIN assets parent ON ((parent.id = version.asset_id)))
  WHERE ((version.id = asset_text.asset_version_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))));

ALTER POLICY sara_app_tenant_isolation ON public.asset_text_extraction_attempt
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO pg_catalog, public, pg_temp;

ALTER POLICY sara_app_tenant_isolation ON public.ai_suggestion
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.ai_tool_call_trace
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.artifact_instance
  USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (owner_user_id = app_current_user_id())))
  WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (owner_user_id = app_current_user_id())));

ALTER POLICY sara_app_tenant_isolation ON public.artifact_output
  USING ((EXISTS ( SELECT 1
   FROM (artifact_revision parent_revision
     JOIN artifact_instance parent_instance ON (((parent_instance.tenant_id = parent_revision.tenant_id) AND (parent_instance.id = parent_revision.artifact_id))))
  WHERE ((parent_revision.tenant_id = artifact_output.tenant_id) AND (parent_revision.id = artifact_output.revision_id) AND (parent_instance.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent_instance.tenant_id = (SELECT public.app_current_tenant_id()))) AND (parent_instance.owner_user_id = app_current_user_id())))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM (artifact_revision parent_revision
     JOIN artifact_instance parent_instance ON (((parent_instance.tenant_id = parent_revision.tenant_id) AND (parent_instance.id = parent_revision.artifact_id))))
  WHERE ((parent_revision.tenant_id = artifact_output.tenant_id) AND (parent_revision.id = artifact_output.revision_id) AND (parent_instance.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent_instance.tenant_id = (SELECT public.app_current_tenant_id()))) AND (parent_instance.owner_user_id = app_current_user_id())))));

ALTER POLICY sara_app_tenant_isolation ON public.artifact_relation
  USING ((((from_kind <> 'artifact_revision'::text) OR (EXISTS ( SELECT 1
   FROM (artifact_revision anchor_revision
     JOIN artifact_instance anchor_instance ON (((anchor_instance.tenant_id = anchor_revision.tenant_id) AND (anchor_instance.id = anchor_revision.artifact_id))))
  WHERE ((anchor_revision.tenant_id = artifact_relation.tenant_id) AND (anchor_revision.id = artifact_relation.from_id) AND (anchor_instance.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR anchor_instance.tenant_id = (SELECT public.app_current_tenant_id()))) AND (anchor_instance.owner_user_id = app_current_user_id()))))) AND ((to_kind <> 'artifact_revision'::text) OR (EXISTS ( SELECT 1
   FROM (artifact_revision anchor_revision
     JOIN artifact_instance anchor_instance ON (((anchor_instance.tenant_id = anchor_revision.tenant_id) AND (anchor_instance.id = anchor_revision.artifact_id))))
  WHERE ((anchor_revision.tenant_id = artifact_relation.tenant_id) AND (anchor_revision.id = artifact_relation.to_id) AND (anchor_instance.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR anchor_instance.tenant_id = (SELECT public.app_current_tenant_id()))) AND (anchor_instance.owner_user_id = app_current_user_id())))))))
  WITH CHECK ((((from_kind <> 'artifact_revision'::text) OR (EXISTS ( SELECT 1
   FROM (artifact_revision anchor_revision
     JOIN artifact_instance anchor_instance ON (((anchor_instance.tenant_id = anchor_revision.tenant_id) AND (anchor_instance.id = anchor_revision.artifact_id))))
  WHERE ((anchor_revision.tenant_id = artifact_relation.tenant_id) AND (anchor_revision.id = artifact_relation.from_id) AND (anchor_instance.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR anchor_instance.tenant_id = (SELECT public.app_current_tenant_id()))) AND (anchor_instance.owner_user_id = app_current_user_id()))))) AND ((to_kind <> 'artifact_revision'::text) OR (EXISTS ( SELECT 1
   FROM (artifact_revision anchor_revision
     JOIN artifact_instance anchor_instance ON (((anchor_instance.tenant_id = anchor_revision.tenant_id) AND (anchor_instance.id = anchor_revision.artifact_id))))
  WHERE ((anchor_revision.tenant_id = artifact_relation.tenant_id) AND (anchor_revision.id = artifact_relation.to_id) AND (anchor_instance.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR anchor_instance.tenant_id = (SELECT public.app_current_tenant_id()))) AND (anchor_instance.owner_user_id = app_current_user_id())))))));

ALTER POLICY sara_app_tenant_isolation ON public.artifact_render_operation
  USING ((EXISTS ( SELECT 1
   FROM artifact_instance parent_instance
  WHERE ((parent_instance.tenant_id = artifact_render_operation.tenant_id) AND (parent_instance.id = artifact_render_operation.artifact_id) AND (parent_instance.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent_instance.tenant_id = (SELECT public.app_current_tenant_id()))) AND (parent_instance.owner_user_id = app_current_user_id())))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM artifact_instance parent_instance
  WHERE ((parent_instance.tenant_id = artifact_render_operation.tenant_id) AND (parent_instance.id = artifact_render_operation.artifact_id) AND (parent_instance.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent_instance.tenant_id = (SELECT public.app_current_tenant_id()))) AND (parent_instance.owner_user_id = app_current_user_id())))));

ALTER POLICY sara_app_tenant_isolation ON public.artifact_revision
  USING ((EXISTS ( SELECT 1
   FROM artifact_instance parent_instance
  WHERE ((parent_instance.tenant_id = artifact_revision.tenant_id) AND (parent_instance.id = artifact_revision.artifact_id) AND (parent_instance.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent_instance.tenant_id = (SELECT public.app_current_tenant_id()))) AND (parent_instance.owner_user_id = app_current_user_id())))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM artifact_instance parent_instance
  WHERE ((parent_instance.tenant_id = artifact_revision.tenant_id) AND (parent_instance.id = artifact_revision.artifact_id) AND (parent_instance.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent_instance.tenant_id = (SELECT public.app_current_tenant_id()))) AND (parent_instance.owner_user_id = app_current_user_id())))));

DO $s117$
BEGIN
  IF to_regclass('public.artifact_template') IS NOT NULL THEN
    ALTER POLICY sara_app_tenant_isolation ON public.artifact_template
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

ALTER POLICY sara_app_tenant_isolation ON public.asset_audit_log
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.asset_derivatives
  USING ((EXISTS ( SELECT 1
   FROM (asset_versions version
     JOIN assets parent ON ((parent.id = version.asset_id)))
  WHERE ((version.id = asset_derivatives.asset_version_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM (asset_versions version
     JOIN assets parent ON ((parent.id = version.asset_id)))
  WHERE ((version.id = asset_derivatives.asset_version_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))));

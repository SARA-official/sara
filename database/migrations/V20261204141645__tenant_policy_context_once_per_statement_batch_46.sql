SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO pg_catalog, public, pg_temp;

DO $s117$
BEGIN
  IF to_regclass('public.interaction_event_y2028m10') IS NOT NULL THEN
    ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2028m10
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.interaction_event_y2028m11') IS NOT NULL THEN
    ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2028m11
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.interaction_event_y2028m12') IS NOT NULL THEN
    ALTER POLICY sara_app_tenant_isolation ON public.interaction_event_y2028m12
      USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
      WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));
  END IF;
END;
$s117$;

ALTER POLICY sara_app_indirect_tenant_isolation ON public.interaction_participant
  USING ((EXISTS ( SELECT 1
   FROM (interaction parent
     JOIN contact other ON ((other.tenant_id = parent.tenant_id)))
  WHERE ((parent.id = interaction_participant.interaction_id) AND (other.id = interaction_participant.person_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM (interaction parent
     JOIN contact other ON ((other.tenant_id = parent.tenant_id)))
  WHERE ((parent.id = interaction_participant.interaction_id) AND (other.id = interaction_participant.person_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))));

ALTER POLICY sara_app_tenant_isolation ON public.interaction_session
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.knowledge_fragment
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.knowledge_recipe
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.knowledge_source_recipe
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

DO $s117$
BEGIN
  IF to_regclass('public.lagebild_hint_judgment') IS NOT NULL THEN
    ALTER POLICY lagebild_hint_judgment_read ON public.lagebild_hint_judgment
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND ((user_id = app_current_user_id()) OR (app_current_tenant_role() = 'worker'::text) OR ((app_current_tenant_role() = 'platform_worker'::text) AND app_is_platform_admin()))));

    ALTER POLICY lagebild_hint_judgment_update ON public.lagebild_hint_judgment
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())))
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())));

    ALTER POLICY lagebild_hint_judgment_write ON public.lagebild_hint_judgment
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())));
  END IF;
END;
$s117$;

DO $s117$
BEGIN
  IF to_regclass('public.lagebild_section') IS NOT NULL THEN
    ALTER POLICY lagebild_section_insert_v1 ON public.lagebild_section
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())));

    ALTER POLICY lagebild_section_select_v1 ON public.lagebild_section
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND ((user_id = app_current_user_id()) OR (app_current_tenant_role() = 'worker'::text) OR ((app_current_tenant_role() = 'platform_worker'::text) AND app_is_platform_admin()))));

    ALTER POLICY lagebild_section_trigger_v1 ON public.lagebild_section
      USING (((pg_trigger_depth() > 0) AND (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id())))))
      WITH CHECK (((pg_trigger_depth() > 0) AND (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id())))));

    ALTER POLICY lagebild_section_update_v1 ON public.lagebild_section
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())))
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (user_id = app_current_user_id())));
  END IF;
END;
$s117$;

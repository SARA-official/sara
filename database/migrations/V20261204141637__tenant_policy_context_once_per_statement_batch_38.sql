SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO pg_catalog, public, pg_temp;

ALTER POLICY sara_app_indirect_tenant_isolation ON public.initiative_goal_current
  USING ((EXISTS ( SELECT 1
   FROM initiative_goal parent
  WHERE ((parent.id = initiative_goal_current.goal_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM initiative_goal parent
  WHERE ((parent.id = initiative_goal_current.goal_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.initiative_stakeholder
  USING ((EXISTS ( SELECT 1
   FROM initiative parent
  WHERE ((parent.id = initiative_stakeholder.initiative_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id()))) AND ((initiative_stakeholder.person_id IS NULL) OR (EXISTS ( SELECT 1
           FROM contact member
          WHERE ((member.id = initiative_stakeholder.person_id) AND (member.tenant_id = parent.tenant_id))))) AND ((initiative_stakeholder.agent_id IS NULL) OR (EXISTS ( SELECT 1
           FROM agent member
          WHERE ((member.id = initiative_stakeholder.agent_id) AND (member.tenant_id = parent.tenant_id)))))))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM initiative parent
  WHERE ((parent.id = initiative_stakeholder.initiative_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id()))) AND ((initiative_stakeholder.person_id IS NULL) OR (EXISTS ( SELECT 1
           FROM contact member
          WHERE ((member.id = initiative_stakeholder.person_id) AND (member.tenant_id = parent.tenant_id))))) AND ((initiative_stakeholder.agent_id IS NULL) OR (EXISTS ( SELECT 1
           FROM agent member
          WHERE ((member.id = initiative_stakeholder.agent_id) AND (member.tenant_id = parent.tenant_id)))))))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.initiative_tag
  USING ((EXISTS ( SELECT 1
   FROM (initiative parent
     JOIN tag other ON ((other.tenant_id = parent.tenant_id)))
  WHERE ((parent.id = initiative_tag.initiative_id) AND (other.id = initiative_tag.tag_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM (initiative parent
     JOIN tag other ON ((other.tenant_id = parent.tenant_id)))
  WHERE ((parent.id = initiative_tag.initiative_id) AND (other.id = initiative_tag.tag_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))));

ALTER POLICY sara_app_tenant_isolation ON public.integration_account
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.integration_connect_intent
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_indirect_tenant_isolation ON public.integration_secret
  USING ((EXISTS ( SELECT 1
   FROM integration_account parent
  WHERE ((parent.id = integration_secret.integration_account_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))))
  WITH CHECK ((EXISTS ( SELECT 1
   FROM integration_account parent
  WHERE ((parent.id = integration_secret.integration_account_id) AND (parent.tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR parent.tenant_id = (SELECT public.app_current_tenant_id())))))));

ALTER POLICY sara_app_tenant_isolation ON public.integration_sync_profile
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.integration_telegram_chat_map
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.integration_telegram_updates
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.integration_telegram_verified_contact
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

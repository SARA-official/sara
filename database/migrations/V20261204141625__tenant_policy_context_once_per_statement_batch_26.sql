SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO pg_catalog, public, pg_temp;

ALTER POLICY sara_app_tenant_isolation ON public.contact_group_membership
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.contact_hats
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.contact_label
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.contact_label_membership
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.contact_lifecycle_suppression
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.contact_lifecycle_tombstone
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.contact_merge_operation
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

ALTER POLICY sara_app_tenant_isolation ON public.contact_merge_redirect
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

DO $s117$
BEGIN
  IF to_regclass('public.contact_overview_projection') IS NOT NULL THEN
    ALTER POLICY contact_overview_projection_cold_insert_v1 ON public.contact_overview_projection
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (app_current_tenant_role() <> 'worker'::text) AND (principal_id = app_current_user_id()) AND (EXISTS ( SELECT 1
       FROM contact person
      WHERE ((person.id = contact_overview_projection.contact_id) AND (person.tenant_id = contact_overview_projection.tenant_id) AND (person.deleted_at IS NULL)))) AND (account_ids = '{}'::uuid[]) AND (addresses = '{}'::text[]) AND (scope_json IS NULL) AND (attention_json IS NULL) AND (traffic_json IS NULL) AND (state = 'pending'::text) AND (revision = 1) AND (scheduled_revision = 0) AND (generated_at IS NULL) AND (next_refresh_at IS NULL) AND (error_code IS NULL)));

    ALTER POLICY contact_overview_projection_select_v1 ON public.contact_overview_projection
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND (EXISTS ( SELECT 1
       FROM contact person
      WHERE ((person.id = contact_overview_projection.contact_id) AND (person.tenant_id = contact_overview_projection.tenant_id) AND (person.deleted_at IS NULL)))) AND ((app_current_tenant_role() = 'worker'::text) OR ((app_current_tenant_role() = 'platform_worker'::text) AND app_is_platform_admin()) OR ((principal_id = app_current_user_id()) AND (NOT (EXISTS ( SELECT 1
       FROM unnest(contact_overview_projection.account_ids) stored(account_id)
      WHERE (NOT (EXISTS ( SELECT 1
               FROM integration_account account
              WHERE ((account.id = stored.account_id) AND (account.tenant_id = contact_overview_projection.tenant_id) AND (account.user_id = contact_overview_projection.principal_id) AND (account.status = 'active'::text) AND (account.provider = ANY (ARRAY['google'::text, 'microsoft'::text, 'imap'::text])))))))))))));

    ALTER POLICY contact_overview_projection_trigger_select_v1 ON public.contact_overview_projection
      USING (((pg_trigger_depth() > 0) AND (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id())))));

    ALTER POLICY contact_overview_projection_trigger_update_v1 ON public.contact_overview_projection
      USING (((pg_trigger_depth() > 0) AND (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id())))))
      WITH CHECK (((pg_trigger_depth() > 0) AND (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id())))));

    ALTER POLICY contact_overview_projection_worker_update_v1 ON public.contact_overview_projection
      USING (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND ((app_current_tenant_role() = 'worker'::text) OR ((app_current_tenant_role() = 'platform_worker'::text) AND app_is_platform_admin()))))
      WITH CHECK (((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) AND ((app_current_tenant_role() = 'worker'::text) OR ((app_current_tenant_role() = 'platform_worker'::text) AND app_is_platform_admin())) AND (EXISTS ( SELECT 1
       FROM contact person
      WHERE ((person.id = contact_overview_projection.contact_id) AND (person.tenant_id = contact_overview_projection.tenant_id) AND (person.deleted_at IS NULL))))));
  END IF;
END;
$s117$;

ALTER POLICY sara_app_tenant_isolation ON public.contact_point
  USING ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))))
  WITH CHECK ((tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))));

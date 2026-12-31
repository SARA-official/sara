/**
 * DB isolation hardening v1.
 *
 * Adds tenant-aware DB session helpers, creates a least-privileged app role,
 * removes direct anon/auth table access, and forces RLS on tenant/user scoped
 * public tables. This migration intentionally does not rewrite row timestamps.
 */

export const up = `
DO $role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sara_app') THEN
    CREATE ROLE sara_app LOGIN;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sara_migration_admin') THEN
    CREATE ROLE sara_migration_admin NOLOGIN;
  END IF;
END
$role$;

GRANT CONNECT ON DATABASE postgres TO sara_app;
GRANT sara_app TO postgres;
GRANT USAGE ON SCHEMA public TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO sara_app;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO sara_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO sara_app;

ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO sara_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO sara_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO sara_app;

CREATE OR REPLACE FUNCTION public.app_current_tenant_id()
RETURNS UUID
LANGUAGE SQL
STABLE
AS $function$
  SELECT NULLIF(current_setting('app.tenant_id', true), '')::UUID
$function$;

CREATE OR REPLACE FUNCTION public.app_current_user_id()
RETURNS UUID
LANGUAGE SQL
STABLE
AS $function$
  SELECT NULLIF(current_setting('app.user_id', true), '')::UUID
$function$;

CREATE OR REPLACE FUNCTION public.app_current_tenant_role()
RETURNS TEXT
LANGUAGE SQL
STABLE
AS $function$
  SELECT NULLIF(current_setting('app.tenant_role', true), '')
$function$;

CREATE OR REPLACE FUNCTION public.app_is_platform_admin()
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
AS $function$
  SELECT lower(coalesce(current_setting('app.is_platform_admin', true), 'false')) IN ('1', 'true', 'yes', 'on')
$function$;

CREATE OR REPLACE FUNCTION public.app_can_access_tenant(target_tenant_id UUID)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
AS $function$
  SELECT
    target_tenant_id IS NOT NULL
    AND (
      public.app_is_platform_admin()
      OR public.app_current_tenant_id() = target_tenant_id
    )
$function$;

GRANT EXECUTE ON FUNCTION public.app_current_tenant_id() TO sara_app;
GRANT EXECUTE ON FUNCTION public.app_current_user_id() TO sara_app;
GRANT EXECUTE ON FUNCTION public.app_current_tenant_role() TO sara_app;
GRANT EXECUTE ON FUNCTION public.app_is_platform_admin() TO sara_app;
GRANT EXECUTE ON FUNCTION public.app_can_access_tenant(UUID) TO sara_app;

REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM anon;
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM authenticated;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM anon;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM authenticated;

DO $views$
DECLARE
  target_view REGCLASS;
BEGIN
  FOR target_view IN
    SELECT c.oid::REGCLASS
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind = 'v'
    ORDER BY c.oid::REGCLASS::TEXT
  LOOP
    EXECUTE format('ALTER VIEW %s SET (security_invoker = true)', target_view);
  END LOOP;
END
$views$;

DO $tenant_tables$
DECLARE
  target_table REGCLASS;
BEGIN
  FOR target_table IN
    SELECT c.oid::REGCLASS
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN information_schema.columns col
      ON col.table_schema = n.nspname
     AND col.table_name = c.relname
     AND col.column_name = 'tenant_id'
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
    ORDER BY c.oid::REGCLASS::TEXT
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', target_table);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', target_table);

    EXECUTE format('DROP POLICY IF EXISTS sara_app_tenant_isolation ON %s', target_table);
    EXECUTE format(
      'CREATE POLICY sara_app_tenant_isolation ON %s FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id)) WITH CHECK (public.app_can_access_tenant(tenant_id))',
      target_table
    );
  END LOOP;
END
$tenant_tables$;

DO $tool_catalog$
DECLARE
  target_table REGCLASS := to_regclass('public.tool_catalog');
BEGIN
  IF target_table IS NOT NULL THEN
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', target_table);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', target_table);

    EXECUTE format('DROP POLICY IF EXISTS sara_app_tenant_isolation ON %s', target_table);
    EXECUTE format('DROP POLICY IF EXISTS sara_app_tool_catalog_select ON %s', target_table);
    EXECUTE format('DROP POLICY IF EXISTS sara_app_tool_catalog_insert ON %s', target_table);
    EXECUTE format('DROP POLICY IF EXISTS sara_app_tool_catalog_update ON %s', target_table);
    EXECUTE format('DROP POLICY IF EXISTS sara_app_tool_catalog_delete ON %s', target_table);

    EXECUTE format(
      'CREATE POLICY sara_app_tool_catalog_select ON %s FOR SELECT TO sara_app USING (public.app_can_access_tenant(tenant_id) OR (tenant_id IS NULL AND owner_scope = ''system_global''))',
      target_table
    );
    EXECUTE format(
      'CREATE POLICY sara_app_tool_catalog_insert ON %s FOR INSERT TO sara_app WITH CHECK (public.app_can_access_tenant(tenant_id) OR (public.app_is_platform_admin() AND tenant_id IS NULL AND owner_scope = ''system_global''))',
      target_table
    );
    EXECUTE format(
      'CREATE POLICY sara_app_tool_catalog_update ON %s FOR UPDATE TO sara_app USING (public.app_can_access_tenant(tenant_id) OR (public.app_is_platform_admin() AND tenant_id IS NULL AND owner_scope = ''system_global'')) WITH CHECK (public.app_can_access_tenant(tenant_id) OR (public.app_is_platform_admin() AND tenant_id IS NULL AND owner_scope = ''system_global''))',
      target_table
    );
    EXECUTE format(
      'CREATE POLICY sara_app_tool_catalog_delete ON %s FOR DELETE TO sara_app USING (public.app_can_access_tenant(tenant_id) OR (public.app_is_platform_admin() AND tenant_id IS NULL AND owner_scope = ''system_global''))',
      target_table
    );
  END IF;
END
$tool_catalog$;

DO $auth_bootstrap$
BEGIN
  IF to_regclass('public.user_roles') IS NOT NULL THEN
    DROP POLICY IF EXISTS sara_app_membership_select ON public.user_roles;
    CREATE POLICY sara_app_membership_select ON public.user_roles
      FOR SELECT TO sara_app
      USING (
        public.app_current_user_id() = user_id
        OR public.app_can_access_tenant(tenant_id)
      );
  END IF;

  IF to_regclass('public.user_profiles') IS NOT NULL THEN
    DROP POLICY IF EXISTS sara_app_membership_select ON public.user_profiles;
    CREATE POLICY sara_app_membership_select ON public.user_profiles
      FOR SELECT TO sara_app
      USING (
        public.app_current_user_id() = user_id
        OR public.app_can_access_tenant(tenant_id)
      );
  END IF;

  IF to_regclass('public.tenant') IS NOT NULL THEN
    ALTER TABLE public.tenant ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.tenant FORCE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS sara_app_tenant_select ON public.tenant;
    DROP POLICY IF EXISTS sara_app_tenant_insert ON public.tenant;
    DROP POLICY IF EXISTS sara_app_tenant_update ON public.tenant;
    DROP POLICY IF EXISTS sara_app_tenant_delete ON public.tenant;

    CREATE POLICY sara_app_tenant_select ON public.tenant
      FOR SELECT TO sara_app
      USING (
        public.app_is_platform_admin()
        OR EXISTS (
          SELECT 1
          FROM public.platform_admins pa
          WHERE pa.user_id = public.app_current_user_id()
        )
        OR EXISTS (
          SELECT 1
          FROM public.user_roles ur
          WHERE ur.tenant_id = tenant.id
            AND ur.user_id = public.app_current_user_id()
        )
        OR EXISTS (
          SELECT 1
          FROM public.user_profiles up
          WHERE up.tenant_id = tenant.id
            AND up.user_id = public.app_current_user_id()
        )
      );

    CREATE POLICY sara_app_tenant_insert ON public.tenant
      FOR INSERT TO sara_app
      WITH CHECK (public.app_is_platform_admin());
    CREATE POLICY sara_app_tenant_update ON public.tenant
      FOR UPDATE TO sara_app
      USING (public.app_is_platform_admin())
      WITH CHECK (public.app_is_platform_admin());
    CREATE POLICY sara_app_tenant_delete ON public.tenant
      FOR DELETE TO sara_app
      USING (public.app_is_platform_admin());
  END IF;
END
$auth_bootstrap$;

DO $user_tables$
DECLARE
  target_table REGCLASS;
BEGIN
  FOR target_table IN
    SELECT c.oid::REGCLASS
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN information_schema.columns user_col
      ON user_col.table_schema = n.nspname
     AND user_col.table_name = c.relname
     AND user_col.column_name = 'user_id'
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND NOT EXISTS (
        SELECT 1
        FROM information_schema.columns tenant_col
        WHERE tenant_col.table_schema = n.nspname
          AND tenant_col.table_name = c.relname
          AND tenant_col.column_name = 'tenant_id'
      )
    ORDER BY c.oid::REGCLASS::TEXT
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', target_table);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', target_table);

    EXECUTE format('DROP POLICY IF EXISTS sara_app_user_isolation ON %s', target_table);
    EXECUTE format(
      'CREATE POLICY sara_app_user_isolation ON %s FOR ALL TO sara_app USING (public.app_is_platform_admin() OR public.app_current_user_id() = user_id) WITH CHECK (public.app_is_platform_admin() OR public.app_current_user_id() = user_id)',
      target_table
    );
  END LOOP;
END
$user_tables$;

DO $owner_tables$
DECLARE
  target_table REGCLASS;
BEGIN
  FOR target_table IN
    SELECT c.oid::REGCLASS
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN information_schema.columns owner_col
      ON owner_col.table_schema = n.nspname
     AND owner_col.table_name = c.relname
     AND owner_col.column_name = 'owner_user_id'
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND NOT EXISTS (
        SELECT 1
        FROM information_schema.columns tenant_col
        WHERE tenant_col.table_schema = n.nspname
          AND tenant_col.table_name = c.relname
          AND tenant_col.column_name = 'tenant_id'
      )
      AND NOT EXISTS (
        SELECT 1
        FROM information_schema.columns user_col
        WHERE user_col.table_schema = n.nspname
          AND user_col.table_name = c.relname
          AND user_col.column_name = 'user_id'
      )
    ORDER BY c.oid::REGCLASS::TEXT
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', target_table);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', target_table);

    EXECUTE format('DROP POLICY IF EXISTS sara_app_owner_isolation ON %s', target_table);
    EXECUTE format(
      'CREATE POLICY sara_app_owner_isolation ON %s FOR ALL TO sara_app USING (public.app_is_platform_admin() OR public.app_current_user_id() = owner_user_id) WITH CHECK (public.app_is_platform_admin() OR public.app_current_user_id() = owner_user_id)',
      target_table
    );
  END LOOP;
END
$owner_tables$;

DO $sensitive_globals$
DECLARE
  target_table_name TEXT;
  target_table REGCLASS;
BEGIN
  FOREACH target_table_name IN ARRAY ARRAY[
    'integration_oauth_client_config',
    'object_field_definition',
    'object_schema_profile',
    'context_pack_recipe',
    'relationship_type_definition',
    'object_enrichment_recipe'
  ]
  LOOP
    target_table := to_regclass('public.' || target_table_name);
    IF target_table IS NULL THEN
      CONTINUE;
    END IF;

    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', target_table);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', target_table);

    EXECUTE format('DROP POLICY IF EXISTS sara_app_sensitive_global_select ON %s', target_table);
    EXECUTE format('DROP POLICY IF EXISTS sara_app_sensitive_global_insert ON %s', target_table);
    EXECUTE format('DROP POLICY IF EXISTS sara_app_sensitive_global_update ON %s', target_table);
    EXECUTE format('DROP POLICY IF EXISTS sara_app_sensitive_global_delete ON %s', target_table);

    EXECUTE format(
      'CREATE POLICY sara_app_sensitive_global_select ON %s FOR SELECT TO sara_app USING (true)',
      target_table
    );
    EXECUTE format(
      'CREATE POLICY sara_app_sensitive_global_insert ON %s FOR INSERT TO sara_app WITH CHECK (public.app_is_platform_admin())',
      target_table
    );
    EXECUTE format(
      'CREATE POLICY sara_app_sensitive_global_update ON %s FOR UPDATE TO sara_app USING (public.app_is_platform_admin()) WITH CHECK (public.app_is_platform_admin())',
      target_table
    );
    EXECUTE format(
      'CREATE POLICY sara_app_sensitive_global_delete ON %s FOR DELETE TO sara_app USING (public.app_is_platform_admin())',
      target_table
    );
  END LOOP;
END
$sensitive_globals$;

DO $indirect_tenant$
BEGIN
  IF to_regclass('public.sync_item') IS NOT NULL AND to_regclass('public.sync_run') IS NOT NULL THEN
    DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.sync_item;
    CREATE POLICY sara_app_indirect_tenant_isolation ON public.sync_item
      FOR ALL TO sara_app
      USING (EXISTS (SELECT 1 FROM public.sync_run parent WHERE parent.id = sync_item.sync_run_id AND public.app_can_access_tenant(parent.tenant_id)))
      WITH CHECK (EXISTS (SELECT 1 FROM public.sync_run parent WHERE parent.id = sync_item.sync_run_id AND public.app_can_access_tenant(parent.tenant_id)));
  END IF;

  IF to_regclass('public.email_message_container') IS NOT NULL AND to_regclass('public.email_message') IS NOT NULL THEN
    DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.email_message_container;
    CREATE POLICY sara_app_indirect_tenant_isolation ON public.email_message_container
      FOR ALL TO sara_app
      USING (EXISTS (SELECT 1 FROM public.email_message parent WHERE parent.id = email_message_container.email_message_id AND public.app_can_access_tenant(parent.tenant_id)))
      WITH CHECK (EXISTS (SELECT 1 FROM public.email_message parent WHERE parent.id = email_message_container.email_message_id AND public.app_can_access_tenant(parent.tenant_id)));
  END IF;

  IF to_regclass('public.thread_participant') IS NOT NULL AND to_regclass('public.email_thread') IS NOT NULL THEN
    DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.thread_participant;
    CREATE POLICY sara_app_indirect_tenant_isolation ON public.thread_participant
      FOR ALL TO sara_app
      USING (EXISTS (SELECT 1 FROM public.email_thread parent WHERE parent.id = thread_participant.thread_id AND public.app_can_access_tenant(parent.tenant_id)))
      WITH CHECK (EXISTS (SELECT 1 FROM public.email_thread parent WHERE parent.id = thread_participant.thread_id AND public.app_can_access_tenant(parent.tenant_id)));
  END IF;

  IF to_regclass('public.calendar_attendee') IS NOT NULL AND to_regclass('public.calendar_event') IS NOT NULL THEN
    DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.calendar_attendee;
    CREATE POLICY sara_app_indirect_tenant_isolation ON public.calendar_attendee
      FOR ALL TO sara_app
      USING (EXISTS (SELECT 1 FROM public.calendar_event parent WHERE parent.id = calendar_attendee.calendar_event_id AND public.app_can_access_tenant(parent.tenant_id)))
      WITH CHECK (EXISTS (SELECT 1 FROM public.calendar_event parent WHERE parent.id = calendar_attendee.calendar_event_id AND public.app_can_access_tenant(parent.tenant_id)));
  END IF;

  IF to_regclass('public.automation_run_item') IS NOT NULL AND to_regclass('public.automation_run') IS NOT NULL THEN
    DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.automation_run_item;
    CREATE POLICY sara_app_indirect_tenant_isolation ON public.automation_run_item
      FOR ALL TO sara_app
      USING (EXISTS (SELECT 1 FROM public.automation_run parent WHERE parent.id = automation_run_item.automation_run_id AND public.app_can_access_tenant(parent.tenant_id)))
      WITH CHECK (EXISTS (SELECT 1 FROM public.automation_run parent WHERE parent.id = automation_run_item.automation_run_id AND public.app_can_access_tenant(parent.tenant_id)));
  END IF;

  IF to_regclass('public.automation') IS NOT NULL THEN
    IF to_regclass('public.automation_action') IS NOT NULL THEN
      DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.automation_action;
      CREATE POLICY sara_app_indirect_tenant_isolation ON public.automation_action
        FOR ALL TO sara_app
        USING (EXISTS (SELECT 1 FROM public.automation parent WHERE parent.id = automation_action.automation_id AND public.app_can_access_tenant(parent.tenant_id)))
        WITH CHECK (EXISTS (SELECT 1 FROM public.automation parent WHERE parent.id = automation_action.automation_id AND public.app_can_access_tenant(parent.tenant_id)));
    END IF;

    IF to_regclass('public.automation_aggregation') IS NOT NULL THEN
      DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.automation_aggregation;
      CREATE POLICY sara_app_indirect_tenant_isolation ON public.automation_aggregation
        FOR ALL TO sara_app
        USING (EXISTS (SELECT 1 FROM public.automation parent WHERE parent.id = automation_aggregation.automation_id AND public.app_can_access_tenant(parent.tenant_id)))
        WITH CHECK (EXISTS (SELECT 1 FROM public.automation parent WHERE parent.id = automation_aggregation.automation_id AND public.app_can_access_tenant(parent.tenant_id)));
    END IF;

    IF to_regclass('public.automation_compiled') IS NOT NULL THEN
      DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.automation_compiled;
      CREATE POLICY sara_app_indirect_tenant_isolation ON public.automation_compiled
        FOR ALL TO sara_app
        USING (EXISTS (SELECT 1 FROM public.automation parent WHERE parent.id = automation_compiled.automation_id AND public.app_can_access_tenant(parent.tenant_id)))
        WITH CHECK (EXISTS (SELECT 1 FROM public.automation parent WHERE parent.id = automation_compiled.automation_id AND public.app_can_access_tenant(parent.tenant_id)));
    END IF;

    IF to_regclass('public.automation_dedup') IS NOT NULL THEN
      DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.automation_dedup;
      CREATE POLICY sara_app_indirect_tenant_isolation ON public.automation_dedup
        FOR ALL TO sara_app
        USING (EXISTS (SELECT 1 FROM public.automation parent WHERE parent.id = automation_dedup.automation_id AND public.app_can_access_tenant(parent.tenant_id)))
        WITH CHECK (EXISTS (SELECT 1 FROM public.automation parent WHERE parent.id = automation_dedup.automation_id AND public.app_can_access_tenant(parent.tenant_id)));
    END IF;

    IF to_regclass('public.automation_destination') IS NOT NULL THEN
      DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.automation_destination;
      CREATE POLICY sara_app_indirect_tenant_isolation ON public.automation_destination
        FOR ALL TO sara_app
        USING (EXISTS (SELECT 1 FROM public.automation parent WHERE parent.id = automation_destination.automation_id AND public.app_can_access_tenant(parent.tenant_id)))
        WITH CHECK (EXISTS (SELECT 1 FROM public.automation parent WHERE parent.id = automation_destination.automation_id AND public.app_can_access_tenant(parent.tenant_id)));
    END IF;

    IF to_regclass('public.automation_filter') IS NOT NULL THEN
      DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.automation_filter;
      CREATE POLICY sara_app_indirect_tenant_isolation ON public.automation_filter
        FOR ALL TO sara_app
        USING (EXISTS (SELECT 1 FROM public.automation parent WHERE parent.id = automation_filter.automation_id AND public.app_can_access_tenant(parent.tenant_id)))
        WITH CHECK (EXISTS (SELECT 1 FROM public.automation parent WHERE parent.id = automation_filter.automation_id AND public.app_can_access_tenant(parent.tenant_id)));
    END IF;

    IF to_regclass('public.automation_graph') IS NOT NULL THEN
      DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.automation_graph;
      CREATE POLICY sara_app_indirect_tenant_isolation ON public.automation_graph
        FOR ALL TO sara_app
        USING (EXISTS (SELECT 1 FROM public.automation parent WHERE parent.id = automation_graph.automation_id AND public.app_can_access_tenant(parent.tenant_id)))
        WITH CHECK (EXISTS (SELECT 1 FROM public.automation parent WHERE parent.id = automation_graph.automation_id AND public.app_can_access_tenant(parent.tenant_id)));
    END IF;

    IF to_regclass('public.automation_guard') IS NOT NULL THEN
      DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.automation_guard;
      CREATE POLICY sara_app_indirect_tenant_isolation ON public.automation_guard
        FOR ALL TO sara_app
        USING (EXISTS (SELECT 1 FROM public.automation parent WHERE parent.id = automation_guard.automation_id AND public.app_can_access_tenant(parent.tenant_id)))
        WITH CHECK (EXISTS (SELECT 1 FROM public.automation parent WHERE parent.id = automation_guard.automation_id AND public.app_can_access_tenant(parent.tenant_id)));
    END IF;

    IF to_regclass('public.automation_trigger') IS NOT NULL THEN
      DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.automation_trigger;
      CREATE POLICY sara_app_indirect_tenant_isolation ON public.automation_trigger
        FOR ALL TO sara_app
        USING (EXISTS (SELECT 1 FROM public.automation parent WHERE parent.id = automation_trigger.automation_id AND public.app_can_access_tenant(parent.tenant_id)))
        WITH CHECK (EXISTS (SELECT 1 FROM public.automation parent WHERE parent.id = automation_trigger.automation_id AND public.app_can_access_tenant(parent.tenant_id)));
    END IF;
  END IF;

  IF to_regclass('public.asset_versions') IS NOT NULL AND to_regclass('public.assets') IS NOT NULL THEN
    DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.asset_versions;
    CREATE POLICY sara_app_indirect_tenant_isolation ON public.asset_versions
      FOR ALL TO sara_app
      USING (EXISTS (SELECT 1 FROM public.assets parent WHERE parent.id = asset_versions.asset_id AND public.app_can_access_tenant(parent.tenant_id)))
      WITH CHECK (EXISTS (SELECT 1 FROM public.assets parent WHERE parent.id = asset_versions.asset_id AND public.app_can_access_tenant(parent.tenant_id)));
  END IF;

  IF to_regclass('public.asset_derivatives') IS NOT NULL AND to_regclass('public.asset_versions') IS NOT NULL AND to_regclass('public.assets') IS NOT NULL THEN
    DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.asset_derivatives;
    CREATE POLICY sara_app_indirect_tenant_isolation ON public.asset_derivatives
      FOR ALL TO sara_app
      USING (EXISTS (
        SELECT 1
        FROM public.asset_versions version
        JOIN public.assets parent ON parent.id = version.asset_id
        WHERE version.id = asset_derivatives.asset_version_id
          AND public.app_can_access_tenant(parent.tenant_id)
      ))
      WITH CHECK (EXISTS (
        SELECT 1
        FROM public.asset_versions version
        JOIN public.assets parent ON parent.id = version.asset_id
        WHERE version.id = asset_derivatives.asset_version_id
          AND public.app_can_access_tenant(parent.tenant_id)
      ));
  END IF;

  IF to_regclass('public.asset_text') IS NOT NULL AND to_regclass('public.asset_versions') IS NOT NULL AND to_regclass('public.assets') IS NOT NULL THEN
    DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.asset_text;
    CREATE POLICY sara_app_indirect_tenant_isolation ON public.asset_text
      FOR ALL TO sara_app
      USING (EXISTS (
        SELECT 1
        FROM public.asset_versions version
        JOIN public.assets parent ON parent.id = version.asset_id
        WHERE version.id = asset_text.asset_version_id
          AND public.app_can_access_tenant(parent.tenant_id)
      ))
      WITH CHECK (EXISTS (
        SELECT 1
        FROM public.asset_versions version
        JOIN public.assets parent ON parent.id = version.asset_id
        WHERE version.id = asset_text.asset_version_id
          AND public.app_can_access_tenant(parent.tenant_id)
      ));
  END IF;

  IF to_regclass('public.asset_entity_links') IS NOT NULL AND to_regclass('public.assets') IS NOT NULL THEN
    DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.asset_entity_links;
    CREATE POLICY sara_app_indirect_tenant_isolation ON public.asset_entity_links
      FOR ALL TO sara_app
      USING (EXISTS (SELECT 1 FROM public.assets parent WHERE parent.id = asset_entity_links.asset_id AND public.app_can_access_tenant(parent.tenant_id)))
      WITH CHECK (EXISTS (SELECT 1 FROM public.assets parent WHERE parent.id = asset_entity_links.asset_id AND public.app_can_access_tenant(parent.tenant_id)));
  END IF;

  IF to_regclass('public.chat_messages') IS NOT NULL AND to_regclass('public.chat_threads') IS NOT NULL THEN
    DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.chat_messages;
    CREATE POLICY sara_app_indirect_tenant_isolation ON public.chat_messages
      FOR ALL TO sara_app
      USING (EXISTS (SELECT 1 FROM public.chat_threads parent WHERE parent.id = chat_messages.thread_id AND public.app_can_access_tenant(parent.tenant_id)))
      WITH CHECK (EXISTS (SELECT 1 FROM public.chat_threads parent WHERE parent.id = chat_messages.thread_id AND public.app_can_access_tenant(parent.tenant_id)));
  END IF;

  IF to_regclass('public.integration_secret') IS NOT NULL AND to_regclass('public.integration_account') IS NOT NULL THEN
    DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.integration_secret;
    CREATE POLICY sara_app_indirect_tenant_isolation ON public.integration_secret
      FOR ALL TO sara_app
      USING (EXISTS (SELECT 1 FROM public.integration_account parent WHERE parent.id = integration_secret.integration_account_id AND public.app_can_access_tenant(parent.tenant_id)))
      WITH CHECK (EXISTS (SELECT 1 FROM public.integration_account parent WHERE parent.id = integration_secret.integration_account_id AND public.app_can_access_tenant(parent.tenant_id)));
  END IF;

  IF to_regclass('public.agent_events') IS NOT NULL AND to_regclass('public.agent_runs') IS NOT NULL THEN
    DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.agent_events;
    CREATE POLICY sara_app_indirect_tenant_isolation ON public.agent_events
      FOR ALL TO sara_app
      USING (EXISTS (SELECT 1 FROM public.agent_runs parent WHERE parent.id = agent_events.run_id AND public.app_can_access_tenant(parent.tenant_id)))
      WITH CHECK (EXISTS (SELECT 1 FROM public.agent_runs parent WHERE parent.id = agent_events.run_id AND public.app_can_access_tenant(parent.tenant_id)));
  END IF;

  IF to_regclass('public.agent_steps') IS NOT NULL AND to_regclass('public.agent_runs') IS NOT NULL THEN
    DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.agent_steps;
    CREATE POLICY sara_app_indirect_tenant_isolation ON public.agent_steps
      FOR ALL TO sara_app
      USING (EXISTS (SELECT 1 FROM public.agent_runs parent WHERE parent.id = agent_steps.run_id AND public.app_can_access_tenant(parent.tenant_id)))
      WITH CHECK (EXISTS (SELECT 1 FROM public.agent_runs parent WHERE parent.id = agent_steps.run_id AND public.app_can_access_tenant(parent.tenant_id)));
  END IF;

  IF to_regclass('public.agent_todos') IS NOT NULL AND to_regclass('public.agent_runs') IS NOT NULL THEN
    DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.agent_todos;
    CREATE POLICY sara_app_indirect_tenant_isolation ON public.agent_todos
      FOR ALL TO sara_app
      USING (EXISTS (SELECT 1 FROM public.agent_runs parent WHERE parent.id = agent_todos.run_id AND public.app_can_access_tenant(parent.tenant_id)))
      WITH CHECK (EXISTS (SELECT 1 FROM public.agent_runs parent WHERE parent.id = agent_todos.run_id AND public.app_can_access_tenant(parent.tenant_id)));
  END IF;

  IF to_regclass('public.ai_knowledge_embedding_batch_segment') IS NOT NULL AND to_regclass('public.ai_knowledge_embedding_batch') IS NOT NULL THEN
    DROP POLICY IF EXISTS sara_app_indirect_tenant_isolation ON public.ai_knowledge_embedding_batch_segment;
    CREATE POLICY sara_app_indirect_tenant_isolation ON public.ai_knowledge_embedding_batch_segment
      FOR ALL TO sara_app
      USING (EXISTS (SELECT 1 FROM public.ai_knowledge_embedding_batch parent WHERE parent.id = ai_knowledge_embedding_batch_segment.embedding_batch_id AND public.app_can_access_tenant(parent.tenant_id)))
      WITH CHECK (EXISTS (SELECT 1 FROM public.ai_knowledge_embedding_batch parent WHERE parent.id = ai_knowledge_embedding_batch_segment.embedding_batch_id AND public.app_can_access_tenant(parent.tenant_id)));
  END IF;

  IF to_regclass('public.heartbeat_tick_health') IS NOT NULL THEN
    DROP POLICY IF EXISTS sara_app_runtime_global_access ON public.heartbeat_tick_health;
    CREATE POLICY sara_app_runtime_global_access ON public.heartbeat_tick_health
      FOR ALL TO sara_app
      USING (true)
      WITH CHECK (true);
  END IF;
END
$indirect_tenant$;
`

export const down = `
-- Irreversible security hardening migration.
-- Restore specific grants/policies manually only if a validated rollback plan requires it.
`

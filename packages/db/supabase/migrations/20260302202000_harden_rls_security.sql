-- Security hardening: remove permissive RLS policies and enforce tenant/role scope.

BEGIN;

-- ---------------------------------------------------------------------------
-- Core tenant-scoped tables (tenant/contact/company/project)
-- ---------------------------------------------------------------------------

ALTER TABLE IF EXISTS public.tenant ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.tenant FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_all ON public.tenant;
DROP POLICY IF EXISTS tenant_tenant_scope ON public.tenant;

CREATE POLICY tenant_tenant_scope ON public.tenant
  FOR ALL
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = auth.uid() AND up.tenant_id = public.tenant.id
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = auth.uid() AND up.tenant_id = public.tenant.id
    )
  );

CREATE POLICY tenant_service_role_scope ON public.tenant
  FOR ALL
  TO service_role
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

DO $$
DECLARE
  table_name TEXT;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['person', 'contact', 'company', 'project']
  LOOP
    IF to_regclass('public.' || table_name) IS NULL THEN
      CONTINUE;
    END IF;

    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', table_name);

    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I', table_name);
    EXECUTE format('DROP POLICY IF EXISTS %I_all ON public.%I', table_name, table_name);
    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_scope ON public.%I', table_name, table_name);
    EXECUTE format('DROP POLICY IF EXISTS %I_service_role_scope ON public.%I', table_name, table_name);

    EXECUTE format(
      'CREATE POLICY %I_tenant_scope ON public.%I FOR ALL TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = auth.uid() AND up.tenant_id = %I.tenant_id)) WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = auth.uid() AND up.tenant_id = %I.tenant_id))',
      table_name,
      table_name,
      table_name,
      table_name
    );

    EXECUTE format(
      'CREATE POLICY %I_service_role_scope ON public.%I FOR ALL TO service_role USING (auth.role() = ''service_role'') WITH CHECK (auth.role() = ''service_role'')',
      table_name,
      table_name
    );
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Personality tables: replace permissive "only admins" placeholders.
-- ---------------------------------------------------------------------------

ALTER TABLE IF EXISTS public.prompt_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.system_prompts ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.ai_modes ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.ai_mode_versions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Authenticated users can view prompt profiles" ON public.prompt_profiles;
DROP POLICY IF EXISTS "Only admins can insert prompt profiles" ON public.prompt_profiles;
DROP POLICY IF EXISTS "Only admins can update prompt profiles" ON public.prompt_profiles;
DROP POLICY IF EXISTS "Only admins can delete prompt profiles" ON public.prompt_profiles;

DROP POLICY IF EXISTS "Authenticated users can view system prompts" ON public.system_prompts;
DROP POLICY IF EXISTS "Only admins can insert system prompts" ON public.system_prompts;
DROP POLICY IF EXISTS "Only admins can update system prompts" ON public.system_prompts;
DROP POLICY IF EXISTS "Only admins can delete system prompts" ON public.system_prompts;

DROP POLICY IF EXISTS "Authenticated users can view AI modes" ON public.ai_modes;
DROP POLICY IF EXISTS "Only admins can insert AI modes" ON public.ai_modes;
DROP POLICY IF EXISTS "Only admins can update AI modes" ON public.ai_modes;
DROP POLICY IF EXISTS "Only admins can delete AI modes" ON public.ai_modes;

DROP POLICY IF EXISTS "Authenticated users can view AI mode versions" ON public.ai_mode_versions;
DROP POLICY IF EXISTS "Only admins can insert AI mode versions" ON public.ai_mode_versions;
DROP POLICY IF EXISTS "Only admins can update AI mode versions" ON public.ai_mode_versions;
DROP POLICY IF EXISTS "Only admins can delete AI mode versions" ON public.ai_mode_versions;

CREATE POLICY prompt_profiles_read ON public.prompt_profiles
  FOR SELECT TO authenticated
  USING (true);

CREATE POLICY prompt_profiles_admin_write ON public.prompt_profiles
  FOR ALL TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = auth.uid() AND up.role = 'admin'
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = auth.uid() AND up.role = 'admin'
    )
  );

CREATE POLICY prompt_profiles_service_write ON public.prompt_profiles
  FOR ALL TO service_role
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

CREATE POLICY system_prompts_read ON public.system_prompts
  FOR SELECT TO authenticated
  USING (true);

CREATE POLICY system_prompts_admin_write ON public.system_prompts
  FOR ALL TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = auth.uid() AND up.role = 'admin'
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = auth.uid() AND up.role = 'admin'
    )
  );

CREATE POLICY system_prompts_service_write ON public.system_prompts
  FOR ALL TO service_role
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

CREATE POLICY ai_modes_read ON public.ai_modes
  FOR SELECT TO authenticated
  USING (true);

CREATE POLICY ai_modes_admin_write ON public.ai_modes
  FOR ALL TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = auth.uid() AND up.role = 'admin'
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = auth.uid() AND up.role = 'admin'
    )
  );

CREATE POLICY ai_modes_service_write ON public.ai_modes
  FOR ALL TO service_role
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

CREATE POLICY ai_mode_versions_read ON public.ai_mode_versions
  FOR SELECT TO authenticated
  USING (true);

CREATE POLICY ai_mode_versions_admin_write ON public.ai_mode_versions
  FOR ALL TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = auth.uid() AND up.role = 'admin'
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = auth.uid() AND up.role = 'admin'
    )
  );

CREATE POLICY ai_mode_versions_service_write ON public.ai_mode_versions
  FOR ALL TO service_role
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

-- ---------------------------------------------------------------------------
-- User management/storage policy hardening where policies were unconditional.
-- ---------------------------------------------------------------------------

DROP POLICY IF EXISTS "Authenticated users can read roles" ON public.user_roles;
CREATE POLICY "Authenticated users can read roles"
  ON public.user_roles FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.user_profiles up
      WHERE up.id = auth.uid() AND up.tenant_id = public.user_roles.tenant_id
    )
  );

DROP POLICY IF EXISTS "Service role can insert audit logs" ON public.audit_logs;
CREATE POLICY "Service role can insert audit logs"
  ON public.audit_logs FOR INSERT TO service_role
  WITH CHECK (auth.role() = 'service_role');

DROP POLICY IF EXISTS "Buckets: Public read" ON storage.buckets;
CREATE POLICY "Buckets: Public read"
  ON storage.buckets FOR SELECT TO anon, authenticated
  USING (id IN ('attachments', 'documents'));

DROP POLICY IF EXISTS "Buckets: Service role full access" ON storage.buckets;
CREATE POLICY "Buckets: Service role full access"
  ON storage.buckets FOR ALL TO service_role
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

COMMIT;

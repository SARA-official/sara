-- Harden RLS policies by removing permissive FOR ALL USING (true) grants.
-- Scope tenant data to the active app tenant context.

BEGIN;

ALTER TABLE IF EXISTS tenant ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS tenant FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_all ON tenant;
DROP POLICY IF EXISTS tenant_tenant_scope ON tenant;

CREATE POLICY tenant_tenant_scope ON tenant
  FOR ALL
  USING (id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

DO $$
DECLARE
  table_name TEXT;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['person', 'contact', 'company', 'project']
  LOOP
    IF to_regclass('public.' || table_name) IS NULL THEN
      CONTINUE;
    END IF;

    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);

    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', table_name);
    EXECUTE format('DROP POLICY IF EXISTS %I_all ON %I', table_name, table_name);
    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_scope ON %I', table_name, table_name);

    EXECUTE format(
      'CREATE POLICY %I_tenant_scope ON %I FOR ALL USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)',
      table_name,
      table_name
    );
  END LOOP;
END $$;

COMMIT;

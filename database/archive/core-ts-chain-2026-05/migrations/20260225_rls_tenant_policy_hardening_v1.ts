/**
 * Migration: RLS tenant policy hardening
 *
 * Replaces legacy permissive policies (`USING (true)`) on core tables with
 * tenant-claim based policies using auth.jwt().
 */

export const up = `
DO $$
DECLARE
  has_auth_jwt BOOLEAN;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'auth'
      AND p.proname = 'jwt'
  ) INTO has_auth_jwt;

  IF has_auth_jwt THEN
    IF to_regclass('public.tenant') IS NOT NULL THEN
      EXECUTE 'ALTER TABLE tenant ENABLE ROW LEVEL SECURITY';
      EXECUTE 'ALTER TABLE tenant FORCE ROW LEVEL SECURITY';
      EXECUTE 'DROP POLICY IF EXISTS tenant_all ON tenant';
      EXECUTE 'DROP POLICY IF EXISTS tenant_self_rls ON tenant';
      EXECUTE $q$
        CREATE POLICY tenant_self_rls ON tenant
        FOR ALL
        USING (
          id::text = COALESCE(
            auth.jwt()->'app_metadata'->>'tenant_id',
            auth.jwt()->'user_metadata'->>'tenant_id'
          )
        )
        WITH CHECK (
          id::text = COALESCE(
            auth.jwt()->'app_metadata'->>'tenant_id',
            auth.jwt()->'user_metadata'->>'tenant_id'
          )
        )
      $q$;
    END IF;

    IF to_regclass('public.person') IS NOT NULL THEN
      EXECUTE 'ALTER TABLE person ENABLE ROW LEVEL SECURITY';
      EXECUTE 'DROP POLICY IF EXISTS person_all ON person';
      EXECUTE 'DROP POLICY IF EXISTS tenant_isolation ON person';
      EXECUTE 'DROP POLICY IF EXISTS person_tenant_rls ON person';
      EXECUTE $q$
        CREATE POLICY person_tenant_rls ON person
        FOR ALL
        USING (
          tenant_id::text = COALESCE(
            auth.jwt()->'app_metadata'->>'tenant_id',
            auth.jwt()->'user_metadata'->>'tenant_id'
          )
        )
        WITH CHECK (
          tenant_id::text = COALESCE(
            auth.jwt()->'app_metadata'->>'tenant_id',
            auth.jwt()->'user_metadata'->>'tenant_id'
          )
        )
      $q$;
    END IF;

    IF to_regclass('public.company') IS NOT NULL THEN
      EXECUTE 'ALTER TABLE company ENABLE ROW LEVEL SECURITY';
      EXECUTE 'DROP POLICY IF EXISTS company_all ON company';
      EXECUTE 'DROP POLICY IF EXISTS tenant_isolation ON company';
      EXECUTE 'DROP POLICY IF EXISTS company_tenant_rls ON company';
      EXECUTE $q$
        CREATE POLICY company_tenant_rls ON company
        FOR ALL
        USING (
          tenant_id::text = COALESCE(
            auth.jwt()->'app_metadata'->>'tenant_id',
            auth.jwt()->'user_metadata'->>'tenant_id'
          )
        )
        WITH CHECK (
          tenant_id::text = COALESCE(
            auth.jwt()->'app_metadata'->>'tenant_id',
            auth.jwt()->'user_metadata'->>'tenant_id'
          )
        )
      $q$;
    END IF;

    IF to_regclass('public.project') IS NOT NULL THEN
      EXECUTE 'ALTER TABLE project ENABLE ROW LEVEL SECURITY';
      EXECUTE 'DROP POLICY IF EXISTS project_all ON project';
      EXECUTE 'DROP POLICY IF EXISTS tenant_isolation ON project';
      EXECUTE 'DROP POLICY IF EXISTS project_tenant_rls ON project';
      EXECUTE $q$
        CREATE POLICY project_tenant_rls ON project
        FOR ALL
        USING (
          tenant_id::text = COALESCE(
            auth.jwt()->'app_metadata'->>'tenant_id',
            auth.jwt()->'user_metadata'->>'tenant_id'
          )
        )
        WITH CHECK (
          tenant_id::text = COALESCE(
            auth.jwt()->'app_metadata'->>'tenant_id',
            auth.jwt()->'user_metadata'->>'tenant_id'
          )
        )
      $q$;
    END IF;
  END IF;
END
$$;
`

export const down = `
DO $$
BEGIN
  IF to_regclass('public.tenant') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS tenant_self_rls ON tenant';
  END IF;
  IF to_regclass('public.person') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS person_tenant_rls ON person';
  END IF;
  IF to_regclass('public.company') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS company_tenant_rls ON company';
  END IF;
  IF to_regclass('public.project') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS project_tenant_rls ON project';
  END IF;
END
$$;
`

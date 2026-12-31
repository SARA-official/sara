/**
 * Migration: Global RLS hardening across public schema
 *
 * Strategy:
 * - Enable + force RLS on every public table.
 * - Replace existing policies with a deterministic model:
 *   - tenant tables: tenant_id claim policy
 *   - user tables: user_id claim policy
 *   - all others: privileged-role only policy
 *
 * Privileged roles are preserved for backend/system operations.
 */

export const up = `
DO $$
DECLARE
  tbl RECORD;
  pol RECORD;
  has_tenant_id BOOLEAN;
  has_user_id BOOLEAN;
BEGIN
  FOR tbl IN
    SELECT c.relname AS table_name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
    ORDER BY c.relname
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl.table_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl.table_name);

    FOR pol IN
      SELECT policyname
      FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename = tbl.table_name
    LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', pol.policyname, tbl.table_name);
    END LOOP;

    SELECT EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = tbl.table_name
        AND column_name = 'tenant_id'
    ) INTO has_tenant_id;

    SELECT EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = tbl.table_name
        AND column_name = 'user_id'
    ) INTO has_user_id;

    IF has_tenant_id THEN
      EXECUTE format($policy$
        CREATE POLICY tenant_rls ON public.%I
        FOR ALL
        USING (
          current_user IN ('postgres', 'service_role', 'supabase_admin', 'supabase_auth_admin')
          OR tenant_id::text = COALESCE(
            auth.jwt()->'app_metadata'->>'tenant_id',
            auth.jwt()->'user_metadata'->>'tenant_id'
          )
        )
        WITH CHECK (
          current_user IN ('postgres', 'service_role', 'supabase_admin', 'supabase_auth_admin')
          OR tenant_id::text = COALESCE(
            auth.jwt()->'app_metadata'->>'tenant_id',
            auth.jwt()->'user_metadata'->>'tenant_id'
          )
        )
      $policy$, tbl.table_name);
    ELSIF has_user_id THEN
      EXECUTE format($policy$
        CREATE POLICY user_rls ON public.%I
        FOR ALL
        USING (
          current_user IN ('postgres', 'service_role', 'supabase_admin', 'supabase_auth_admin')
          OR user_id::text = COALESCE(auth.jwt()->>'sub', '')
        )
        WITH CHECK (
          current_user IN ('postgres', 'service_role', 'supabase_admin', 'supabase_auth_admin')
          OR user_id::text = COALESCE(auth.jwt()->>'sub', '')
        )
      $policy$, tbl.table_name);
    ELSE
      EXECUTE format($policy$
        CREATE POLICY privileged_only ON public.%I
        FOR ALL
        USING (
          current_user IN ('postgres', 'service_role', 'supabase_admin', 'supabase_auth_admin')
        )
        WITH CHECK (
          current_user IN ('postgres', 'service_role', 'supabase_admin', 'supabase_auth_admin')
        )
      $policy$, tbl.table_name);
    END IF;
  END LOOP;
END
$$;
`

export const down = `
DO $$
BEGIN
  -- Intentionally no-op: rollback would weaken production security posture.
END
$$;
`

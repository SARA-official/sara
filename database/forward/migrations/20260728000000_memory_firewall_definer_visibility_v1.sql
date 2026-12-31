DO $$
DECLARE
  migration_role_can_login BOOLEAN;
BEGIN
  SELECT rolcanlogin
  INTO migration_role_can_login
  FROM pg_catalog.pg_roles
  WHERE rolname = 'sara_migration_admin';

  IF migration_role_can_login IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION
      'sara_migration_admin must exist as a NOLOGIN role before granting trigger-only object-reference visibility';
  END IF;

  IF to_regprocedure('public.assert_memory_firewall_tenant_integrity()') IS NULL THEN
    RAISE EXCEPTION
      'public.assert_memory_firewall_tenant_integrity() is required before granting its trigger-only visibility';
  END IF;
END
$$;

DROP POLICY IF EXISTS memory_firewall_definer_object_ref_select
  ON public.object_ref;

CREATE POLICY memory_firewall_definer_object_ref_select
  ON public.object_ref
  FOR SELECT
  TO sara_migration_admin
  USING (pg_trigger_depth() > 0);

COMMENT ON POLICY memory_firewall_definer_object_ref_select ON public.object_ref IS
  'Allows the NOLOGIN canonical migration owner to inspect object references only while executing a database trigger; direct role reads remain denied by forced RLS.';

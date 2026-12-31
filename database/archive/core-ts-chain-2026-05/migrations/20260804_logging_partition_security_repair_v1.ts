/**
 * Repair runtime-created interaction_event partitions and make the monthly
 * creator preserve the parent's tenant-isolation posture for future children.
 *
 * The other logging partitions intentionally retain their existing contract;
 * only interaction_event has the direct-access forced-RLS boundary.
 */

export const up = `
CREATE OR REPLACE FUNCTION public.create_monthly_partition(target_table TEXT, partition_month DATE)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  start_ts TIMESTAMPTZ;
  end_ts TIMESTAMPTZ;
  partition_name TEXT;
  partition_rls_enabled BOOLEAN;
  partition_rls_forced BOOLEAN;
  tenant_policy_matches BOOLEAN;
BEGIN
  IF target_table NOT IN (
    'audit_activity',
    'audit_revisions',
    'interaction_event',
    'interaction_debug'
  ) THEN
    RAISE EXCEPTION 'Unsupported partitioned log table: %', target_table
      USING ERRCODE = '22023';
  END IF;

  start_ts := date_trunc('month', partition_month)::timestamptz;
  end_ts := (date_trunc('month', partition_month) + interval '1 month')::timestamptz;
  partition_name := format('%s_y%sm%s', target_table, to_char(start_ts, 'YYYY'), to_char(start_ts, 'MM'));

  EXECUTE format(
    'CREATE TABLE IF NOT EXISTS %I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)',
    partition_name,
    target_table,
    start_ts,
    end_ts
  );

  IF target_table = 'interaction_event' THEN
    SELECT relation_record.relrowsecurity, relation_record.relforcerowsecurity
    INTO partition_rls_enabled, partition_rls_forced
    FROM pg_catalog.pg_class AS relation_record
    WHERE relation_record.oid = format('public.%I', partition_name)::regclass;

    IF NOT partition_rls_enabled THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', partition_name);
    END IF;
    IF NOT partition_rls_forced THEN
      EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', partition_name);
    END IF;

    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policy AS policy_record
      WHERE policy_record.polrelid = format('public.%I', partition_name)::regclass
        AND policy_record.polname = 'sara_app_tenant_isolation'
        AND policy_record.polcmd = '*'
        AND policy_record.polpermissive
        AND policy_record.polroles = ARRAY[
          (SELECT role_record.oid FROM pg_catalog.pg_roles AS role_record
           WHERE role_record.rolname = 'sara_app')
        ]::oid[]
        AND pg_catalog.pg_get_expr(
          policy_record.polqual,
          policy_record.polrelid,
          TRUE
        ) = 'app_can_access_tenant(tenant_id)'
        AND pg_catalog.pg_get_expr(
          policy_record.polwithcheck,
          policy_record.polrelid,
          TRUE
        ) = 'app_can_access_tenant(tenant_id)'
    ) INTO tenant_policy_matches;

    IF NOT tenant_policy_matches THEN
      EXECUTE format(
        'DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.%I',
        partition_name
      );
      EXECUTE format(
        'CREATE POLICY sara_app_tenant_isolation ON public.%I FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id)) WITH CHECK (public.app_can_access_tenant(tenant_id))',
        partition_name
      );
    END IF;
  END IF;
END
$function$;

DO $repair_interaction_event_partitions$
DECLARE
  target_table RECORD;
  tenant_policy_matches BOOLEAN;
BEGIN
  FOR target_table IN
    SELECT
      child_relation.oid::REGCLASS AS relation,
      child_relation.relrowsecurity AS rls_enabled,
      child_relation.relforcerowsecurity AS rls_forced
    FROM pg_catalog.pg_inherits AS inheritance
    JOIN pg_catalog.pg_class AS child_relation
      ON child_relation.oid = inheritance.inhrelid
    JOIN pg_catalog.pg_namespace AS child_namespace
      ON child_namespace.oid = child_relation.relnamespace
    WHERE inheritance.inhparent = 'public.interaction_event'::REGCLASS
      AND child_namespace.nspname = 'public'
      AND child_relation.relkind = 'r'
      AND child_relation.relname ~ '^interaction_event_y[0-9]{4}m(0[1-9]|1[0-2])$'
    ORDER BY child_relation.relname
  LOOP
    IF NOT target_table.rls_enabled THEN
      EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', target_table.relation);
    END IF;
    IF NOT target_table.rls_forced THEN
      EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', target_table.relation);
    END IF;

    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policy AS policy_record
      WHERE policy_record.polrelid = target_table.relation
        AND policy_record.polname = 'sara_app_tenant_isolation'
        AND policy_record.polcmd = '*'
        AND policy_record.polpermissive
        AND policy_record.polroles = ARRAY[
          (SELECT role_record.oid FROM pg_catalog.pg_roles AS role_record
           WHERE role_record.rolname = 'sara_app')
        ]::oid[]
        AND pg_catalog.pg_get_expr(
          policy_record.polqual,
          policy_record.polrelid,
          TRUE
        ) = 'app_can_access_tenant(tenant_id)'
        AND pg_catalog.pg_get_expr(
          policy_record.polwithcheck,
          policy_record.polrelid,
          TRUE
        ) = 'app_can_access_tenant(tenant_id)'
    ) INTO tenant_policy_matches;

    IF NOT tenant_policy_matches THEN
      EXECUTE format(
        'DROP POLICY IF EXISTS sara_app_tenant_isolation ON %s',
        target_table.relation
      );
      EXECUTE format(
        'CREATE POLICY sara_app_tenant_isolation ON %s FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id)) WITH CHECK (public.app_can_access_tenant(tenant_id))',
        target_table.relation
      );
    END IF;
  END LOOP;
END
$repair_interaction_event_partitions$;
`

// Security hardening is intentionally retained on rollback. Reintroducing a
// partition creator that emits non-RLS children is not a safe rollback.
export const down = `
DO $irreversible_security_repair$
BEGIN
  RAISE EXCEPTION 'interaction_event partition security repair is additive and irreversible';
END
$irreversible_security_repair$;
`

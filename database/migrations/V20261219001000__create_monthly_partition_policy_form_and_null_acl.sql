-- Create_monthly_partition() writes the current tenant policy form and tolerates a NULL ACL.
-- Before: every run reset sara_app_tenant_isolation on the partitions it touched to the older
-- app_can_access_tenant(tenant_id) form (probe an internal task red again after each Core start), and a new
-- partition (relacl NULL) failed with "ACL arrays must be one-dimensional" (aclexplode of an empty array).
-- CREATE OR REPLACE FUNCTION only: no data change, no signature change, owner and grants stay.
CREATE OR REPLACE FUNCTION public.create_monthly_partition(target_table text, partition_month date)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  start_ts TIMESTAMPTZ;
  end_ts TIMESTAMPTZ;
  partition_name TEXT;
  partition_rls_enabled BOOLEAN;
  partition_rls_forced BOOLEAN;
  tenant_policy_matches BOOLEAN;
  parent_acl ACLITEM[];
  partition_acl ACLITEM[];
  acl_entry RECORD;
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

  -- Align the child's ACL with its parent's. The reviewed dynamic-partition
  -- shape asserts relacl IS NOT DISTINCT FROM the parent's, and until now that
  -- held only incidentally: ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA
  -- public happens to grant the same set, and the definer happens to be postgres.
  -- Neither is a property of this function. If the definer changes, or default
  -- privileges are edited (which the Schema-Head v2 ACL work will do), new
  -- children silently acquire a different ACL and apply-block the chain. Making
  -- the grant explicit costs nothing when it already matches: the guard below
  -- makes this a measured no-op on every relation that exists today.
  SELECT relation_record.relacl INTO parent_acl
  FROM pg_catalog.pg_class AS relation_record
  WHERE relation_record.oid = format('public.%I', target_table)::regclass;

  SELECT relation_record.relacl INTO partition_acl
  FROM pg_catalog.pg_class AS relation_record
  WHERE relation_record.oid = format('public.%I', partition_name)::regclass;

  IF partition_acl IS DISTINCT FROM parent_acl THEN
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', partition_name);
    FOR acl_entry IN
      SELECT DISTINCT exploded.grantee
      FROM pg_catalog.aclexplode(partition_acl) AS exploded
      WHERE exploded.grantee <> 0
    LOOP
      EXECUTE format(
        'REVOKE ALL ON TABLE public.%I FROM %s',
        partition_name,
        acl_entry.grantee::regrole::text
      );
    END LOOP;

    FOR acl_entry IN
      SELECT exploded.grantee, exploded.privilege_type, exploded.is_grantable
      FROM pg_catalog.aclexplode(parent_acl) AS exploded
    LOOP
      EXECUTE format(
        'GRANT %s ON TABLE public.%I TO %s%s',
        acl_entry.privilege_type,
        partition_name,
        CASE WHEN acl_entry.grantee = 0 THEN 'PUBLIC' ELSE acl_entry.grantee::regrole::text END,
        CASE WHEN acl_entry.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END
      );
    END LOOP;
  END IF;

  -- Every supported family is shaped. The previous definition guarded this block
  -- with IF target_table = 'interaction_event', which is the defect being repaired.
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

  -- Current tenant policy form, identical to the siblings created by V20261204141642/43:
  -- a policy counts as matching when it names app_current_tenant_id() in USING and WITH CHECK and
  -- does not use the older app_can_access_tenant() form.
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
      AND pg_catalog.pg_get_expr(policy_record.polqual, policy_record.polrelid, TRUE) LIKE '%app_current_tenant_id()%'
      AND pg_catalog.pg_get_expr(policy_record.polwithcheck, policy_record.polrelid, TRUE) LIKE '%app_current_tenant_id()%'
      AND pg_catalog.pg_get_expr(policy_record.polqual, policy_record.polrelid, TRUE) NOT LIKE '%app_can_access_tenant(%'
      AND pg_catalog.pg_get_expr(policy_record.polwithcheck, policy_record.polrelid, TRUE) NOT LIKE '%app_can_access_tenant(%'
  ) INTO tenant_policy_matches;

  IF NOT tenant_policy_matches THEN
    EXECUTE format(
      'DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.%I',
      partition_name
    );
    EXECUTE format(
      'CREATE POLICY sara_app_tenant_isolation ON public.%I FOR ALL TO sara_app USING (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id()))) WITH CHECK (tenant_id IS NOT NULL AND ((SELECT public.app_is_platform_admin()) OR tenant_id = (SELECT public.app_current_tenant_id())))',
      partition_name
    );
  END IF;
END
$function$;

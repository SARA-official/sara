-- Logging-partition tenant RLS (owner ruling A).
--
-- Provenance: this is the governed forward delivery of the historical
-- TypeScript draft apps/core/src/migrations/20260814_logging_partition_tenant_rls_v1.ts
-- (branch stage/logging-partition-tenant-rls-v1, pull request #863), moved into
-- the reviewed forward path per the Migrationsabschluss package 2026-09-12 §8.2.
-- The TypeScript draft was never an executable migration on this path and is
-- superseded by this file; the security contract is unchanged from ruling A.
--
-- Why this is a security repair and not a contract change:
-- PostgreSQL evaluates the row-level security of the relation *named in the
-- query*. A partition child does not inherit its parent's policies, so a query
-- that names audit_activity_y2026m08 directly is filtered by that child's own
-- policies. 20260804_logging_partition_security_repair_v1 shaped only the
-- interaction_event branch and declared that the other three families
-- "intentionally retain their existing contract"; that left their children with
-- row-level security disabled while the runtime grant (sara_app = arwd,
-- inherited from ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public)
-- stayed in place. Measured on the shared cluster 2026-08-14, as sara_app with
-- no tenant bound: public.audit_activity returned 0 rows, while
-- public.audit_activity_y2026m08 returned 28 rows across 2 tenants.
--
-- The shape applied here is the one the reviewed Database-v2 dynamic-partition
-- contract already asserts for interaction_event children
-- (scripts/db-forward-shared/v2-contract.mjs): owner and ACL equal to the
-- parent's, row-level security enabled and forced, and exactly one policy named
-- sara_app_tenant_isolation. The reviewed dynamic-partition vocabulary flips
-- the three legacy families to that template with this migration's calibration
-- event, exactly as ruling C anticipated (v2-contract.mjs family comment).
--
-- Owner is not touched: it is already parent-equal on every measured child, and
-- re-owning would change which role future children belong to. The repair block
-- deliberately stays RLS-and-policy only, because the relations it targets were
-- measured ACL-correct and a blocking-window transaction should issue the
-- minimum DDL that fixes what is actually broken.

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
      FROM pg_catalog.aclexplode(COALESCE(partition_acl, '{}'::aclitem[])) AS exploded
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
      FROM pg_catalog.aclexplode(COALESCE(parent_acl, '{}'::aclitem[])) AS exploded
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
END
$function$;

DO $repair_log_partition_children$
DECLARE
  child_record RECORD;
  tenant_policy_matches BOOLEAN;
BEGIN
  FOR child_record IN
    SELECT
      child_relation.oid::REGCLASS AS relation,
      child_relation.relrowsecurity AS rls_enabled,
      child_relation.relforcerowsecurity AS rls_forced
    FROM pg_catalog.pg_inherits AS inheritance
    JOIN pg_catalog.pg_class AS parent_relation
      ON parent_relation.oid = inheritance.inhparent
    JOIN pg_catalog.pg_namespace AS parent_namespace
      ON parent_namespace.oid = parent_relation.relnamespace
    JOIN pg_catalog.pg_class AS child_relation
      ON child_relation.oid = inheritance.inhrelid
    JOIN pg_catalog.pg_namespace AS child_namespace
      ON child_namespace.oid = child_relation.relnamespace
    WHERE parent_namespace.nspname = 'public'
      AND child_namespace.nspname = 'public'
      AND parent_relation.relname IN (
        'audit_activity',
        'audit_revisions',
        'interaction_debug',
        'interaction_event'
      )
      AND child_relation.relkind = 'r'
      AND child_relation.relname ~ ('^' || parent_relation.relname || '_y[0-9]{4}m(0[1-9]|1[0-2])$')
    ORDER BY child_relation.relname
  LOOP
    IF NOT child_record.rls_enabled THEN
      EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', child_record.relation);
    END IF;
    IF NOT child_record.rls_forced THEN
      EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', child_record.relation);
    END IF;

    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policy AS policy_record
      WHERE policy_record.polrelid = child_record.relation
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
        child_record.relation
      );
      EXECUTE format(
        'CREATE POLICY sara_app_tenant_isolation ON %s FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id)) WITH CHECK (public.app_can_access_tenant(tenant_id))',
        child_record.relation
      );
    END IF;
  END LOOP;
END
$repair_log_partition_children$;

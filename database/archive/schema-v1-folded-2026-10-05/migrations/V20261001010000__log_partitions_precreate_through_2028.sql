-- =============================================================================
-- Pre-create the monthly log partitions through December 2028, as their owner.
-- =============================================================================
--
-- Measured 2026-10-01 00:44Z on Demo (and the same state on the shared cluster): every audited
-- mutation failed with `must be owner of table audit_activity`. At the month rollover
-- LogMaintenanceJob.ensureCurrentPartitions calls public.create_monthly_partition for the current
-- month and the next two. October and November existed; December did not. The function is
-- SECURITY DEFINER owned by postgres, while the partitioned parents are owned by
-- sara_migration_admin, so `CREATE TABLE ... PARTITION OF` for the missing month is refused. For a
-- month that already exists, the function's CREATE TABLE IF NOT EXISTS, ACL, RLS and policy steps
-- are measured no-ops, which is why September and the first rollover after the Schema V1 cutover
-- did not surface it.
--
-- This migration runs as sara_migration_admin, the parents' owner, and creates every missing
-- month from 2026-10 to 2028-12 for the four families create_monthly_partition supports, in the
-- exact shape that function enforces: UTC month bounds, the parent's ACL, ENABLE + FORCE row level
-- security, and the sara_app_tenant_isolation policy. Existing partitions are left untouched.
-- The function's ownership is not changed here: a migration role cannot alter a postgres-owned
-- function. That durable repair is tracked separately; this file removes the outage for 26 months.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

DO $migration$
DECLARE
  target_table TEXT;
  month_start DATE;
  start_ts TIMESTAMPTZ;
  end_ts TIMESTAMPTZ;
  partition_name TEXT;
  parent_acl ACLITEM[];
  acl_entry RECORD;
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION 'log partition pre-creation must run as sara_migration_admin, not %', current_user;
  END IF;

  FOREACH target_table IN ARRAY ARRAY['audit_activity', 'audit_revisions', 'interaction_event', 'interaction_debug']
  LOOP
    SELECT relation_record.relacl INTO parent_acl
    FROM pg_catalog.pg_class AS relation_record
    WHERE relation_record.oid = format('public.%I', target_table)::regclass;

    month_start := DATE '2026-10-01';
    WHILE month_start <= DATE '2028-12-01' LOOP
      start_ts := month_start::timestamp AT TIME ZONE 'UTC';
      end_ts := (month_start + INTERVAL '1 month')::timestamp AT TIME ZONE 'UTC';
      partition_name := format('%s_y%sm%s', target_table, to_char(month_start, 'YYYY'), to_char(month_start, 'MM'));

      IF to_regclass(format('public.%I', partition_name)) IS NULL THEN
        EXECUTE format(
          'CREATE TABLE public.%I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)',
          partition_name, target_table, start_ts, end_ts
        );

        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', partition_name);
        FOR acl_entry IN
          SELECT DISTINCT exploded.grantee
          FROM pg_catalog.pg_class AS relation_record,
               pg_catalog.aclexplode(COALESCE(relation_record.relacl, '{}'::aclitem[])) AS exploded
          WHERE relation_record.oid = format('public.%I', partition_name)::regclass
            AND exploded.grantee <> 0
        LOOP
          EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %s', partition_name, acl_entry.grantee::regrole::text);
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

        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', partition_name);
        EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', partition_name);
        EXECUTE format(
          'CREATE POLICY sara_app_tenant_isolation ON public.%I FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id)) WITH CHECK (public.app_can_access_tenant(tenant_id))',
          partition_name
        );

        IF (SELECT relation_record.relacl FROM pg_catalog.pg_class AS relation_record
            WHERE relation_record.oid = format('public.%I', partition_name)::regclass)
           IS DISTINCT FROM parent_acl THEN
          RAISE EXCEPTION 'partition % ACL differs from parent % after alignment', partition_name, target_table;
        END IF;
      END IF;

      month_start := (month_start + INTERVAL '1 month')::date;
    END LOOP;
  END LOOP;
END
$migration$;

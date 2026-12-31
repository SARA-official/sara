-- 5.26 (unterbau, B-23): ensure_activity_event_partitions ran ALTER TABLE OWNER/ENABLE RLS/FORCE RLS on every
-- existing partition per schedule_dispatch tick; pgrst_ddl_watch turned each into a PostgREST schema reload.
-- The ALTERs now run only on real drift. Owner, SECURITY DEFINER, search_path and EXECUTE ACL unchanged.
-- Isolated proof: internal notes
SET LOCAL lock_timeout = '2s';
CREATE OR REPLACE FUNCTION public.ensure_activity_event_partitions(future_months integer DEFAULT 6)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
 SET "TimeZone" TO 'UTC'
AS $function$
DECLARE
  month_offset integer;
  start_ts timestamptz;
  end_ts timestamptz;
  partition_name text;
  partition_oid oid;
  created_count integer := 0;
BEGIN
  IF future_months < 3 OR future_months > 18 THEN
    RAISE EXCEPTION 'future_months must be between 3 and 18'
      USING ERRCODE = '22023';
  END IF;

  FOR month_offset IN 0..future_months LOOP
    start_ts := (
      pg_catalog.date_trunc('month', CURRENT_DATE)::date
      + pg_catalog.make_interval(months => month_offset)
    )::timestamptz;
    end_ts := start_ts + INTERVAL '1 month';
    partition_name := pg_catalog.format(
      'activity_events_y%sm%s',
      pg_catalog.to_char(start_ts, 'YYYY'),
      pg_catalog.to_char(start_ts, 'MM')
    );

    SELECT relation.oid
    INTO partition_oid
    FROM pg_catalog.pg_class AS relation
    JOIN pg_catalog.pg_namespace AS namespace_record
      ON namespace_record.oid = relation.relnamespace
    JOIN pg_catalog.pg_inherits AS inheritance
      ON inheritance.inhrelid = relation.oid
     AND inheritance.inhparent = 'public.activity_events'::regclass
    WHERE namespace_record.nspname = 'public'
      AND relation.relname = partition_name;

    IF partition_oid IS NULL THEN
      EXECUTE pg_catalog.format(
        'CREATE TABLE public.%I PARTITION OF public.activity_events FOR VALUES FROM (%L) TO (%L)',
        partition_name,
        start_ts,
        end_ts
      );
      created_count := created_count + 1;
      partition_oid := pg_catalog.to_regclass('public.' || partition_name);
    END IF;

    IF (SELECT relowner <> 'sara_migration_admin'::regrole FROM pg_catalog.pg_class WHERE oid = partition_oid) THEN
      EXECUTE pg_catalog.format(
        'ALTER TABLE public.%I OWNER TO sara_migration_admin',
        partition_name
      );
    END IF;
    IF (SELECT NOT relrowsecurity FROM pg_catalog.pg_class WHERE oid = partition_oid) THEN
      EXECUTE pg_catalog.format(
        'ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',
        partition_name
      );
    END IF;
    IF (SELECT NOT relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = partition_oid) THEN
      EXECUTE pg_catalog.format(
        'ALTER TABLE public.%I FORCE ROW LEVEL SECURITY',
        partition_name
      );
    END IF;
    EXECUTE pg_catalog.format(
      'REVOKE ALL PRIVILEGES ON TABLE public.%I FROM PUBLIC, anon, authenticated',
      partition_name
    );

    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policy AS policy_record
      WHERE policy_record.polrelid = partition_oid
        AND policy_record.polname = 'sara_app_tenant_isolation'
    ) THEN
      EXECUTE pg_catalog.format(
        'CREATE POLICY sara_app_tenant_isolation ON public.%I FOR ALL TO sara_app '
        'USING (public.app_can_access_tenant(tenant_id)) '
        'WITH CHECK (public.app_can_access_tenant(tenant_id))',
        partition_name
      );
    END IF;

    EXECUTE pg_catalog.format(
      'GRANT ALL ON TABLE public.%I TO service_role',
      partition_name
    );
    EXECUTE pg_catalog.format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO sara_app',
      partition_name
    );
  END LOOP;

  RETURN created_count;
END
$function$


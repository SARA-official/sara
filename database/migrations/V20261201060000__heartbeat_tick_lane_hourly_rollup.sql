-- Integration prebuilds this index without blocking heartbeat writes:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_heartbeat_tick_lane_v1_lane_created ON public.heartbeat_tick_lane_v1 (lane, created_at);
-- Flyway records the prebuilt index transactionally.
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, public;

CREATE INDEX IF NOT EXISTS idx_heartbeat_tick_lane_v1_lane_created
  ON public.heartbeat_tick_lane_v1 (lane, created_at);

-- Keep writers out between the seed and installation of the triggers.
ALTER TABLE public.heartbeat_tick_lane_v1 NO FORCE ROW LEVEL SECURITY;

CREATE TABLE public.heartbeat_tick_lane_hourly_v1 (
  lane_key text NOT NULL,
  hour timestamptz NOT NULL,
  row_count integer NOT NULL,
  ran_count integer NOT NULL,
  skipped_count integer NOT NULL,
  claimed_sum bigint NOT NULL,
  errors_sum bigint NOT NULL,
  last_ran_at timestamptz,
  last_claimed_at timestamptz,
  last_error_at timestamptz,
  PRIMARY KEY (hour, lane_key)
);
ALTER TABLE public.heartbeat_tick_lane_hourly_v1 OWNER TO sara_migration_admin;
ALTER TABLE public.heartbeat_tick_lane_hourly_v1 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.heartbeat_tick_lane_hourly_v1 FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.heartbeat_tick_lane_hourly_v1 FROM PUBLIC, anon, authenticated, sara_app, service_role;
GRANT SELECT ON public.heartbeat_tick_lane_hourly_v1 TO sara_app;
GRANT ALL ON public.heartbeat_tick_lane_hourly_v1 TO service_role;
CREATE POLICY privileged_only ON public.heartbeat_tick_lane_hourly_v1
  USING (current_user = ANY (ARRAY['postgres'::name, 'service_role'::name, 'supabase_admin'::name, 'supabase_auth_admin'::name]))
  WITH CHECK (current_user = ANY (ARRAY['postgres'::name, 'service_role'::name, 'supabase_admin'::name, 'supabase_auth_admin'::name]));
CREATE POLICY sara_app_runtime_global_access ON public.heartbeat_tick_lane_hourly_v1
  FOR SELECT TO sara_app USING (true);
CREATE POLICY heartbeat_lane_hourly_trigger_owner ON public.heartbeat_tick_lane_hourly_v1
  TO sara_migration_admin USING (true) WITH CHECK (true);

INSERT INTO public.heartbeat_tick_lane_hourly_v1 (
  lane_key, hour, row_count, ran_count, skipped_count, claimed_sum, errors_sum,
  last_ran_at, last_claimed_at, last_error_at
)
SELECT coalesce(lane, ''), date_trunc('hour', created_at, 'UTC'),
       count(*)::int, count(*) FILTER (WHERE status = 'ran')::int,
       count(*) FILTER (WHERE status = 'skipped')::int,
       sum(coalesce(claimed::int, 0)), sum(coalesce(errors::int, 0)),
       max(created_at) FILTER (WHERE status = 'ran'),
       max(created_at) FILTER (WHERE coalesce(claimed::int, 0) > 0),
       max(created_at) FILTER (WHERE coalesce(errors::int, 0) > 0)
FROM public.heartbeat_tick_lane_v1
WHERE created_at >= date_trunc('hour', now() - interval '8 days', 'UTC')
GROUP BY 1, 2;

CREATE POLICY heartbeat_lane_hourly_trigger_read ON public.heartbeat_tick_lane_v1
  FOR SELECT TO sara_migration_admin USING (pg_trigger_depth() > 0);

CREATE FUNCTION public.heartbeat_lane_hourly_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
DECLARE
  cutoff timestamptz := date_trunc('hour', now() - interval '8 days', 'UTC');
BEGIN
  INSERT INTO public.heartbeat_tick_lane_hourly_v1 AS rollup (
    lane_key, hour, row_count, ran_count, skipped_count, claimed_sum, errors_sum,
    last_ran_at, last_claimed_at, last_error_at
  )
  SELECT coalesce(lane, ''), date_trunc('hour', created_at, 'UTC'),
         count(*)::int, count(*) FILTER (WHERE status = 'ran')::int,
         count(*) FILTER (WHERE status = 'skipped')::int,
         sum(coalesce(claimed::int, 0)), sum(coalesce(errors::int, 0)),
         max(created_at) FILTER (WHERE status = 'ran'),
         max(created_at) FILTER (WHERE coalesce(claimed::int, 0) > 0),
         max(created_at) FILTER (WHERE coalesce(errors::int, 0) > 0)
  FROM new_rows
  WHERE created_at >= cutoff
  GROUP BY 1, 2
  ORDER BY 2, 1
  ON CONFLICT (hour, lane_key) DO UPDATE SET
    row_count = rollup.row_count + excluded.row_count,
    ran_count = rollup.ran_count + excluded.ran_count,
    skipped_count = rollup.skipped_count + excluded.skipped_count,
    claimed_sum = rollup.claimed_sum + excluded.claimed_sum,
    errors_sum = rollup.errors_sum + excluded.errors_sum,
    last_ran_at = greatest(rollup.last_ran_at, excluded.last_ran_at),
    last_claimed_at = greatest(rollup.last_claimed_at, excluded.last_claimed_at),
    last_error_at = greatest(rollup.last_error_at, excluded.last_error_at);

  -- Another transaction can still be repairing a just-expired hour.
  WITH expired AS (
    SELECT hour, lane_key
    FROM public.heartbeat_tick_lane_hourly_v1
    WHERE hour < cutoff
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.heartbeat_tick_lane_hourly_v1 AS rollup
  USING expired
  WHERE rollup.hour = expired.hour AND rollup.lane_key = expired.lane_key;
  RETURN NULL;
END
$fn$;

CREATE FUNCTION public.heartbeat_lane_hourly_repair_group(target_hour timestamptz, target_lane_key text)
RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $fn$
DECLARE
  measured record;
BEGIN
  PERFORM 1 FROM public.heartbeat_tick_lane_hourly_v1
  WHERE hour = target_hour AND lane_key = target_lane_key
  FOR UPDATE;

  IF NOT FOUND THEN
    -- A moved row can create a group. Acquire the same row lock as INSERT, even
    -- when a concurrent writer creates the row between the lock and this upsert.
    INSERT INTO public.heartbeat_tick_lane_hourly_v1 AS rollup
      (hour, lane_key, row_count, ran_count, skipped_count, claimed_sum, errors_sum)
    VALUES (target_hour, target_lane_key, 0, 0, 0, 0, 0)
    ON CONFLICT (hour, lane_key) DO UPDATE SET row_count = rollup.row_count;
  END IF;

  -- This statement gets a fresh snapshot after obtaining the group lock. The
  -- empty key includes NULL, using separate indexable comparisons under RLS.
  SELECT count(*)::int AS row_count,
         count(*) FILTER (WHERE status = 'ran')::int AS ran_count,
         count(*) FILTER (WHERE status = 'skipped')::int AS skipped_count,
         coalesce(sum(coalesce(claimed::int, 0)), 0) AS claimed_sum,
         coalesce(sum(coalesce(errors::int, 0)), 0) AS errors_sum,
         max(created_at) FILTER (WHERE status = 'ran') AS last_ran_at,
         max(created_at) FILTER (WHERE coalesce(claimed::int, 0) > 0) AS last_claimed_at,
         max(created_at) FILTER (WHERE coalesce(errors::int, 0) > 0) AS last_error_at
  INTO measured
  FROM (
    SELECT status, claimed, errors, created_at
    FROM public.heartbeat_tick_lane_v1
    WHERE lane = target_lane_key
      AND created_at >= target_hour AND created_at < target_hour + interval '1 hour'
    UNION ALL
    SELECT status, claimed, errors, created_at
    FROM public.heartbeat_tick_lane_v1
    WHERE target_lane_key = '' AND lane IS NULL
      AND created_at >= target_hour AND created_at < target_hour + interval '1 hour'
  ) AS lane_rows;

  IF measured.row_count = 0 THEN
    DELETE FROM public.heartbeat_tick_lane_hourly_v1
    WHERE hour = target_hour AND lane_key = target_lane_key;
  ELSE
    UPDATE public.heartbeat_tick_lane_hourly_v1
    SET row_count = measured.row_count,
        ran_count = measured.ran_count,
        skipped_count = measured.skipped_count,
        claimed_sum = measured.claimed_sum,
        errors_sum = measured.errors_sum,
        last_ran_at = measured.last_ran_at,
        last_claimed_at = measured.last_claimed_at,
        last_error_at = measured.last_error_at
    WHERE hour = target_hour AND lane_key = target_lane_key;
  END IF;
END
$fn$;

CREATE FUNCTION public.heartbeat_lane_hourly_repair() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
DECLARE
  cutoff timestamptz := date_trunc('hour', now() - interval '8 days', 'UTC');
  affected record;
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    TRUNCATE public.heartbeat_tick_lane_hourly_v1;
  ELSIF TG_OP = 'UPDATE' THEN
    -- Cursor and skip metadata do not enter the hourly counts or maxima.
    FOR affected IN
      WITH changed_rows AS (
        (SELECT lane, created_at, status, claimed, errors FROM old_rows WHERE created_at >= cutoff
         EXCEPT ALL
         SELECT lane, created_at, status, claimed, errors FROM new_rows WHERE created_at >= cutoff)
        UNION ALL
        (SELECT lane, created_at, status, claimed, errors FROM new_rows WHERE created_at >= cutoff
         EXCEPT ALL
         SELECT lane, created_at, status, claimed, errors FROM old_rows WHERE created_at >= cutoff)
      )
      SELECT DISTINCT coalesce(lane, '') AS lane_key, date_trunc('hour', created_at, 'UTC') AS hour
      FROM changed_rows ORDER BY hour, lane_key
    LOOP
      PERFORM public.heartbeat_lane_hourly_repair_group(affected.hour, affected.lane_key);
    END LOOP;
  ELSE
    FOR affected IN
      SELECT DISTINCT coalesce(lane, '') AS lane_key, date_trunc('hour', created_at, 'UTC') AS hour
      FROM old_rows WHERE created_at >= cutoff ORDER BY hour, lane_key
    LOOP
      PERFORM public.heartbeat_lane_hourly_repair_group(affected.hour, affected.lane_key);
    END LOOP;
  END IF;
  RETURN NULL;
END
$fn$;

ALTER FUNCTION public.heartbeat_lane_hourly_insert() OWNER TO sara_migration_admin;
ALTER FUNCTION public.heartbeat_lane_hourly_repair() OWNER TO sara_migration_admin;
ALTER FUNCTION public.heartbeat_lane_hourly_repair_group(timestamptz, text) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.heartbeat_lane_hourly_insert(), public.heartbeat_lane_hourly_repair(),
  public.heartbeat_lane_hourly_repair_group(timestamptz, text)
  FROM PUBLIC, anon, authenticated, sara_app, service_role;

CREATE TRIGGER heartbeat_lane_hourly_insert AFTER INSERT ON public.heartbeat_tick_lane_v1
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT
  EXECUTE FUNCTION public.heartbeat_lane_hourly_insert();
CREATE TRIGGER heartbeat_lane_hourly_delete AFTER DELETE ON public.heartbeat_tick_lane_v1
  REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT
  EXECUTE FUNCTION public.heartbeat_lane_hourly_repair();
CREATE TRIGGER heartbeat_lane_hourly_update AFTER UPDATE ON public.heartbeat_tick_lane_v1
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT
  EXECUTE FUNCTION public.heartbeat_lane_hourly_repair();
CREATE TRIGGER heartbeat_lane_hourly_truncate AFTER TRUNCATE ON public.heartbeat_tick_lane_v1
  FOR EACH STATEMENT EXECUTE FUNCTION public.heartbeat_lane_hourly_repair();
ALTER TABLE public.heartbeat_tick_lane_v1 FORCE ROW LEVEL SECURITY;

-- Keep the existing signature, invoker rights, owner, search_path and grants.
CREATE OR REPLACE FUNCTION public.process_overview_counter_drift()
RETURNS TABLE (source text, tenant_id uuid, group_key text, counter_count bigint, live_count bigint, counter_time timestamptz, live_time timestamptz)
LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $fn$
  WITH sync_live AS (
    SELECT s.tenant_id,coalesce(s.status,'') status,count(*) n,max(coalesce(s.finished_at,s.started_at)) activity
    FROM public.sync_run s GROUP BY s.tenant_id,coalesce(s.status,'')
  ), email_live AS (
    SELECT e.tenant_id,e.source_account_id,count(*) n,max(e.ingested_at) activity
    FROM public.email_message e WHERE e.source_account_id IS NOT NULL GROUP BY e.tenant_id,e.source_account_id
  ), heartbeat_live AS (
    SELECT coalesce(lane, '') AS lane_key, date_trunc('hour', created_at, 'UTC') AS hour,
           count(*) AS row_count, count(*) FILTER (WHERE status = 'ran') AS ran_count,
           count(*) FILTER (WHERE status = 'skipped') AS skipped_count,
           sum(coalesce(claimed::int, 0)) AS claimed_sum, sum(coalesce(errors::int, 0)) AS errors_sum,
           max(created_at) FILTER (WHERE status = 'ran') AS last_ran_at,
           max(created_at) FILTER (WHERE coalesce(claimed::int, 0) > 0) AS last_claimed_at,
           max(created_at) FILTER (WHERE coalesce(errors::int, 0) > 0) AS last_error_at
    FROM public.heartbeat_tick_lane_v1
    WHERE created_at >= date_trunc('hour', now() - interval '7 days', 'UTC') + interval '1 hour'
      AND created_at < date_trunc('hour', now(), 'UTC')
    GROUP BY 1, 2
  ), heartbeat_rollup AS (
    SELECT * FROM public.heartbeat_tick_lane_hourly_v1
    WHERE hour >= date_trunc('hour', now() - interval '7 days', 'UTC') + interval '1 hour'
      AND hour < date_trunc('hour', now(), 'UTC')
  )
  SELECT 'sync_run'::text,coalesce(c.tenant_id,l.tenant_id),coalesce(c.status,l.status),c.run_count,l.n,c.last_activity_at,l.activity
  FROM public.sync_run_counter c FULL JOIN sync_live l ON c.tenant_id=l.tenant_id AND c.status=l.status
  WHERE c.run_count IS DISTINCT FROM l.n OR c.last_activity_at IS DISTINCT FROM l.activity
  UNION ALL
  SELECT 'email_message'::text,coalesce(c.tenant_id,l.tenant_id),coalesce(c.source_account_id,l.source_account_id)::text,c.row_count,l.n,c.latest_ingested_at,l.activity
  FROM public.email_message_account_counter c FULL JOIN email_live l ON c.tenant_id=l.tenant_id AND c.source_account_id=l.source_account_id
  WHERE c.row_count IS DISTINCT FROM l.n OR c.latest_ingested_at IS DISTINCT FROM l.activity
  UNION ALL
  SELECT 'heartbeat_tick_lane_hourly_v1'::text, NULL::uuid,
         concat(coalesce(c.lane_key, l.lane_key), '/', coalesce(c.hour, l.hour) AT TIME ZONE 'UTC'),
         c.row_count::bigint, l.row_count,
         greatest(c.last_ran_at, c.last_claimed_at, c.last_error_at),
         greatest(l.last_ran_at, l.last_claimed_at, l.last_error_at)
  FROM heartbeat_rollup c FULL JOIN heartbeat_live l USING (hour, lane_key)
  WHERE ROW(c.row_count::bigint, c.ran_count::bigint, c.skipped_count::bigint, c.claimed_sum, c.errors_sum,
            c.last_ran_at, c.last_claimed_at, c.last_error_at)
     IS DISTINCT FROM
        ROW(l.row_count, l.ran_count, l.skipped_count, l.claimed_sum, l.errors_sum,
            l.last_ran_at, l.last_claimed_at, l.last_error_at)
$fn$;

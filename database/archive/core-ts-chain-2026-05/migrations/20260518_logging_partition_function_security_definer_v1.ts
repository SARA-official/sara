/**
 * Logging partition function security definer v1.
 *
 * The app role can write audit and interaction logs, but it must not have
 * broad CREATE privileges on the public schema. Runtime partition maintenance
 * therefore needs a narrow, whitelisted SECURITY DEFINER helper.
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
END
$function$;

REVOKE ALL ON FUNCTION public.create_monthly_partition(TEXT, DATE) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_monthly_partition(TEXT, DATE) TO sara_app;
`

export const down = `
CREATE OR REPLACE FUNCTION public.create_monthly_partition(target_table TEXT, partition_month DATE)
RETURNS VOID
LANGUAGE plpgsql
SET search_path = public
AS $function$
DECLARE
  start_ts TIMESTAMPTZ;
  end_ts TIMESTAMPTZ;
  partition_name TEXT;
BEGIN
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
END
$function$;

GRANT EXECUTE ON FUNCTION public.create_monthly_partition(TEXT, DATE) TO sara_app;
`

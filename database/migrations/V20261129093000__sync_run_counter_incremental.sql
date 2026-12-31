-- Integration prebuilds this index without blocking sync writers:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sync_run_counter_status_activity_v1 ON public.sync_run (tenant_id, status, (coalesce(finished_at, started_at)) DESC NULLS LAST);
-- Flyway records the prebuilt index transactionally.
SET LOCAL lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS idx_sync_run_counter_status_activity_v1
  ON public.sync_run (tenant_id, status, (coalesce(finished_at, started_at)) DESC NULLS LAST);

-- Keep the original signature, invoker security, owner, search_path and grants.
CREATE OR REPLACE FUNCTION public.process_sync_counter_delta(p_tenant uuid, p_status text, p_delta bigint,
  p_old_activity timestamptz, p_new_activity timestamptz, p_error text) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $fn$
DECLARE current_max timestamptz; repaired timestamptz; repaired_null timestamptz;
BEGIN
  INSERT INTO public.sync_run_counter AS c(tenant_id,status,run_count,last_activity_at,last_error_at,last_error_message)
  VALUES(p_tenant,coalesce(p_status,''),p_delta,p_new_activity,
    CASE WHEN p_error IS NOT NULL THEN p_new_activity END,p_error)
  ON CONFLICT (tenant_id,status) DO UPDATE SET
    run_count = c.run_count + EXCLUDED.run_count,
    last_activity_at = greatest(c.last_activity_at,EXCLUDED.last_activity_at),
    last_error_message = CASE WHEN EXCLUDED.last_error_at IS NOT NULL AND
       (c.last_error_at IS NULL OR EXCLUDED.last_error_at >= c.last_error_at)
       THEN EXCLUDED.last_error_message ELSE c.last_error_message END,
    last_error_at = greatest(c.last_error_at,EXCLUDED.last_error_at)
  RETURNING last_activity_at INTO current_max;
  IF p_old_activity IS NOT NULL AND p_old_activity = current_max
     AND (p_delta <> 0 OR p_old_activity IS DISTINCT FROM p_new_activity) THEN
    -- A bare status equality can cross the source table's RLS security barrier.
    -- Empty and NULL statuses share one counter and must both be considered.
    IF coalesce(p_status,'') = '' THEN
      SELECT coalesce(finished_at,started_at) INTO repaired FROM public.sync_run
        WHERE tenant_id=p_tenant AND status=''
        ORDER BY coalesce(finished_at,started_at) DESC NULLS LAST LIMIT 1;
      SELECT coalesce(finished_at,started_at) INTO repaired_null FROM public.sync_run
        WHERE tenant_id=p_tenant AND status IS NULL
        ORDER BY coalesce(finished_at,started_at) DESC NULLS LAST LIMIT 1;
      repaired := greatest(repaired,repaired_null);
    ELSE
      SELECT coalesce(finished_at,started_at) INTO repaired FROM public.sync_run
        WHERE tenant_id=p_tenant AND status=p_status
        ORDER BY coalesce(finished_at,started_at) DESC NULLS LAST LIMIT 1;
    END IF;
    UPDATE public.sync_run_counter SET last_activity_at=repaired
      WHERE tenant_id=p_tenant AND status=coalesce(p_status,'');
  END IF;
  DELETE FROM public.sync_run_counter WHERE tenant_id=p_tenant AND status=coalesce(p_status,'') AND run_count=0;
END $fn$;

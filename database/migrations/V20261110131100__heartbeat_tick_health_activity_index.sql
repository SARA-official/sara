-- 21.10 load: `select ... from heartbeat_tick_health order by coalesce(finished_at, created_at) desc limit 1`
-- (RunInventoryService / ProcessOverviewService, called per tenant by the pipeline monitor) had no usable index and
-- ran a parallel sequential scan over ~280k rows / 768 MB per call (measured 14.3 s on Demo, 10.11.2026 17:17).
-- Additive expression index matching the query's sort key; no data or behaviour change.
SET LOCAL lock_timeout='5s';
CREATE INDEX IF NOT EXISTS idx_heartbeat_tick_health_activity
  ON public.heartbeat_tick_health ((COALESCE(finished_at, created_at)) DESC);

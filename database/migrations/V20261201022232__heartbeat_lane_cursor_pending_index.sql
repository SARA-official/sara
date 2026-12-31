-- Find a lane's latest retained cursor or prove that none exists.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_heartbeat_tick_lane_v1_cursor
  ON public.heartbeat_tick_lane_v1 (lane, tick_created_at DESC, tick_id DESC)
  WHERE cursor_value IS NOT NULL;

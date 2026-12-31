-- Seed retained ticks after the trigger starts maintaining new writes.
SET LOCAL lock_timeout = '5s';

-- These column grants exist only inside this Flyway transaction. The existing migration
-- executor can assume the definer role, which keeps FORCE RLS in place and avoids DDL locks
-- on the live relations during the seed.
GRANT SELECT (id, created_at, lanes, lanes_projected), UPDATE (lanes_projected)
  ON public.heartbeat_tick_health TO sara_rls_definer;
GRANT SELECT (tick_id, tick_created_at, lane, cursor_value), UPDATE (cursor_value),
      INSERT (tick_id, tick_created_at, created_at, lane, status, claimed, errors, skip_reason, cursor_value)
  ON public.heartbeat_tick_lane_v1 TO sara_rls_definer;
SET LOCAL ROLE sara_rls_definer;

WITH cursor_ticks AS MATERIALIZED (
  SELECT tick.id, tick.created_at, tick.lanes, tick.lanes_projected
  FROM public.heartbeat_tick_health AS tick
  WHERE EXISTS (
    SELECT 1
    FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(tick.lanes) = 'array' THEN tick.lanes ELSE '[]'::jsonb END
    ) AS lane(value)
    WHERE lane.value->>'lane' IS NOT NULL AND lane.value->'cursor' IS NOT NULL
  )
  -- Match the source-first locking order of the dispatch writer and S33 backfill.
  ORDER BY tick.created_at, tick.id
  FOR NO KEY UPDATE OF tick
), cursor_states AS MATERIALIZED (
  SELECT tick.id, tick.created_at, tick.lanes_projected, state.lane, state.cursor_value
  FROM cursor_ticks AS tick
  CROSS JOIN LATERAL (
    SELECT DISTINCT ON (l.value->>'lane')
           l.value->>'lane' AS lane, l.value->'cursor' AS cursor_value
    FROM jsonb_array_elements(tick.lanes) WITH ORDINALITY AS l(value, ordinality)
    WHERE l.value->>'lane' IS NOT NULL AND l.value->'cursor' IS NOT NULL
    ORDER BY l.value->>'lane', l.ordinality
  ) AS state
), filled_existing AS (
  UPDATE public.heartbeat_tick_lane_v1 AS projection
  SET cursor_value = state.cursor_value
  FROM cursor_states AS state
  WHERE state.lanes_projected IS TRUE
    AND projection.tick_id = state.id
    AND projection.tick_created_at = state.created_at
    AND projection.lane = state.lane
    AND projection.cursor_value IS DISTINCT FROM state.cursor_value
), marked_ticks AS (
  UPDATE public.heartbeat_tick_health AS tick
  SET lanes_projected = true
  FROM cursor_ticks AS source
  WHERE source.lanes_projected IS NULL
    AND tick.id = source.id AND tick.created_at = source.created_at
    AND tick.lanes_projected IS NULL
  RETURNING source.id, source.created_at, source.lanes
)
-- Older cursor-bearing ticks can lack all S33 rows. Move their complete lane set
-- from the inventory's JSON fallback to the projection in the same transaction.
INSERT INTO public.heartbeat_tick_lane_v1 (
  tick_id, tick_created_at, created_at, lane, status, claimed, errors, skip_reason, cursor_value
)
SELECT tick.id, tick.created_at, tick.created_at, l.value->>'lane', l.value->>'status',
       l.value->>'claimed', l.value->>'errors', l.value->>'skip_reason', state.cursor_value
FROM marked_ticks AS tick
CROSS JOIN LATERAL jsonb_array_elements(tick.lanes) AS l(value)
LEFT JOIN cursor_states AS state
  ON state.id = tick.id AND state.created_at = tick.created_at AND state.lane = l.value->>'lane';

SET LOCAL ROLE sara_migration_admin;
REVOKE SELECT (id, created_at, lanes, lanes_projected), UPDATE (lanes_projected)
  ON public.heartbeat_tick_health FROM sara_rls_definer;
REVOKE SELECT (tick_id, tick_created_at, lane, cursor_value), UPDATE (cursor_value),
       INSERT (tick_id, tick_created_at, created_at, lane, status, claimed, errors, skip_reason, cursor_value)
  ON public.heartbeat_tick_lane_v1 FROM sara_rls_definer;

-- Keep the cursor with its existing retained tick projection.
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.heartbeat_tick_lane_v1 ADD COLUMN cursor_value jsonb;

CREATE OR REPLACE FUNCTION public.project_heartbeat_tick_lanes_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  DELETE FROM public.heartbeat_tick_lane_v1
  WHERE tick_id = NEW.id AND tick_created_at = NEW.created_at;

  INSERT INTO public.heartbeat_tick_lane_v1 (
    tick_id, tick_created_at, created_at, lane, status, claimed, errors, skip_reason, cursor_value
  )
  SELECT NEW.id, NEW.created_at, NEW.created_at, l.value->>'lane', l.value->>'status',
         l.value->>'claimed', l.value->>'errors', l.value->>'skip_reason',
         -- Prefer the first array entry with a cursor property, including a JSON null.
         first_value(l.value->'cursor') OVER (
           PARTITION BY l.value->>'lane'
           ORDER BY (l.value->'cursor' IS NULL), l.ordinality
         )
  FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof(NEW.lanes) = 'array' THEN NEW.lanes ELSE '[]'::jsonb END
  ) WITH ORDINALITY AS l(value, ordinality);

  UPDATE public.heartbeat_tick_health SET lanes_projected = true
  WHERE id = NEW.id AND created_at = NEW.created_at;
  RETURN NEW;
END $$;

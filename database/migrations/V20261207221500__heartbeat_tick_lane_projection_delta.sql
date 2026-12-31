-- A tick update should only repair the rollup groups whose projected rows changed.
CREATE OR REPLACE FUNCTION public.project_heartbeat_tick_lanes_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  obsolete_rows tid[];
  replacement_rows jsonb;
BEGIN
  WITH projected AS MATERIALIZED (
    SELECT NEW.created_at AS created_at, l.value->>'lane' AS lane,
           l.value->>'status' AS status, l.value->>'claimed' AS claimed,
           l.value->>'errors' AS errors, l.value->>'skip_reason' AS skip_reason,
           first_value(l.value->'cursor') OVER (
             PARTITION BY l.value->>'lane'
             ORDER BY (l.value->'cursor' IS NULL), l.ordinality
           ) AS cursor_value
    FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(NEW.lanes) = 'array' THEN NEW.lanes ELSE '[]'::jsonb END
    ) WITH ORDINALITY AS l(value, ordinality)
  ), stored AS MATERIALIZED (
    SELECT ctid, created_at, lane, status, claimed, errors, skip_reason, cursor_value
    FROM public.heartbeat_tick_lane_v1
    WHERE tick_id = NEW.id AND tick_created_at = NEW.created_at
  ), changed_lanes AS (
    -- Preserve multiplicities and distinguish a missing cursor from an explicit JSON null.
    SELECT DISTINCT lane
    FROM (
      (SELECT * FROM projected
       EXCEPT ALL
       SELECT created_at, lane, status, claimed, errors, skip_reason, cursor_value FROM stored)
      UNION ALL
      (SELECT created_at, lane, status, claimed, errors, skip_reason, cursor_value FROM stored
       EXCEPT ALL
       SELECT * FROM projected)
    ) AS difference
  )
  SELECT
    (SELECT array_agg(s.ctid) FROM stored AS s
     WHERE EXISTS (SELECT 1 FROM changed_lanes AS c WHERE c.lane IS NOT DISTINCT FROM s.lane)),
    (SELECT jsonb_agg(to_jsonb(p) || jsonb_build_object('has_cursor', p.cursor_value IS NOT NULL))
     FROM projected AS p
     WHERE EXISTS (SELECT 1 FROM changed_lanes AS c WHERE c.lane IS NOT DISTINCT FROM p.lane))
  INTO obsolete_rows, replacement_rows;

  -- The existing DELETE repair sees the post-delete group before INSERT adds new rows.
  IF obsolete_rows IS NOT NULL THEN
    DELETE FROM public.heartbeat_tick_lane_v1
    WHERE tick_id = NEW.id AND tick_created_at = NEW.created_at AND ctid = ANY(obsolete_rows);
  END IF;

  IF replacement_rows IS NOT NULL THEN
    INSERT INTO public.heartbeat_tick_lane_v1 (
      tick_id, tick_created_at, created_at, lane, status, claimed, errors, skip_reason, cursor_value
    )
    SELECT NEW.id, NEW.created_at, p.created_at, p.lane, p.status, p.claimed, p.errors,
           p.skip_reason, CASE WHEN p.has_cursor THEN coalesce(p.cursor_value, 'null'::jsonb) END
    FROM jsonb_to_recordset(replacement_rows) AS p(
      created_at timestamptz, lane text, status text, claimed text,
      errors text, skip_reason text, cursor_value jsonb, has_cursor boolean
    );
  END IF;

  IF NEW.lanes_projected IS DISTINCT FROM true THEN
    UPDATE public.heartbeat_tick_health SET lanes_projected = true
    WHERE id = NEW.id AND created_at = NEW.created_at;
  END IF;
  RETURN NEW;
END $$;

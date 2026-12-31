-- 4.15: the shared Research run limit and every Research node timeout are 3 h.
-- Keep the database cap aligned with WorkPlanner validation. Existing rows
-- already satisfy this wider range; no data, ownership, RLS or grants change.
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.workplanner_node
  DROP CONSTRAINT workplanner_node_timeout_check,
  ADD CONSTRAINT workplanner_node_timeout_check
    CHECK (timeout_ms >= 100 AND timeout_ms <= 10800000);

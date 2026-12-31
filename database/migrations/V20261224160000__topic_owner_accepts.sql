-- Who accepts the orders of a Thema is inherited from the Themen above it, like the release by the
-- owner. So a Thema needs a way to say "here the owner accepts himself" below one that names an employee.
-- Additive only. The running older release never reads the column; an employee named by it wins.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

ALTER TABLE public.work_topic
  ADD COLUMN owner_accepts boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN public.work_topic.owner_accepts IS
  'The owner accepts here himself, whatever the Themen above say. Without it and without acceptor_agent_id the main parent answers; nobody at all = the owner.';
COMMENT ON COLUMN public.work_topic.acceptor_agent_id IS
  'Employee who accepts orders of this Thema and of those below it that name nobody. NULL = see owner_accepts.';

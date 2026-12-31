-- States of an order between "built" and "done": accepted by an employee, then released by the owner.
-- Additive only. The running older release never reads these columns; an order it accepts has no
-- owner_release and counts as done, one it reopens loses it (trigger below).
-- lock_timeout makes the migration give up instead of queueing in front of live traffic; it can
-- simply be run again.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

-- Runs only when a result changes and there is something to clear; ordinary tasks never have one.
CREATE FUNCTION public.task_owner_release_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $release$
BEGIN
  NEW.owner_release := NULL;
  RETURN NEW;
END
$release$;
REVOKE ALL ON FUNCTION public.task_owner_release_v1() FROM PUBLIC, anon, authenticated, service_role;

ALTER TABLE public.initiative
  ADD COLUMN automatic_acceptance boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN public.initiative.automatic_acceptance IS
  'The named acceptor may begin as soon as an order is ready for acceptance, without being asked. Changed by the owner only; starts nobody.';

ALTER TABLE public.work_topic
  ADD COLUMN owner_release_required boolean;
COMMENT ON COLUMN public.work_topic.owner_release_required IS
  'Does the owner still release what an employee has accepted? NULL = as the main parent says; without any answer yes.';

ALTER TABLE public.task_link
  ADD COLUMN after_owner_release boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN public.task_link.after_owner_release IS
  'Kind "after" only: waits until the owner has released the predecessor. false = accepted is enough.';
GRANT UPDATE (after_owner_release) ON public.task_link TO sara_app;

ALTER TABLE public.delivery_acceptance_decision
  ADD COLUMN order_verdict jsonb;
COMMENT ON COLUMN public.delivery_acceptance_decision.order_verdict IS
  'Orders only: {"result": accepted | released | returned | faulty | reopened, "checks": [...]} with the checks as they stood.';

ALTER TABLE public.task
  ADD COLUMN owner_release text,
  ADD COLUMN owner_release_required boolean,
  ADD CONSTRAINT task_owner_release_check CHECK (owner_release IN ('pending', 'released', 'not_needed'));
COMMENT ON COLUMN public.task.owner_release IS
  'Accepted orders only: pending = an employee has accepted, the owner has not looked yet; released = by the owner; not_needed = the setting said so at that moment.';
COMMENT ON COLUMN public.task.owner_release_required IS 'As on work_topic, for this order. NULL = as its main Thema says.';
CREATE TRIGGER task_owner_release BEFORE UPDATE OF outcome ON public.task
  FOR EACH ROW WHEN (NEW.owner_release IS NOT NULL AND NEW.outcome IS DISTINCT FROM 'accepted')
  EXECUTE FUNCTION public.task_owner_release_v1();

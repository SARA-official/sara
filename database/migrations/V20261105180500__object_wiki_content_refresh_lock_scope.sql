-- Atomic-head replacement used to take projection-head locks before the tenant admission
-- epoch. Wiki publication takes those locks in the opposite order. The failing UPDATE stack
-- was invalidate_from_atomic_head -> invalidate_unit -> projection_refresh -> admission epoch.
-- Finish this derived work at source COMMIT, taking epoch -> projection heads like the worker.
-- Source/head/transition writes, invalidation and refresh still commit or roll back together.
-- Hard source/privacy invalidation remains immediate; no admission fence or grant is removed.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

CREATE OR REPLACE FUNCTION public.object_projection_invalidate_from_atomic_head_v1()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF OLD.current_unit_id IS DISTINCT FROM NEW.current_unit_id
    OR OLD.contradiction_group_id IS DISTINCT FROM NEW.contradiction_group_id
    OR OLD.exposure_state IS DISTINCT FROM NEW.exposure_state THEN
    -- Acquire the same tenant fence as a publisher BEFORE invalidate_unit locks any page.
    -- Advance it even when no page exists yet: a worker may be generating the first page
    -- from the prior Atomic Unit selection. Do not replace this with an unfenced refresh.
    PERFORM public.object_wiki_refresh_admission_v1(
      NEW.tenant_id, 'object_ref', NEW.subject_object_ref_id, NULL, NULL);
    IF NEW.primary_scope_object_ref_id IS DISTINCT FROM NEW.subject_object_ref_id THEN
      PERFORM public.object_wiki_refresh_admission_v1(
        NEW.tenant_id, 'object_ref', NEW.primary_scope_object_ref_id, NULL, NULL);
    END IF;
    PERFORM public.object_projection_invalidate_unit_v1(
      NEW.tenant_id,
      NEW.workspace_key,
      COALESCE(OLD.current_unit_id, NEW.current_unit_id),
      NEW.subject_object_ref_id,
      NEW.primary_scope_object_ref_id,
      NEW.winning_operation_id
    );
  END IF;
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.object_projection_invalidate_from_atomic_head_v1()
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.object_projection_invalidate_from_atomic_head_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

-- Deferred constraint triggers are AFTER ROW triggers. Keep the original change predicate;
-- they do not support UPDATE OF. Every queued lifecycle event retains its operation identity.
DROP TRIGGER atomic_unit_projection_lifecycle_v1 ON public.atomic_unit_head;
CREATE CONSTRAINT TRIGGER atomic_unit_projection_lifecycle_v1
AFTER UPDATE ON public.atomic_unit_head
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
WHEN (OLD.current_unit_id IS DISTINCT FROM NEW.current_unit_id
  OR OLD.contradiction_group_id IS DISTINCT FROM NEW.contradiction_group_id
  OR OLD.exposure_state IS DISTINCT FROM NEW.exposure_state)
EXECUTE FUNCTION public.object_projection_invalidate_from_atomic_head_v1();

-- Inserts and same-head reassessments have a separate soft-refresh path. It must not take
-- the epoch early either. Its existing OLD/NEW guard excludes lifecycle changes above.
DROP TRIGGER object_wiki_atomic_head_refresh_requested ON public.atomic_unit_head;
CREATE CONSTRAINT TRIGGER object_wiki_atomic_head_refresh_requested
AFTER INSERT OR UPDATE ON public.atomic_unit_head
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION public.object_wiki_atomic_head_refresh_requested_v1();

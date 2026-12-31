-- Explicit handover receipts remain owner-private; attachment access is unchanged.
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.work_capture
  ADD COLUMN handover_history jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD CONSTRAINT work_capture_handover_history_array_check
    CHECK (jsonb_typeof(handover_history) = 'array');

ALTER TABLE public.work_capture DROP CONSTRAINT work_capture_state_check;
ALTER TABLE public.work_capture ADD CONSTRAINT work_capture_state_check
  CHECK (state IN ('in_box', 'made_todo', 'kept_note', 'handed_over'));

ALTER TABLE public.work_capture DROP CONSTRAINT work_capture_destination_check;
ALTER TABLE public.work_capture ADD CONSTRAINT work_capture_destination_check CHECK (
  (state = 'in_box' AND destination_task_id IS NULL AND destination_note_id IS NULL
    AND destination_label IS NULL AND disposition_at IS NULL)
  OR
  (state IN ('made_todo', 'handed_over') AND destination_task_id IS NOT NULL
    AND destination_note_id IS NULL AND destination_label IS NOT NULL AND disposition_at IS NOT NULL)
  OR
  (state = 'kept_note' AND destination_task_id IS NULL AND destination_note_id IS NOT NULL
    AND destination_label IS NOT NULL AND disposition_at IS NOT NULL)
);

GRANT UPDATE (handover_history) ON public.work_capture TO sara_app;
COMMENT ON COLUMN public.work_capture.handover_history IS
  'Owner-private canonical handover and Undo receipts. No attachment sharing or AI processing authorization is conferred.';

-- Internal origin/touch proof is not an API field and grants no capture or attachment access.
ALTER TABLE public.task ADD COLUMN work_capture_handover jsonb;
ALTER TABLE public.task ADD CONSTRAINT task_work_capture_handover_shape_check CHECK (
  work_capture_handover IS NULL OR (
    jsonb_typeof(work_capture_handover) = 'object'
    AND work_capture_handover ?& ARRAY['capture_id','request_id','touched']
    AND jsonb_typeof(work_capture_handover -> 'capture_id') = 'string'
    AND jsonb_typeof(work_capture_handover -> 'request_id') = 'string'
    AND jsonb_typeof(work_capture_handover -> 'touched') = 'boolean'
  )
);
GRANT INSERT (work_capture_handover), UPDATE (work_capture_handover) ON public.task TO sara_app;

CREATE FUNCTION public.mark_work_capture_handover_task_touch_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
BEGIN
  IF OLD.work_capture_handover IS NULL THEN
    IF NEW.work_capture_handover IS NOT NULL THEN
      RAISE EXCEPTION 'Handover origin cannot be attached after task creation' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.work_capture_handover IS NULL
     OR NEW.work_capture_handover -> 'capture_id' IS DISTINCT FROM OLD.work_capture_handover -> 'capture_id'
     OR NEW.work_capture_handover -> 'request_id' IS DISTINCT FROM OLD.work_capture_handover -> 'request_id' THEN
    RAISE EXCEPTION 'Handover origin is immutable' USING ERRCODE = '23514';
  END IF;
  -- Timestamps alone do not prove recipient work. Every other canonical Task field does.
  IF OLD.work_capture_handover ->> 'touched' = 'true'
     OR (to_jsonb(NEW) - ARRAY['work_capture_handover','updated_at','created_at'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['work_capture_handover','updated_at','created_at']) THEN
    NEW.work_capture_handover := jsonb_set(NEW.work_capture_handover, '{touched}', 'true'::jsonb);
  END IF;
  RETURN NEW;
END $$;
ALTER FUNCTION public.mark_work_capture_handover_task_touch_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.mark_work_capture_handover_task_touch_v1() FROM PUBLIC;
CREATE TRIGGER mark_work_capture_handover_task_touch_v1 BEFORE UPDATE ON public.task
FOR EACH ROW EXECUTE FUNCTION public.mark_work_capture_handover_task_touch_v1();

CREATE FUNCTION public.mark_work_capture_handover_child_touch_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE parent_id uuid; parent_marker jsonb; parent_deleted_at timestamptz;
BEGIN
  IF TG_ARGV[0] = 'session_id' THEN
    SELECT source_entity_id INTO parent_id FROM public.agent_session
      WHERE id = NEW.session_id AND tenant_id = NEW.tenant_id AND source_entity_type = 'task';
  ELSE
    parent_id := (to_jsonb(NEW) ->> TG_ARGV[0])::uuid;
  END IF;
  IF parent_id IS NULL THEN RETURN NEW; END IF;
  -- The unlocked marker probe makes ordinary Tasks a no-op. Marked Tasks serialize with Undo.
  SELECT work_capture_handover INTO parent_marker FROM public.task
    WHERE id = parent_id AND tenant_id = NEW.tenant_id;
  IF parent_marker IS NULL THEN RETURN NEW; END IF;
  SELECT work_capture_handover, deleted_at INTO parent_marker, parent_deleted_at FROM public.task
    WHERE id = parent_id AND tenant_id = NEW.tenant_id FOR UPDATE;
  IF parent_deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'The handover task has already been undone or deleted' USING ERRCODE = '23514';
  END IF;
  UPDATE public.task SET work_capture_handover = jsonb_set(parent_marker, '{touched}', 'true'::jsonb)
    WHERE id = parent_id AND tenant_id = NEW.tenant_id;
  RETURN NEW;
END $$;
ALTER FUNCTION public.mark_work_capture_handover_child_touch_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.mark_work_capture_handover_child_touch_v1() FROM PUBLIC;
CREATE TRIGGER mark_work_capture_handover_child_touch_v1 BEFORE INSERT ON public.task_comment
FOR EACH ROW EXECUTE FUNCTION public.mark_work_capture_handover_child_touch_v1('task_id');
CREATE TRIGGER mark_work_capture_handover_child_touch_v1 BEFORE INSERT ON public.task_result
FOR EACH ROW EXECUTE FUNCTION public.mark_work_capture_handover_child_touch_v1('task_id');
CREATE TRIGGER mark_work_capture_handover_child_touch_v1 BEFORE INSERT ON public.task_subtask
FOR EACH ROW EXECUTE FUNCTION public.mark_work_capture_handover_child_touch_v1('task_id');
CREATE TRIGGER mark_work_capture_handover_child_touch_v1 BEFORE INSERT ON public.task_responsibility_mandate
FOR EACH ROW EXECUTE FUNCTION public.mark_work_capture_handover_child_touch_v1('task_id');
CREATE TRIGGER mark_work_capture_handover_child_touch_v1 BEFORE INSERT ON public.task
FOR EACH ROW EXECUTE FUNCTION public.mark_work_capture_handover_child_touch_v1('parent_task_id');

CREATE TRIGGER mark_work_capture_handover_run_touch_v1 BEFORE INSERT ON public.agent_session_run
FOR EACH ROW EXECUTE FUNCTION public.mark_work_capture_handover_child_touch_v1('session_id');

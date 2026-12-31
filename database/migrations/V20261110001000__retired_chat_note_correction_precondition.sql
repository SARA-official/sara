-- Retired owned notebook correction uses the real lifecycle revision, not invented heads.
-- Keep the CHECK row-local (including for historical audit rows and restore). A narrowly
-- scoped INSERT guard checks current retirement; AU7 still performs its original final CAS,
-- ownership/source/NoAI admission, source-bearing replacement, and supersession transaction.
SET LOCAL lock_timeout = '2s';

CREATE FUNCTION public.atomic_unit_retired_chat_note_correct_guard_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $guard$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.atomic_unit unit
    JOIN public.atomic_unit_trash trash
      ON trash.tenant_id = unit.tenant_id AND trash.workspace_key = unit.workspace_key
      AND trash.unit_id = unit.id
    CROSS JOIN LATERAL (
      SELECT event.unit_sequence, event.next_state, event.transition_type, event.affected_head_key
      FROM public.atomic_unit_transition event
      WHERE event.tenant_id = unit.tenant_id AND event.workspace_key = unit.workspace_key
        AND event.unit_id = unit.id
      ORDER BY event.unit_sequence DESC LIMIT 1
    ) latest
    CROSS JOIN LATERAL (
      SELECT event.next_state, event.transition_type
      FROM public.atomic_unit_transition event
      WHERE event.tenant_id = unit.tenant_id AND event.workspace_key = unit.workspace_key
        AND event.unit_id = unit.id AND event.affected_head_key IS NULL
      ORDER BY event.unit_sequence DESC LIMIT 1
    ) root
    WHERE unit.tenant_id = NEW.tenant_id AND unit.id = NEW.target_id
      AND unit.workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
      AND unit.label_key = 'sara.chat_note'
      AND trash.deleted_at IS NOT NULL AND trash.deleted_by = NEW.actor_user_id
      AND trash.lifecycle_changed
      AND latest.unit_sequence = NEW.expected_revision
      AND latest.next_state = 'inactive' AND latest.transition_type = 'user_retract'
      AND latest.affected_head_key IS NOT NULL
      AND root.next_state = 'invalidated' AND root.transition_type = 'user_retract'
      AND NOT EXISTS (
        SELECT 1 FROM public.atomic_unit_head head
        WHERE head.tenant_id = unit.tenant_id AND head.workspace_key = unit.workspace_key
          AND head.current_unit_id = unit.id
      )
  ) THEN
    RAISE EXCEPTION 'Headless notebook correction requires the current owned retirement revision'
      USING ERRCODE = '23514', CONSTRAINT = 'atomic_unit_governed_action_precondition_check',
        TABLE = 'atomic_unit_governed_action';
  END IF;
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION public.atomic_unit_retired_chat_note_correct_guard_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atomic_unit_retired_chat_note_correct_guard_v1() TO sara_app, service_role;

CREATE TRIGGER atomic_unit_retired_chat_note_correct_guard_v1
BEFORE INSERT ON public.atomic_unit_governed_action
FOR EACH ROW
WHEN (NEW.action = 'correct' AND NEW.target_kind = 'unit'
  AND COALESCE(NEW.scope_json->>'labelKey' = 'sara.chat_note', false)
  AND NEW.expected_policy_revision IS NOT NULL
  AND NEW.expected_revision IS NOT NULL AND NEW.expected_revision > 0
  AND NEW.expected_head_versions = '{}'::jsonb)
EXECUTE FUNCTION public.atomic_unit_retired_chat_note_correct_guard_v1();

DO $migration$
DECLARE old_check text;
BEGIN
  SELECT pg_get_expr(conbin, conrelid) INTO STRICT old_check
  FROM pg_constraint
  WHERE conrelid = 'public.atomic_unit_governed_action'::regclass
    AND conname = 'atomic_unit_governed_action_precondition_check';
  ALTER TABLE public.atomic_unit_governed_action
    DROP CONSTRAINT atomic_unit_governed_action_precondition_check;
  EXECUTE 'ALTER TABLE public.atomic_unit_governed_action '
    || 'ADD CONSTRAINT atomic_unit_governed_action_precondition_check CHECK (('
    || old_check || ') OR (action = ''correct'' AND target_kind = ''unit'' '
    || 'AND COALESCE(scope_json->>''labelKey'' = ''sara.chat_note'', false) '
    || 'AND expected_policy_revision IS NOT NULL '
    || 'AND expected_revision IS NOT NULL AND expected_revision > 0 '
    || 'AND expected_head_versions = ''{}''::jsonb))';
END;
$migration$;

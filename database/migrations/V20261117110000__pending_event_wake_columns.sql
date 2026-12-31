-- Expose the small wake selectors without detoasting every payload
-- under RLS. Payloads remain authoritative; existing writers stay unchanged.
SET LOCAL lock_timeout = '5s';
SET LOCAL ROLE sara_migration_admin;

ALTER TABLE public.agent_session_pending_event
  ADD COLUMN cadence_key text,
  ADD COLUMN scheduled_due_at timestamptz,
  ADD COLUMN outcome text,
  ADD COLUMN attempt integer,
  ADD COLUMN admission_state text,
  ADD COLUMN alarm_due_at timestamptz,
  ADD COLUMN alarm_notified_at timestamptz;

CREATE FUNCTION public.agent_session_pending_event_wake_columns_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $function$
BEGIN
  IF NEW.event_type = 'proactive.wakeup' THEN
    SELECT payload.cadence_key, payload.scheduled_due_at, payload.outcome,
           payload.attempt, payload.admission_state, payload.alarm_due_at,
           payload.alarm_notified_at
      INTO NEW.cadence_key, NEW.scheduled_due_at, NEW.outcome,
           NEW.attempt, NEW.admission_state, NEW.alarm_due_at,
           NEW.alarm_notified_at
      FROM jsonb_to_record(NEW.event_payload) AS payload(
        cadence_key text, scheduled_due_at timestamptz, outcome text,
        attempt integer, admission_state text, alarm_due_at timestamptz,
        alarm_notified_at timestamptz
      );
  END IF;
  RETURN NEW;
END;
$function$;
ALTER FUNCTION public.agent_session_pending_event_wake_columns_v1()
  OWNER TO sara_migration_admin;
-- Trigger execution needs no runtime EXECUTE grant; there is no callable RPC.
REVOKE ALL ON FUNCTION public.agent_session_pending_event_wake_columns_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app, sara_migration_executor;

-- The table forces RLS on its owner. Confine the existing migration-only
-- definer's column privileges to this transaction, without changing any policy.
GRANT SELECT (event_type, event_payload),
      UPDATE (cadence_key, scheduled_due_at, outcome, attempt, admission_state,
              alarm_due_at, alarm_notified_at)
  ON public.agent_session_pending_event TO sara_rls_definer;
SET LOCAL ROLE sara_rls_definer;
UPDATE public.agent_session_pending_event
SET (cadence_key, scheduled_due_at, outcome, attempt, admission_state,
     alarm_due_at, alarm_notified_at) = (
  SELECT payload.cadence_key, payload.scheduled_due_at, payload.outcome,
         payload.attempt, payload.admission_state, payload.alarm_due_at,
         payload.alarm_notified_at
  FROM jsonb_to_record(event_payload) AS payload(
    cadence_key text, scheduled_due_at timestamptz, outcome text,
    attempt integer, admission_state text, alarm_due_at timestamptz,
    alarm_notified_at timestamptz
  )
)
WHERE event_type = 'proactive.wakeup';
SET LOCAL ROLE sara_migration_admin;
REVOKE SELECT (event_type, event_payload),
       UPDATE (cadence_key, scheduled_due_at, outcome, attempt, admission_state,
               alarm_due_at, alarm_notified_at)
  ON public.agent_session_pending_event FROM sara_rls_definer;

-- ADD COLUMN holds the table lock until commit. Fill before installing the
-- trigger so each existing payload is decoded once, with no concurrent gap.
CREATE TRIGGER agent_session_pending_event_wake_columns_v1
  BEFORE INSERT OR UPDATE ON public.agent_session_pending_event
  FOR EACH ROW EXECUTE FUNCTION public.agent_session_pending_event_wake_columns_v1();

CREATE INDEX idx_pending_event_wake_typed_v1
  ON public.agent_session_pending_event
    (tenant_id, session_id, cadence_key, scheduled_due_at DESC, created_at DESC, id DESC)
  WHERE event_type = 'proactive.wakeup';

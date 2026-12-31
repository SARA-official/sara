-- Project the calendar slice used by the prior-state reader.
ALTER TABLE public.proactive_wake_detail ADD COLUMN calendar jsonb;

-- Flyway owns the detail table. Its existing policies allow scoped reads but
-- no updates under FORCE. The column addition holds the table lock until
-- commit, and we restore FORCE in the same transaction. The parent stays
-- under FORCE and is read through its existing tenant policy.
ALTER TABLE public.proactive_wake_detail NO FORCE ROW LEVEL SECURITY;

DO $backfill$
DECLARE
  target_tenant uuid;
  previous_tenant text := current_setting('app.tenant_id', true);
BEGIN
  FOR target_tenant IN SELECT DISTINCT tenant_id FROM public.proactive_wake_detail
  LOOP
    PERFORM set_config('app.tenant_id', target_tenant::text, true);

    UPDATE public.proactive_wake_detail d
    SET calendar = COALESCE(
      CASE WHEN d.detail ? 'information' THEN d.detail #> '{information,calendar}'
           ELSE wake.event_payload #> '{information,calendar}'
      END, '[]'::jsonb)
    FROM public.agent_session_pending_event wake
    WHERE wake.id = d.wake_id AND wake.tenant_id = d.tenant_id
      AND d.tenant_id = target_tenant;
  END LOOP;

  PERFORM set_config('app.tenant_id', COALESCE(previous_tenant, ''), true);
END;
$backfill$;

ALTER TABLE public.proactive_wake_detail FORCE ROW LEVEL SECURITY;

SET LOCAL lock_timeout = '2s';

-- Preserve inbox history and make each closure's reason explicit.
ALTER TABLE public.agent_session_pending_event ADD COLUMN disposition text;

ALTER TABLE public.agent_session_pending_event
  ADD CONSTRAINT agent_session_pending_event_disposition_check
  CHECK (disposition IS NULL OR (processed_at IS NOT NULL AND disposition IN (
    'consumed', 'superseded', 'session_ended', 'record_only',
    'obsolete_ui_progress', 'obsolete_no_consumer', 'lost'
  ))) NOT VALID;

ALTER TABLE public.agent_session_pending_event
  VALIDATE CONSTRAINT agent_session_pending_event_disposition_check;

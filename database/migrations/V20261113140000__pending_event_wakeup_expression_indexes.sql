SET LOCAL lock_timeout = '2s';

-- proactive.wakeup rows carry multi-MB payloads (captured notebook + instruction, measured avg 586 KB stored,
-- max 3.2 MB). Every `event_payload->>'key'` filter or ORDER BY decompresses the whole datum per row, so a
-- scan over one session's ~300 wakes costs seconds. This expression index lets the planner find/order wakes
-- by the small keys without touching the payload. Additive; the payload itself is unchanged.
CREATE INDEX IF NOT EXISTS idx_pending_event_wakeup_cadence_due
  ON public.agent_session_pending_event
  (tenant_id, session_id, (event_payload->>'cadence_key'), (event_payload->>'scheduled_due_at') DESC, created_at DESC, id DESC)
  WHERE event_type = 'proactive.wakeup';

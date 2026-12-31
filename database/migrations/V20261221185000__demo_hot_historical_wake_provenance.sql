-- The canonical background message reader uses processed wake provenance from
-- prior sessions as well as today's binding, then verifies owned private threads,
-- message status and both withdrawal predicates. A topic still belongs to the
-- exact active session. Do not expose mutable, pending or unrelated event types.
SET LOCAL lock_timeout='2s';
ALTER POLICY demo_chat_read ON public.agent_session_pending_event USING (
  demo_hot_generation=(SELECT public.demo_hot_chat_generation()) OR (
    demo_hot_generation=0 AND processed_at IS NOT NULL
    AND tenant_id=(SELECT public.app_current_tenant_id())
    AND (SELECT public.demo_hot_source_session()) IS NOT NULL
    AND (event_type='proactive.wakeup' OR (
      event_type='proactive.topic' AND disposition='record_only' AND event_payload->>'schema'='sara.topic.v1'
      AND session_id=(SELECT public.demo_hot_source_session())))
  )
);

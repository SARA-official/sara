-- H8/5.27: index the actual progress/history and recovery predicates; retain every legacy row.
-- Measured owner sara_migration_admin; tenant RLS+FORCE RLS and all grants stay unchanged.
-- The recovery scan intentionally also needs processed causes (yielding knowledge and report receipts).
-- Fixed-size UUID expression preserves UUID::text equality and never casts malformed references.
SET LOCAL lock_timeout = '2s';

CREATE INDEX idx_pending_event_scope_type_created
ON public.agent_session_pending_event (tenant_id, session_id, event_type, created_at);

CREATE INDEX idx_pending_event_nonprogress_ref
ON public.agent_session_pending_event (event_type, tenant_id, (CASE WHEN length(event_payload ->> 'job_id') = 36
    AND event_payload ->> 'job_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN (event_payload ->> 'job_id')::uuid ELSE NULL END), session_id)
WHERE event_type <> 'chat.progress';

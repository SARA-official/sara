-- The maintainer prebuilds these exact indexes CONCURRENTLY on Demo.
-- Flyway records the same indexes transactionally after the prebuild.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS idx_pending_event_open_nonprogress
ON public.agent_session_pending_event (event_type, tenant_id, created_at)
WHERE processed_at IS NULL AND event_type <> 'chat.progress';

CREATE INDEX IF NOT EXISTS idx_ai_knowledge_job_open_presentation
ON public.ai_knowledge_job (tenant_id, id)
WHERE job_type = 'audio_presentation'
  AND (metadata_json #>> '{presentation_completion_delivery,message_id}') IS NULL
  AND coalesce(metadata_json #>> '{presentation_completion_delivery,state}', '') <> 'exhausted'
  AND coalesce(metadata_json #>> '{presentation_completion_delivery,state}', '') <> 'blocked';

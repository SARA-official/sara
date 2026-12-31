-- B1: resolve an eligible checkpoint through scalar descriptors; fetch only its payload.
-- No historical rows, transcript contents, permissions, or retention are changed.
-- Flyway runs transactionally here. A governed operator may prebuild this exact
-- index CONCURRENTLY; IF NOT EXISTS then records the same additive migration.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS idx_agent_context_sent_source_latest
ON public.agent_session_context_block (
  tenant_id,
  session_id,
  ((metadata->>'source_message_id') IS NULL),
  (CASE
    WHEN metadata->>'source_message_id'
      ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      THEN (metadata->>'source_message_id')::uuid
    ELSE NULL END),
  generation DESC,
  created_at DESC
) INCLUDE (id)
WHERE block_type = 'chat_sent_transcript';

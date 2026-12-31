-- Thread-bound calls, including memory, and message-only calls such as embeddings.
-- The old thread index excludes memory and cannot find message-only attempts.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ai_attempt_chat_usage_owner
  ON public.ai_provider_attempt (tenant_id, (coalesce(thread_id, message_id)))
  WHERE coalesce(thread_id, message_id) IS NOT NULL;

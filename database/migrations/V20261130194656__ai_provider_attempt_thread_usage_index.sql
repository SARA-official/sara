-- Create concurrently to keep provider attempts writable during the build.
-- Supports the latest model usage lookup for a chat thread.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ai_provider_attempt_thread_usage_v1
  ON public.ai_provider_attempt (tenant_id, thread_id, runtime_key, started_at DESC, id DESC)
  WHERE thread_id IS NOT NULL AND workload <> 'chat.memory_pass';

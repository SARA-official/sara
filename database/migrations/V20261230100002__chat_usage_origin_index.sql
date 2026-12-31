-- Both reply details and run-only attribution need an exact lookup of indirect calls.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ai_attempt_chat_origin_run
  ON public.ai_provider_attempt (tenant_id, chat_origin_run_id)
  WHERE chat_origin_run_id IS NOT NULL;

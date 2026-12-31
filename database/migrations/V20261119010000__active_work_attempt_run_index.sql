-- Create this index CONCURRENTLY before applying this migration on Demo.
SET LOCAL lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS idx_ai_provider_attempt_tenant_run_v1
  ON public.ai_provider_attempt (tenant_id, run_id, id);

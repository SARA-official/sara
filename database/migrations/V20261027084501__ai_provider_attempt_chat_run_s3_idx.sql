-- B-06 K5: avoid scanning unrelated provider attempts for the canonical MAIN
-- per run (53.634ms full scan on Demo). Cover the existing identity and ordering.
-- Additive index approved by the maintainer 2026-10-27 at08:45Z. Flyway is transactional.
SET LOCAL lock_timeout = '2s';

CREATE INDEX idx_ai_provider_attempt_chat_run_s3
ON public.ai_provider_attempt (tenant_id, run_id, started_at, retry_number, id)
WHERE runtime_key = 'canonical_agent.chat'
  AND workload = 'canonical_agent.chat';

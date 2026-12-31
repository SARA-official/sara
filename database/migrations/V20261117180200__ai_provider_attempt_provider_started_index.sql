-- Find later provider attempts for open recovery notifications.
-- The maintainer applies this index before integration.
-- No owner, grant, RLS, policy, or data changes.
SET LOCAL lock_timeout='5s';
CREATE INDEX IF NOT EXISTS idx_ai_provider_attempt_provider_started_v1
  ON public.ai_provider_attempt (tenant_id, lower(btrim(provider)), started_at);

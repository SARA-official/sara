SET LOCAL lock_timeout='5s';

ALTER TABLE public.ai_provider_attempt
  ADD COLUMN IF NOT EXISTS provider_key text GENERATED ALWAYS AS (lower(btrim(provider))) STORED;

CREATE INDEX IF NOT EXISTS idx_ai_provider_attempt_provider_key_started_v1
  ON public.ai_provider_attempt (tenant_id, provider_key, started_at);

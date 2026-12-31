-- Keep a redacted provider explanation beside the failed attempt instead of losing its cause.
-- Additive nullable column only; existing owner, table grants, tenant RLS and policies are retained.
-- Runtime redacts before writing; this column must never receive the raw response or credentials.
SET LOCAL lock_timeout = '2s';
ALTER TABLE public.ai_provider_attempt_outcome ADD COLUMN provider_error_message text;
COMMENT ON COLUMN public.ai_provider_attempt_outcome.provider_error_message IS
  'Untrusted provider explanation, credential-redacted before persistence; not the raw response body.';

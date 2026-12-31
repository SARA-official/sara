-- KI-Modelle KM-1 / Z-KM1 (decided 2026-10-26 17:09): one chat model plus fallback, thinking on/off and
-- the model's own effort levels, chosen per conversation. SQL NULL means the thread inherits the
-- workspace settings. Additive only: no default, no backfill, no grant or policy change; the table
-- keeps its owner, forced RLS and existing sara_app privileges.
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.chat_threads ADD COLUMN IF NOT EXISTS ai_settings jsonb;

COMMENT ON COLUMN public.chat_threads.ai_settings IS
  'Current conversation AI overrides: model, thinking on/off, nullable native effort; SQL NULL inherits workspace settings.';

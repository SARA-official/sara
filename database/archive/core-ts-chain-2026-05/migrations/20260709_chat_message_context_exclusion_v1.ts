/**
 * Migration: chat message context exclusion v1
 *
 * Adds reversible per-message AI context inclusion state while keeping
 * messages visible and auditable in chat history.
 */

export const up = `
ALTER TABLE public.chat_messages
  ADD COLUMN IF NOT EXISTS ai_context_enabled BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS ai_context_toggled_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS ai_context_toggled_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_chat_messages_thread_context_created
  ON public.chat_messages (thread_id, ai_context_enabled, created_at ASC);
`

export const down = `
DROP INDEX IF EXISTS public.idx_chat_messages_thread_context_created;

ALTER TABLE public.chat_messages
  DROP COLUMN IF EXISTS ai_context_toggled_by,
  DROP COLUMN IF EXISTS ai_context_toggled_at,
  DROP COLUMN IF EXISTS ai_context_enabled;
`

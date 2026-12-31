-- A branch can retain the original completed answer it repeats.
ALTER TABLE public.chat_threads
  ADD COLUMN IF NOT EXISTS answer_variant_root_message_id uuid
  REFERENCES public.chat_messages(id) ON DELETE SET NULL;

-- On Demo, the maintainer runs the ALTER TABLE above first and prebuilds this index:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chat_threads_answer_variant_root
--   ON public.chat_threads (answer_variant_root_message_id, tenant_id)
--   WHERE answer_variant_root_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_chat_threads_answer_variant_root
  ON public.chat_threads (answer_variant_root_message_id, tenant_id)
  WHERE answer_variant_root_message_id IS NOT NULL;

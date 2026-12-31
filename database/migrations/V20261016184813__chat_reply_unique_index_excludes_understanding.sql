SET LOCAL lock_timeout = '2s';

-- The 2.1 understanding line is persisted as an assistant row of the same turn before the reply.
-- The one-reply-per-turn guard counted it, so every final reply then failed with a duplicate key
-- (swap 105). The guard keeps its meaning for real replies and ignores the understanding row.
DROP INDEX IF EXISTS public.idx_chat_messages_one_assistant_reply_per_turn;
CREATE UNIQUE INDEX idx_chat_messages_one_assistant_reply_per_turn
  ON public.chat_messages (chat_turn_id)
  WHERE chat_turn_id IS NOT NULL
    AND role = 'assistant'
    AND semantic_type IS DISTINCT FROM 'understanding';

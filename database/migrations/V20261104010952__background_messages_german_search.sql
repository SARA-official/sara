-- PACKAGE 9.17, stage 1: the existing private background-message reader searches German stems.
-- The explicit regconfig makes the expression immutable and matches the reader's predicate.
CREATE INDEX chat_messages_assistant_plain_german_search_idx
  ON public.chat_messages USING gin (to_tsvector('german', content))
  WHERE role = 'assistant' AND semantic_type = 'plain';

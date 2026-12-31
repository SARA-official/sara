-- W1 / 10.86: preserve original document titles and complete producer text.
-- DM approved widening; every existing value remains valid, with no data rewrite.
SET LOCAL lock_timeout='2s';
ALTER TABLE public.b_result
  DROP CONSTRAINT b_result_title_check,
  ADD CONSTRAINT b_result_title_check CHECK (length(btrim(title))>0),
  DROP CONSTRAINT b_result_original_sentence_check,
  ADD CONSTRAINT b_result_original_sentence_check CHECK (length(btrim(original_sentence))>0);

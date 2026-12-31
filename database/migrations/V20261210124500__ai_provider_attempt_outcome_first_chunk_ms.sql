-- Record the elapsed time before the first provider stream chunk.
ALTER TABLE public.ai_provider_attempt_outcome
  ADD COLUMN first_chunk_ms bigint;

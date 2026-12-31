-- A helper can be charged to a reply without participating in its execution.
-- Null on every pre-existing attempt. Never infer a historical association.
-- Give up instead of queueing in front of live writes; the transaction rolls back and can run again.
SET LOCAL lock_timeout = '2s';
ALTER TABLE public.ai_provider_attempt ADD COLUMN chat_origin_run_id text;

-- Only the writer that propagates attachment provenance sets this on creation.
-- Older writers can still create chats while a release is being switched over.
ALTER TABLE public.chat_threads ADD COLUMN usage_links_from_start boolean;
